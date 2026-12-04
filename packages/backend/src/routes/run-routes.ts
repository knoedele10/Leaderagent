import { LOCAL_FALLBACK_MODEL_ID } from '../agent/index.js'
import { setRetryModel } from '../store/message-request.js'
import { decodeSegment, projectRunSnapshotForViewer, sendApiError, sendJson, writeSseEvent } from './http-base.js'
import type { RouteContext } from './route-context.js'

const SSE_HEARTBEAT_MS = 15_000
export async function runRoutes(context: RouteContext) {
  const { method, pathname, req, res, store, auth, runService, gateway, requireAuthenticatedUser, openSseResponses } = context
    // 5. Runs & SSE
  const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/)
  if (method === 'GET' && runMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const runId = decodeSegment(runMatch[1])
    const snapshot = store.getRunForUser(runId, user.id)
    if (!snapshot) {
      sendApiError(res, 404, 'NOT_FOUND', '运行记录不存在或无权访问。')
      return
    }
    sendJson(res, 200, projectRunSnapshotForViewer(snapshot, user.role))
    return
  }

  const runRetryMatch = pathname.match(/^\/api\/runs\/([^/]+)\/retry$/)
  if (method === 'POST' && runRetryMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const runId = decodeSegment(runRetryMatch[1])

    const prior = store.getRunForUser(runId, user.id)
    let modelId = prior?.modelId
    if (prior?.status === 'failed' && modelId && modelId !== LOCAL_FALLBACK_MODEL_ID) {
      try {
        const { models, defaultModelId } = await gateway.getCatalog()
        if (!models.some(model => model.id === modelId)) {
          modelId = models.some(model => model.id === defaultModelId) || defaultModelId === LOCAL_FALLBACK_MODEL_ID
            ? defaultModelId : undefined
        }
      } catch { modelId = undefined }
    }
    const retried = store.beginRetryRun({ runId, userId: user.id })
    if (retried.kind === 'not_found') {
      sendApiError(res, 404, 'NOT_FOUND', '运行记录不存在或无权访问。')
      return
    }
    if (retried.kind === 'run_active') {
      sendApiError(res, 409, 'RUN_ACTIVE', '当前会话已有运行中的任务，请稍候。')
      return
    }
    if (retried.kind === 'invalid_state') {
      sendApiError(res, 400, 'INVALID_INPUT', '仅失败或中断的运行支持重试。')
      return
    }

    if (modelId !== retried.modelId) setRetryModel(store.db, retried.runId, modelId)
    runService.startRun({
      runId: retried.runId,
      conversationId: retried.conversationId,
      viewer: { userId: user.id, role: user.role },
      prompt: retried.prompt,
      ...(modelId ? { modelId } : {}),
    })

    sendJson(res, 202, { turnId: retried.turnId, runId: retried.runId })
    return
  }

  const runEventsMatch = pathname.match(/^\/api\/runs\/([^/]+)\/events$/)
  if (method === 'GET' && runEventsMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const runId = decodeSegment(runEventsMatch[1])

    let lastSentSequence = 0
    let closed = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let detachObserver = () => {}

    const streamHandle = {
      close: () => {
        if (closed) return
        closed = true
        if (heartbeat) clearInterval(heartbeat)
        detachObserver()
        openSseResponses.delete(streamHandle)
        if (!res.writableEnded) {
          res.end()
        }
      },
    }

    const stillAuthorized = () => {
      const latest = auth.authenticateCookie(req.headers.cookie)
      return latest?.id === user.id && latest.role === user.role
    }
    const attached = runService.attachSseObserver(runId, user.id, (event) => {
      if (closed) return
      if (!stillAuthorized()) return streamHandle.close()
      if (event.type === 'trace' && user.role !== 'admin') {
        return
      }
      if (event.type === 'delta') {
        if (event.payload.sequence <= lastSentSequence) return
        lastSentSequence = event.payload.sequence
      }
      if (event.type === 'final' || event.type === 'failed') {
        writeSseEvent(res, {
          type: event.type,
          payload: projectRunSnapshotForViewer(event.payload, user.role),
        })
        streamHandle.close()
        return
      }
      writeSseEvent(res, event)
    })

    if (!attached) {
      sendApiError(res, 404, 'NOT_FOUND', '运行记录不存在或无权访问。')
      return
    }

    detachObserver = attached.unsubscribe
    lastSentSequence = attached.snapshot.sequence

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    openSseResponses.add(streamHandle)
    req.on('close', () => streamHandle.close())

    const initialSnapshot = projectRunSnapshotForViewer(attached.snapshot, user.role)
    writeSseEvent(res, { type: 'snapshot', payload: initialSnapshot })

    if (initialSnapshot.status === 'completed') {
      writeSseEvent(res, { type: 'final', payload: initialSnapshot })
      streamHandle.close()
      return
    }
    if (initialSnapshot.status === 'failed') {
      writeSseEvent(res, { type: 'failed', payload: initialSnapshot })
      streamHandle.close()
      return
    }

    heartbeat = setInterval(() => {
      if (!stillAuthorized()) return streamHandle.close()
      if (!closed && !res.writableEnded) {
        res.write(': keep-alive\n\n')
      }
    }, SSE_HEARTBEAT_MS)
    heartbeat.unref?.()
    return
  }


  sendApiError(res, 404, 'NOT_FOUND', '运行接口不存在。')
}
