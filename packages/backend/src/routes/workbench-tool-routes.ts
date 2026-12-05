import type { URL } from 'node:url'
import type {
  ActionDraftResponse,
  CreateExperienceCandidateRequest,
  CreatePersonalMemoryRequest,
  KnowledgeSearchResponse,
} from '@leader/shared'
import type { WorkbenchToolsStore } from '../store/workbench-tools.js'
import { decodeSegment, readJsonBody, sendApiError, sendJson } from './http-base.js'
import type { RouteContext } from './route-context.js'

export interface WorkbenchToolRouteContext extends RouteContext {
  parsedUrl: URL
  toolsStore: WorkbenchToolsStore
  knowledgeMode: 'mock' | 'service'
}

export async function handleWorkbenchToolRoutes(context: WorkbenchToolRouteContext): Promise<boolean> {
  const { method, pathname, parsedUrl, req, res, store, toolsStore, knowledge, knowledgeMode, requireAuthenticatedUser } = context

  if (pathname === '/api/memory/items' && (method === 'GET' || method === 'POST')) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    if (method === 'GET') {
      sendJson(res, 200, { items: toolsStore.listMemories(user.id) })
      return true
    }

    const body = await readJsonBody<Partial<CreatePersonalMemoryRequest> | null>(req)
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    const answerId = typeof body?.answerId === 'string' ? body.answerId.trim() : ''
    if (!requestId || requestId.length > 128 || !content || content.length > 1000
      || (body?.answerId !== undefined && (!answerId || answerId.length > 128))) {
      sendApiError(res, 400, 'INVALID_INPUT', '请填写 1–1000 字的记忆，并提供有效的请求编号与可选的回答编号。')
      return true
    }
    if (answerId && !store.getAnswerForOwner(answerId, user.id)) {
      sendApiError(res, 404, 'NOT_FOUND', '对应回答不存在或无权访问。')
      return true
    }
    const result = toolsStore.saveMemory(user.id, { requestId, content, ...(answerId ? { answerId } : {}) })
    if (result.kind === 'conflict') {
      sendApiError(res, 409, 'REQUEST_CONFLICT', '同一请求编号已用于其他记忆内容。')
      return true
    }
    sendJson(res, result.kind === 'created' ? 201 : 200, result.item)
    return true
  }

  const memoryMatch = pathname.match(/^\/api\/memory\/items\/([^/]+)$/)
  if (method === 'DELETE' && memoryMatch?.[1]) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    if (!toolsStore.deleteMemory(user.id, decodeSegment(memoryMatch[1]))) {
      sendApiError(res, 404, 'NOT_FOUND', '记忆不存在或无权访问。')
      return true
    }
    sendJson(res, 200, { ok: true })
    return true
  }

  if (method === 'GET' && pathname === '/api/knowledge/search') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    const query = parsedUrl.searchParams.get('q')?.trim() ?? ''
    const campus = parsedUrl.searchParams.get('campus')?.trim()
    const format = parsedUrl.searchParams.get('format')
    if (!query || query.length > 200 || (campus && campus.length > 100)
      || (format !== null && format !== 'online' && format !== 'offline')) {
      sendApiError(res, 400, 'INVALID_INPUT', '请填写 1–200 字的搜索词，并检查校区与试听形式。')
      return true
    }
    const result = await knowledge.retrieve({
      viewer: { userId: user.id, role: user.role === 'admin' ? 'employee' : user.role },
      query,
      conditions: { ...(campus ? { campus } : {}), ...(format ? { format } : {}) },
    })
    sendJson(res, 200, {
      items: result.citations.filter((item) => item.visibility === 'public'),
      missingConditions: result.missingConditions ?? [],
      mode: knowledgeMode,
    } satisfies KnowledgeSearchResponse)
    return true
  }

  if (method === 'GET' && pathname === '/api/experience-candidates') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    sendJson(res, 200, { items: toolsStore.listCandidates(user.id) })
    return true
  }

  const answerToolMatch = pathname.match(/^\/api\/answers\/([^/]+)\/(action-draft|experience-candidate)$/)
  if (answerToolMatch?.[1] && (
    (method === 'GET' && answerToolMatch[2] === 'action-draft')
    || (method === 'POST' && answerToolMatch[2] === 'experience-candidate')
  )) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    const item = store.getAnswerForOwner(decodeSegment(answerToolMatch[1]), user.id)
    if (!item) {
      sendApiError(res, 404, 'NOT_FOUND', '对应回答不存在或无权访问。')
      return true
    }
    const { source, answer } = item
    if (method === 'GET') {
      const tasks = answer.steps.map((step) => '- [ ] ' + step.trim().replace(/\r?\n/g, '\n  '))
      const draft = [answer.conclusion, '', ...tasks, '', '已核对：___', '待确认：___', '跟进人：___', '计划完成时间：___'].join('\n')
      sendJson(res, 200, { source, draft } satisfies ActionDraftResponse)
      return true
    }
    const body = await readJsonBody<Partial<CreateExperienceCandidateRequest> | null>(req)
    const summary = typeof body?.summary === 'string' ? body.summary.trim() : ''
    if (summary.length < 2 || summary.length > 1000) {
      sendApiError(res, 400, 'INVALID_INPUT', '请填写 2–1000 字的脱敏经验摘要。')
      return true
    }
    const citationIds = [...new Set(answer.citations.filter((c) => c.visibility === 'public').map((c) => c.citationId))]
    if (!citationIds.length) {
      sendApiError(res, 400, 'INVALID_INPUT', '有公开依据的答复才可提交候选经验。')
      return true
    }
    const result = toolsStore.saveCandidate(user.id, source, summary, citationIds)
    if (result.kind === 'conflict') {
      sendApiError(res, 409, 'REQUEST_CONFLICT', '这条答复已有候选经验。')
      return true
    }
    sendJson(res, result.kind === 'created' ? 201 : 200, result.item)
    return true
  }

  return false
}
