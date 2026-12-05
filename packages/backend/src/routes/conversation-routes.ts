import {
  INTERVIEW_DIRECTIONS, type ConversationDetail, type ConversationMode, type CreateConversationRequest,
  type InterviewDirection, type SendMessageRequest, type SubmitFeedbackRequest,
} from '@leader/shared'
import { buildInterviewOpening, interviewDirectionLabel, LOCAL_FALLBACK_MODEL_ID } from '../agent/index.js'
import { hasRole } from '../auth/index.js'
import { InterviewStore } from '../store/interview-store.js'
import { replayExistingMessage } from '../store/message-request.js'
import { decodeSegment, projectConversationForViewer, readJsonBody, sendApiError, sendJson } from './http-base.js'
import type { RouteContext } from './route-context.js'

export async function conversationRoutes(context: RouteContext) {
  const { method, pathname, req, res, store, runService, knowledge, gateway, requireAuthenticatedUser } = context
    // 4. Conversations
  if (method === 'GET' && pathname === '/api/conversations') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const conversations = store.listConversations(user.id)
    sendJson(res, 200, { conversations })
    return
  }

  if (method === 'POST' && pathname === '/api/conversations') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return

    const body = await readJsonBody<CreateConversationRequest>(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id || id.length > 128) {
      sendApiError(res, 400, 'INVALID_INPUT', '会话 ID 不能为空且不得超过 128 个字符。')
      return
    }

    const mode: ConversationMode = body.mode ?? 'ask'
    if (mode !== 'ask' && mode !== 'interview') {
      sendApiError(res, 400, 'INVALID_INPUT', '不支持的会话模式。')
      return
    }
    if (mode === 'interview') {
      if (!hasRole(user, ['leader'])) {
        sendApiError(res, 403, 'FORBIDDEN', '仅领导角色可发起深聊采集会话。')
        return
      }
      if (body.direction !== undefined && (!INTERVIEW_DIRECTIONS.includes(body.direction))) {
        sendApiError(res, 400, 'INVALID_INPUT', '深聊采集方向无效。')
        return
      }
      if (body.topic !== undefined && (typeof body.topic !== 'string' || body.topic.trim().length > 120)) {
        sendApiError(res, 400, 'INVALID_INPUT', '深聊主题不得超过 120 个字符。')
        return
      }
    }
    const direction: InterviewDirection | undefined = mode === 'interview' ? body.direction : undefined
    const topic = typeof body.topic === 'string' ? body.topic.trim() : ''

    const created = store.createOrGetConversation({
      id,
      userId: user.id,
      mode,
      ...(topic ? { title: topic } : {}),
    })
    if (created.kind === 'conflict') {
      if (created.code === 'FORBIDDEN_OWNER') {
        sendApiError(res, 403, 'FORBIDDEN', '该会话 ID 已被其他账号使用。')
        return
      }
      sendApiError(res, 409, 'REQUEST_CONFLICT', '同名会话模式与请求不一致。')
      return
    }

    let rawDetail = created.detail
    if (mode === 'interview') {
      const iStore = context.interviewStore ?? new InterviewStore(store.db)
      iStore.ensureSession({
        conversationId: id,
        userId: user.id,
        ...(direction ? { direction } : {}),
        topic,
        openingText: buildInterviewOpening(direction, topic),
        displayTitle: topic || `${interviewDirectionLabel(direction)}深聊`,
      })
      rawDetail = store.getConversationForUser(id, user.id) ?? rawDetail
    }

    const detail: ConversationDetail = projectConversationForViewer(rawDetail, user.role)
    sendJson(res, created.kind === 'created' ? 201 : 200, detail)
    return
  }

  const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/)
  if (method === 'GET' && convMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const conversationId = decodeSegment(convMatch[1])
    const detail = store.getConversationForUser(conversationId, user.id)
    if (!detail) {
      sendApiError(res, 404, 'NOT_FOUND', '会话不存在或无权访问。')
      return
    }
    sendJson(res, 200, projectConversationForViewer(detail, user.role))
    return
  }

  if (method === 'DELETE' && convMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const conversationId = decodeSegment(convMatch[1])
    const deleted = store.deleteConversationForUser(conversationId, user.id)
    if (deleted.kind === 'not_found') {
      sendApiError(res, 404, 'NOT_FOUND', '会话不存在或无权访问。')
      return
    }
    if (deleted.kind === 'run_active') {
      sendApiError(res, 409, 'RUN_ACTIVE', '该会话正在生成答复，请等待完成后再删除。')
      return
    }
    sendJson(res, 200, { ok: true, id: conversationId })
    return
  }

  const convMessageMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/)
  if (method === 'POST' && convMessageMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const conversationId = decodeSegment(convMessageMatch[1])

    const body = await readJsonBody<SendMessageRequest>(req)
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
    const content = typeof body.content === 'string' ? body.content.trim() : ''
    const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined

    if (!requestId || requestId.length > 128) {
      sendApiError(res, 400, 'INVALID_INPUT', 'requestId 不能为空且不得超过 128 个字符。')
      return
    }
    if (!content || content.length > 4000) {
      sendApiError(res, 400, 'INVALID_INPUT', '提问内容不能为空且不得超过 4000 个字符。')
      return
    }
    if (body.modelId !== undefined && (!modelId || modelId.length > 128)) {
      sendApiError(res, 400, 'INVALID_INPUT', 'modelId 格式或长度非法。')
      return
    }

    const conv = store.getConversationForUser(conversationId, user.id)
    if (!conv) {
      sendApiError(res, 404, 'NOT_FOUND', '会话不存在或无权访问。')
      return
    }
    if (conv.mode === 'interview' && !hasRole(user, ['leader'])) {
      sendApiError(res, 403, 'FORBIDDEN', '仅领导角色可在深聊会话中发送消息。')
      return
    }

    if (modelId && modelId !== LOCAL_FALLBACK_MODEL_ID) {
      const { models } = await gateway.getCatalog()
      if (!models.some(model => model.id === modelId)) {
        const prior = replayExistingMessage(store.db, conversationId, user.id, requestId, content)
        if (prior.kind === 'replay') return sendJson(res, 202, { runId: prior.runId, turnId: prior.turnId })
        if (prior.kind === 'conflict') return sendApiError(res, 409, 'REQUEST_CONFLICT', '相同 requestId 对应的消息内容不一致。')
        return sendApiError(res, 400, 'INVALID_INPUT', '所选模型不在当前可用目录中。')
      }
    }

    const begun = store.beginMessageRun({
      conversationId,
      userId: user.id,
      requestId,
      content,
      ...(modelId ? { modelId } : {}),
    })

    if (begun.kind === 'not_found') {
      sendApiError(res, 404, 'NOT_FOUND', '会话不存在或无权访问。')
      return
    }
    if (begun.kind === 'request_conflict') {
      sendApiError(res, 409, 'REQUEST_CONFLICT', '相同 requestId 对应的消息内容不一致。')
      return
    }
    if (begun.kind === 'run_active') {
      sendApiError(res, 409, 'RUN_ACTIVE', '当前会话仍有分身回答正在生成，请稍候。')
      return
    }
    if (begun.kind === 'archived') {
      sendApiError(res, 409, 'REQUEST_CONFLICT', '本轮深聊已归档为只读，请发起新一轮深聊。')
      return
    }

    if (begun.kind === 'created') {
      runService.startRun({
        runId: begun.runId,
        conversationId,
        viewer: { userId: user.id, role: user.role },
        prompt: content,
        ...(modelId ? { modelId } : {}),
      })
    }

    sendJson(res, 202, { turnId: begun.turnId, runId: begun.runId })
    return
  }

  // 6. Citation Preview
  const citationMatch = pathname.match(/^\/api\/citations\/([^/]+)$/)
  if (method === 'GET' && citationMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const citationId = decodeSegment(citationMatch[1])

    const role = user.role === 'admin' ? 'employee' : user.role
    const preview = await knowledge.preview({ userId: user.id, role }, citationId)
    if (preview.status === 'not_found') {
      sendApiError(res, 404, 'NOT_FOUND', '引用资料不存在或已被撤回。')
      return
    }
    if (preview.status === 'forbidden' || (preview.detail.visibility === 'private' && role !== 'leader')) {
      sendApiError(res, 403, 'FORBIDDEN', '当前账号无权查看该私密依据。')
      return
    }
    sendJson(res, 200, preview.detail)
    return
  }

  // 7. Answer Feedback
  const feedbackMatch = pathname.match(/^\/api\/answers\/([^/]+)\/feedback$/)
  if (method === 'POST' && feedbackMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return
    const answerId = decodeSegment(feedbackMatch[1])

    const body = await readJsonBody<SubmitFeedbackRequest>(req)
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (reason.length < 2 || reason.length > 1000) {
      sendApiError(res, 400, 'INVALID_INPUT', '反馈说明长度须为 2-1000 个字符。')
      return
    }

    const saved = store.submitFeedback({ answerId, userId: user.id, reason })
    if (!saved) {
      sendApiError(res, 404, 'NOT_FOUND', '对应回答不存在或无权反馈。')
      return
    }
    sendJson(res, 200, saved)
    return
  }


  sendApiError(res, 404, 'NOT_FOUND', '会话接口不存在。')
}
