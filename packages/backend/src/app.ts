import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type {
  ActionDraftResponse,
  ApiError,
  ApiErrorEnvelope,
  ConversationDetail,
  ConversationMode,
  CreateConversationRequest,
  CreateExperienceCandidateRequest,
  CreatePersonalMemoryRequest,
  ErrorCode,
  KnowledgeSearchResponse,
  LoginRequest,
  RegisterRequest,
  RunSnapshot,
  RunSseEvent,
  SendMessageRequest,
  SubmitFeedbackRequest,
  UserRole,
} from '@leader/shared'
import { createAgentRuntime, type AgentRuntime, type ModelGateway } from './agent/index.js'
import {
  AuthService,
  buildClearSessionCookie,
  buildSessionCookie,
  hasRole,
} from './auth/index.js'
import { createMockKnowledgePort } from './knowledge-adapter/mock.js'
import { MemoryReviewError, reviewSharedMemory } from './knowledge-adapter/memory-review.js'
import type { KnowledgePort, KnowledgeReadiness } from './knowledge-adapter/port.js'
import { RunService } from './run-service.js'
import { resolveWorkbenchDbPath, WorkbenchStore } from './store/index.js'
import { WorkbenchToolsStore } from './store/workbench-tools.js'

const MAX_BODY_BYTES = 1024 * 1024
const SSE_HEARTBEAT_MS = 15_000

export interface WorkbenchAppOptions {
  dbPath?: string
  knowledge?: KnowledgePort
  knowledgeMode?: 'mock' | 'service'
  gateway?: ModelGateway
  agent?: AgentRuntime
  seedDefaultUsers?: boolean
  runTimeoutMs?: number
}

export interface WorkbenchApp {
  store: WorkbenchStore
  auth: AuthService
  knowledge: KnowledgePort
  agent: AgentRuntime
  runService: RunService
  handler: (req: IncomingMessage, res: ServerResponse) => void
  close: () => Promise<void>
}

export interface RunningWorkbenchServer {
  app: WorkbenchApp
  server: Server
  host: string
  port: number
  baseUrl: string
  close: () => Promise<void>
}

class HttpRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function sendApiError(
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const envelope: ApiErrorEnvelope = {
    error: { code, message } satisfies ApiError,
  }
  sendJson(res, status, envelope, extraHeaders)
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin
  if (!origin) return
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Credentials', 'true')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Vary', 'Origin')
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let finished = false

    req.on('data', (chunk: Buffer) => {
      if (finished) return
      totalBytes += chunk.length
      if (totalBytes > MAX_BODY_BYTES) {
        finished = true
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体体积超过限制。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (finished) return
      finished = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体不能为空。'))
        return
      }
      try {
        resolve(JSON.parse(raw) as T)
      } catch {
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体不是合法的 JSON 格式。'))
      }
    })

    req.on('error', (error) => {
      if (finished) return
      finished = true
      reject(error)
    })
  })
}

function decodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded) {
      throw new HttpRouteError(400, 'INVALID_INPUT', '路径参数不能为空。')
    }
    return decoded
  } catch (error) {
    if (error instanceof HttpRouteError) throw error
    throw new HttpRouteError(400, 'INVALID_INPUT', '路径参数编码非法。')
  }
}

