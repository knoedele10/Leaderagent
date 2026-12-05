import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import type { LoginRequest, RegisterRequest } from '@leader/shared'
import { createAgentRuntime, createModelGateway, createModelSettingsStore, InterviewWorkflowError, type AgentRuntime, type ModelGateway } from './agent/index.js'
import { AuthService, buildClearSessionCookie, buildSessionCookie } from './auth/index.js'
import { createBrainBridge, type BrainBridge } from './brain-bridge/index.js'
import { attachBrainKnowledgeSync, openLiveKnowledge } from './knowledge-adapter/live-knowledge.js'
import { createMockKnowledgePort } from './knowledge-adapter/mock.js'
import type { KnowledgePort, KnowledgeReadiness } from './knowledge-adapter/port.js'
import { RunService } from './run-service.js'
import { InterviewStore, resolveWorkbenchDbPath, WorkbenchStore } from './store/index.js'
import { OpsStore } from './store/ops-store.js'
import { WorkbenchToolsStore } from './store/workbench-tools.js'
import { createAdminRoutes } from './routes/admin-routes.js'
import { createReviewRoutes } from './routes/review-routes.js'
import { OpsError } from './routes/ops-http.js'
import { applyCorsHeaders, getAllowedOrigins, HttpRouteError, readJsonBody, sendApiError, sendJson } from './routes/http-base.js'
import { conversationRoutes } from './routes/conversation-routes.js'
import { interviewRoutes } from './routes/interview-routes.js'
import { handleKnowledgeRoutes, MemoryReviewError } from './routes/knowledge-routes.js'
import { runRoutes } from './routes/run-routes.js'
import { handleWorkbenchToolRoutes } from './routes/workbench-tool-routes.js'
import { handleUiRoutes } from './ui/ui-routes.js'

export interface WorkbenchAppOptions {
  dbPath?: string
  knowledgeDbPath?: string
  knowledge?: KnowledgePort
  knowledgeMode?: 'mock' | 'service'
  gateway?: ModelGateway
  brain?: BrainBridge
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

export function createWorkbenchApp(options: WorkbenchAppOptions = {}): WorkbenchApp {
  const dbPath = options.dbPath ?? resolveWorkbenchDbPath()
  const store = new WorkbenchStore(dbPath)
  store.recoverInterruptedRuns()

  const auth = new AuthService(store)
  if (options.seedDefaultUsers !== false) {
    auth.seedDefaultAccounts()
  }

  const useLiveKnowledge = !options.knowledge && options.knowledgeMode !== 'mock' && (
    options.knowledgeMode === 'service'
    || options.knowledgeDbPath !== undefined
    || (dbPath !== ':memory:' && process.env.WORKBENCH_KNOWLEDGE_MODE !== 'mock')
  )
  const resolvedKnowledgeDb = options.knowledgeDbPath
    ?? process.env.KNOWLEDGE_DB_PATH
    ?? (dbPath === ':memory:' ? ':memory:' : join(dirname(resolve(dbPath)), 'knowledge.sqlite'))
  const liveKnowledge = useLiveKnowledge ? openLiveKnowledge(resolvedKnowledgeDb) : undefined
  const knowledge = options.knowledge ?? liveKnowledge?.port ?? createMockKnowledgePort()
  const knowledgeMode = options.knowledgeMode ?? (options.knowledge || liveKnowledge ? 'service' : 'mock')
  const rawBrain = options.brain ?? createBrainBridge(dbPath === ':memory:' ? { enabled: false } : {})
  const { brain, sync: syncKnowledge } = liveKnowledge
    ? attachBrainKnowledgeSync(rawBrain, liveKnowledge)
    : { brain: rawBrain, sync: undefined }
  const ops = new OpsStore(store.db)
  const interviewStore = new InterviewStore(store.db)
  const toolsStore = new WorkbenchToolsStore(store.db)
  const modelSettings = createModelSettingsStore({ dbPath })
  const gateway = options.gateway ?? createModelGateway(() => modelSettings.getGatewayConfig())
  const adminRoutes = createAdminRoutes({ store, ops, brain, liveKnowledge, syncKnowledge, modelSettings })
  const reviewRoutes = createReviewRoutes(ops, brain)
  const agent = options.agent ?? createAgentRuntime({ knowledge, brain, gateway })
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
  const allowedOrigins = getAllowedOrigins()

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
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
    const pathname = parsedUrl.pathname
    if (handleUiRoutes(method, pathname, res)) return
    const trustedOrigin = applyCorsHeaders(req, res, allowedOrigins)
    if (!trustedOrigin && method !== 'GET' && method !== 'HEAD') {
      return sendApiError(res, 403, 'FORBIDDEN', '请求来源不受信任。')
    }
    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    // Liveness remains available even when the approved knowledge is not ready.
    if (method === 'GET' && pathname === '/api/health') {
      const knowledgeStatus = await checkKnowledgeReadiness()
      sendJson(res, 200, {
        ok: true,
        service: '@leader/backend',
        knowledgeMode,
        workbenchDb: dbPath === ':memory:' ? ':memory:' : 'configured',
        brainMode: brain.enabled ? 'enabled' : 'disabled',
        agentReady: knowledgeMode === 'mock' || knowledgeStatus.ready,
        knowledgeReady: knowledgeStatus.ready,
        ...(!knowledgeStatus.ready ? { knowledgeReason: knowledgeStatus.reason } : {}),
        modelMode: agent.gateway.isRemoteConfigured() ? 'remote' : 'local-fallback',
      })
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
      sendJson(res, 200, { user: result.user }, { 'Set-Cookie': buildSessionCookie(result.rawToken) })
      return
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody<RegisterRequest>(req)
      const result = auth.registerEmployee(body)
      if (!result.ok) {
        sendApiError(res, result.status, result.error.code, result.error.message)
        return
      }
      sendJson(res, 201, { user: result.user }, { 'Set-Cookie': buildSessionCookie(result.rawToken) })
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
      sendJson(res, 200, await agent.gateway.getCatalog())
      return
    }

    if (pathname.startsWith('/api/admin/') || pathname.startsWith('/api/review/')) {
      const actor = requireAuthenticatedUser(req, res)
      if (!actor) return
      const admin = pathname.startsWith('/api/admin/')
      if (actor.role !== (admin ? 'admin' : 'leader')) {
        return sendApiError(res, 403, 'FORBIDDEN', '当前角色无权操作。')
      }
      return (admin ? adminRoutes : reviewRoutes)(req, res, parsedUrl, actor)
    }

    const context = {
      method, pathname, req, res, store, interviewStore, auth, runService, knowledge, brain, gateway: agent.gateway,
      requireAuthenticatedUser, openSseResponses,
    }
    if (await handleKnowledgeRoutes({ ...context, checkKnowledgeReadiness, knowledgeMode })) return
    if (await handleWorkbenchToolRoutes({ ...context, parsedUrl, toolsStore, knowledgeMode })) return
    if (pathname.startsWith('/api/runs/')) return runRoutes(context)
    if (pathname.startsWith('/api/interviews/')) return interviewRoutes(context)
    if (/^\/api\/(?:conversations|citations|answers)(?:\/|$)/.test(pathname)) return conversationRoutes(context)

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
        if (error instanceof HttpRouteError || error instanceof OpsError
          || error instanceof MemoryReviewError || error instanceof InterviewWorkflowError) {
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
      rawBrain.close?.()
      liveKnowledge?.close()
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