function writeSseEvent(res: ServerResponse, event: RunSseEvent): void {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`)
}

function projectRunSnapshotForViewer(snapshot: RunSnapshot, role: UserRole): RunSnapshot {
  if (role === 'admin') {
    return snapshot
  }
  const projectedAnswer = snapshot.answer
    ? (() => {
        const { leaderTrace: _ignoredTrace, ...restAnswer } = snapshot.answer
        return restAnswer
      })()
    : undefined
  const projected: RunSnapshot = {
    id: snapshot.id,
    conversationId: snapshot.conversationId,
    turnId: snapshot.turnId,
    status: snapshot.status,
    sequence: snapshot.sequence,
    text: snapshot.text,
    trace: [],
    ...(projectedAnswer ? { answer: projectedAnswer } : {}),
    ...(snapshot.error ? { error: snapshot.error } : {}),
    ...(snapshot.feedback ? { feedback: snapshot.feedback } : {}),
  }
  return projected
}

function projectConversationForViewer(detail: ConversationDetail, role: UserRole): ConversationDetail {
  if (role === 'admin') {
    return detail
  }
  return {
    ...detail,
    turns: detail.turns.map((turn) =>
      turn.run
        ? {
            ...turn,
            run: projectRunSnapshotForViewer(turn.run, role),
          }
        : turn,
    ),
  }
}

export function createWorkbenchApp(options: WorkbenchAppOptions = {}): WorkbenchApp {
  const dbPath = options.dbPath ?? resolveWorkbenchDbPath()
  const store = new WorkbenchStore(dbPath)
  const toolsStore = new WorkbenchToolsStore(store.db)
  store.recoverInterruptedRuns()

  const auth = new AuthService(store)
  if (options.seedDefaultUsers !== false) {
    auth.seedDefaultAccounts()
  }

  const knowledge = options.knowledge ?? createMockKnowledgePort()
  const knowledgeMode = options.knowledgeMode ?? (options.knowledge ? 'service' : 'mock')
  const agent = options.agent ?? createAgentRuntime({ knowledge, ...(options.gateway ? { gateway: options.gateway } : {}) })
  const runService = new RunService(store, agent, {
    knowledgeMode,
    ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
  })

  const checkKnowledgeReadiness = async (): Promise<KnowledgeReadiness> => {
    if (knowledgeMode === 'mock') return { ready: false, reason: 'mock_mode' }
    try {
      return await knowledge.readiness?.() ?? { ready: false, reason: 'knowledge_unavailable' }
    } catch {
      return { ready: false, reason: 'knowledge_unavailable' }
    }
  }

  const openSseResponses = new Set<{ close: () => void }>()

  const requireAuthenticatedUser = (req: IncomingMessage, res: ServerResponse) => {
    const user = auth.authenticateCookie(req.headers.cookie)
    if (!user) {
      const hasCookie = Boolean(req.headers.cookie?.includes('leader_session='))
      sendApiError(
        res,
        401,
        'UNAUTHORIZED',
        '请先登录后再访问该资源。',
        hasCookie ? { 'Set-Cookie': buildClearSessionCookie() } : undefined,
      )
      return null
    }
    return user
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyCorsHeaders(req, res)
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
    const pathname = parsedUrl.pathname

    // Liveness remains available even when the approved knowledge is not ready.
    if (method === 'GET' && pathname === '/api/health') {
      const knowledgeStatus = await checkKnowledgeReadiness()
      sendJson(res, 200, {
        ok: true,
        service: '@leader/backend',
        knowledgeMode,
        workbenchDb: dbPath,
        agentReady: knowledgeMode === 'mock' || knowledgeStatus.ready,
        knowledgeReady: knowledgeStatus.ready,
        ...(!knowledgeStatus.ready ? { knowledgeReason: knowledgeStatus.reason } : {}),
        modelMode: agent.gateway.isRemoteConfigured() ? 'remote' : 'local-fallback',
      })
      return
    }

    if (method === 'GET' && pathname === '/api/ready') {
      const status = await checkKnowledgeReadiness()
      sendJson(res, status.ready ? 200 : 503, { knowledgeMode, ...status })
      return
    }

    // 2. Auth Routes
    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      sendJson(res, 200, { user })
      return
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody<LoginRequest>(req)
      const result = auth.login(body)
      if (!result.ok) {
        sendApiError(res, result.status, result.error.code, result.error.message)
        return
      }
      sendJson(
        res,
        200,
        { user: result.user },
        { 'Set-Cookie': buildSessionCookie(result.rawToken) },
      )
      return
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody<RegisterRequest>(req)
      const result = auth.registerEmployee(body)
      if (!result.ok) {
        sendApiError(res, result.status, result.error.code, result.error.message)
        return
      }
      sendJson(
        res,
        201,
        { user: result.user },
        { 'Set-Cookie': buildSessionCookie(result.rawToken) },
      )
      return
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      auth.logout(req.headers.cookie)
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() })
      return
    }

    // 3. Models Catalog
    if (method === 'GET' && pathname === '/api/workbench/models') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      const catalog = await agent.gateway.getCatalog()
      sendJson(res, 200, catalog)
      return
    }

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
        sendApiError(res, 400, 'INVALID_INPUT', '领导深聊（interview）接口将在第二批开放，当前请使用 ask 问答模式。')
        return
      }

      const created = store.createOrGetConversation({
        id,
        userId: user.id,
        mode,
        ...(typeof body.topic === 'string' && body.topic.trim() ? { title: body.topic.trim() } : {}),
      })
      if (created.kind === 'conflict') {
        if (created.code === 'FORBIDDEN_OWNER') {
          sendApiError(res, 403, 'FORBIDDEN', '该会话 ID 已被其他账号使用。')
          return
        }
        sendApiError(res, 409, 'REQUEST_CONFLICT', '同名会话模式与请求不一致。')
        return
      }

      const detail: ConversationDetail = projectConversationForViewer(created.detail, user.role)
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
      if (modelId && modelId.length > 128) {
        sendApiError(res, 400, 'INVALID_INPUT', 'modelId 长度非法。')
        return
      }

      const conv = store.getConversationForUser(conversationId, user.id)
      if (!conv) {
        sendApiError(res, 404, 'NOT_FOUND', '会话不存在或无权访问。')
        return
      }
      if (conv.mode !== 'ask') {
        sendApiError(res, 400, 'INVALID_INPUT', '当前批次回合仅支持 ask 对话模式。')
        return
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

      runService.startRun({
        runId: retried.runId,
        conversationId: retried.conversationId,
        viewer: { userId: user.id, role: user.role },
        prompt: retried.prompt,
        ...(retried.modelId ? { modelId: retried.modelId } : {}),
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

      const attached = runService.attachSseObserver(runId, user.id, (event) => {
        if (closed) return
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
        if (!closed && !res.writableEnded) {
          res.write(': keep-alive\n\n')
        }
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref?.()
      return
    }

    if (method === 'GET' && pathname === '/api/knowledge/catalog') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      if (!knowledge.catalog) {
        sendApiError(res, 503, 'INTERNAL_ERROR', '当前运行模式没有可用的正式知识目录。')
        return
      }
      sendJson(res, 200, await knowledge.catalog({ userId: user.id, role: user.role }))
      return
    }

    const memoryPath = pathname.match(/^\/api\/knowledge\/shared-memory\/([^/]+)\/(publish|withdraw)$/)
    const memoryOperation = pathname === '/api/knowledge/shared-memory/drafts' ? 'draft' : memoryPath?.[2]
    if (method === 'POST' && (memoryOperation === 'draft' || memoryOperation === 'publish' || memoryOperation === 'withdraw')) {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      if (user.role !== 'leader') {
        sendApiError(res, 403, 'FORBIDDEN', '只有领导可以审核共享经验。')
        return
      }
      const body = await readJsonBody<unknown>(req)
      const result = await reviewSharedMemory(
        knowledge, { userId: user.id, role: user.role }, memoryOperation, body,
        memoryPath?.[1] ? decodeSegment(memoryPath[1]) : undefined,
      )
      sendJson(res, 200, result)
      return
    }

    if ((method === 'GET' || method === 'PUT') && pathname === '/api/me/answer-preference') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      if (method === 'GET') {
        sendJson(res, 200, { style: store.getAnswerStyle(user.id) })
        return
      }
      const body = await readJsonBody<unknown>(req)
      const style = body && typeof body === 'object' && 'style' in body ? body.style : undefined
      if (style !== 'brief' && style !== 'steps') {
        sendApiError(res, 400, 'INVALID_INPUT', '答复偏好须为 brief 或 steps。')
        return
      }
      store.setAnswerStyle(user.id, style)
      sendJson(res, 200, { style })
      return
    }

    // 6. Citation Preview
    const citationMatch = pathname.match(/^\/api\/citations\/([^/]+)$/)
    if (method === 'GET' && citationMatch?.[1]) {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      const citationId = decodeSegment(citationMatch[1])

      const preview = await knowledge.preview({ userId: user.id, role: user.role }, citationId)
      if (preview.status === 'not_found') {
        sendApiError(res, 404, 'NOT_FOUND', '引用资料不存在或已被撤回。')
        return
      }
      if (preview.status === 'forbidden') {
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

    if (pathname === '/api/memory/items' && (method === 'GET' || method === 'POST')) {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      if (method === 'GET') {
        sendJson(res, 200, { items: toolsStore.listMemories(user.id) })
        return
      }

      const body = await readJsonBody<Partial<CreatePersonalMemoryRequest> | null>(req)
      const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
      const content = typeof body?.content === 'string' ? body.content.trim() : ''
      const answerId = typeof body?.answerId === 'string' ? body.answerId.trim() : ''
      if (!requestId || requestId.length > 128 || !content || content.length > 1000 ||
        (body?.answerId !== undefined && (!answerId || answerId.length > 128))) {
        sendApiError(res, 400, 'INVALID_INPUT', '请填写 1–1000 字的记忆，并提供有效的请求编号与可选的回答编号。')
        return
      }
      if (answerId && !store.getAnswerForOwner(answerId, user.id)) {
        sendApiError(res, 404, 'NOT_FOUND', '对应回答不存在或无权访问。')
        return
      }
      const result = toolsStore.saveMemory(user.id, { requestId, content, ...(answerId ? { answerId } : {}) })
      if (result.kind === 'conflict') {
        sendApiError(res, 409, 'REQUEST_CONFLICT', '同一请求编号已用于其他记忆内容。')
        return
      }
      sendJson(res, result.kind === 'created' ? 201 : 200, result.item)
      return
    }

    const memoryMatch = pathname.match(/^\/api\/memory\/items\/([^/]+)$/)
    if (method === 'DELETE' && memoryMatch?.[1]) {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      if (!toolsStore.deleteMemory(user.id, decodeSegment(memoryMatch[1]))) {
        sendApiError(res, 404, 'NOT_FOUND', '记忆不存在或无权访问。')
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === 'GET' && pathname === '/api/knowledge/search') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      const query = parsedUrl.searchParams.get('q')?.trim() ?? ''
      const campus = parsedUrl.searchParams.get('campus')?.trim()
      const format = parsedUrl.searchParams.get('format')
      if (!query || query.length > 200 || (campus && campus.length > 100) ||
        (format !== null && format !== 'online' && format !== 'offline')) {
        sendApiError(res, 400, 'INVALID_INPUT', '请填写 1–200 字的搜索词，并检查校区与试听形式。')
        return
      }
      const result = await knowledge.retrieve({
        viewer: { userId: user.id, role: user.role },
        query,
        conditions: { ...(campus ? { campus } : {}), ...(format ? { format } : {}) },
      })
      sendJson(res, 200, {
        items: result.citations.filter((item) => item.visibility === 'public'),
        missingConditions: result.missingConditions ?? [],
        mode: knowledgeMode,
      } satisfies KnowledgeSearchResponse)
      return
    }

    if (method === 'GET' && pathname === '/api/experience-candidates') {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      sendJson(res, 200, { items: toolsStore.listCandidates(user.id) })
      return
    }

    const answerToolMatch = pathname.match(/^\/api\/answers\/([^/]+)\/(action-draft|experience-candidate)$/)
    if (answerToolMatch?.[1] && (
      (method === 'GET' && answerToolMatch[2] === 'action-draft') ||
      (method === 'POST' && answerToolMatch[2] === 'experience-candidate')
    )) {
      const user = requireAuthenticatedUser(req, res)
      if (!user) return
      const item = store.getAnswerForOwner(decodeSegment(answerToolMatch[1]), user.id)
      if (!item) {
        sendApiError(res, 404, 'NOT_FOUND', '对应回答不存在或无权访问。')
        return
      }
      const { source, answer } = item
      if (method === 'GET') {
        const tasks = answer.steps.map((step) => '- [ ] ' + step.trim().replace(/\r?\n/g, '\n  '))
        const draft = [answer.conclusion, '', ...tasks, '', '已核对：___', '待确认：___', '跟进人：___', '计划完成时间：___'].join('\n')
        sendJson(res, 200, { source, draft } satisfies ActionDraftResponse)
        return
      }
      const body = await readJsonBody<Partial<CreateExperienceCandidateRequest> | null>(req)
      const summary = typeof body?.summary === 'string' ? body.summary.trim() : ''
      if (summary.length < 2 || summary.length > 1000) {
        sendApiError(res, 400, 'INVALID_INPUT', '请填写 2–1000 字的脱敏经验摘要。')
        return
      }
      const citationIds = [...new Set(answer.citations.filter((item) => item.visibility === 'public')
        .map((item) => item.citationId))]
      if (!citationIds.length) {
        sendApiError(res, 400, 'INVALID_INPUT', '有公开依据的答复才可提交候选经验。')
        return
      }
      const result = toolsStore.saveCandidate(user.id, source, summary, citationIds)
      if (result.kind === 'conflict') {
        sendApiError(res, 409, 'REQUEST_CONFLICT', '这条答复已有候选经验。')
        return
      }
      sendJson(res, result.kind === 'created' ? 201 : 200, result.item)
      return
    }

    sendApiError(res, 404, 'NOT_FOUND', '请求的接口不存在或将在后续批次开放。')
  }

  return {
    store,
    auth,
    knowledge,
    agent,
    runService,
    handler: (req, res) => {
      void handleRequest(req, res).catch((error) => {
        if (res.headersSent) {
          if (!res.writableEnded) res.end()
          return
        }
        if (error instanceof HttpRouteError || error instanceof MemoryReviewError) {
          sendApiError(res, error.status, error.code, error.message)
          return
        }
        sendApiError(res, 500, 'INTERNAL_ERROR', '服务端发生未预期异常，请稍后重试。')
      })
    },
    close: async () => {
      for (const stream of [...openSseResponses]) {
        stream.close()
      }
      await runService.shutdown()
      store.close()
    },
  }
}

export async function startWorkbenchServer(
  options: WorkbenchAppOptions & { host?: string; port?: number } = {},
): Promise<RunningWorkbenchServer> {
  const host = options.host ?? process.env.HOST ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.PORT ?? 3001)
  const app = createWorkbenchApp(options)
  const server = createServer(app.handler)

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const baseUrl = `http://${host}:${actualPort}`

  return {
    app,
    server,
    host,
    port: actualPort,
    baseUrl,
    close: async () => {
      await app.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
