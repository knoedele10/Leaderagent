import { MemoryReviewError, reviewSharedMemory } from '../knowledge-adapter/memory-review.js'
import type { KnowledgeReadiness } from '../knowledge-adapter/port.js'
import { decodeSegment, readJsonBody, sendApiError, sendJson } from './http-base.js'
import type { RouteContext } from './route-context.js'

export { MemoryReviewError }

export async function handleKnowledgeRoutes(
  context: RouteContext & { checkKnowledgeReadiness: () => Promise<KnowledgeReadiness>; knowledgeMode: 'mock' | 'service' },
): Promise<boolean> {
  const { method, pathname, req, res, store, knowledge, requireAuthenticatedUser, checkKnowledgeReadiness, knowledgeMode } = context

  if (method === 'GET' && pathname === '/api/ready') {
    const status = await checkKnowledgeReadiness()
    sendJson(res, status.ready ? 200 : 503, { knowledgeMode, ...status })
    return true
  }

  if (method === 'GET' && pathname === '/api/knowledge/catalog') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    if (!knowledge.catalog) {
      sendApiError(res, 503, 'INTERNAL_ERROR', '当前运行模式没有可用的正式知识目录。')
      return true
    }
    sendJson(res, 200, await knowledge.catalog({ userId: user.id, role: user.role }))
    return true
  }

  const memoryPath = pathname.match(/^\/api\/knowledge\/shared-memory\/([^/]+)\/(publish|withdraw)$/)
  const memoryOperation = pathname === '/api/knowledge/shared-memory/drafts' ? 'draft' : memoryPath?.[2]
  if (method === 'POST' && (memoryOperation === 'draft' || memoryOperation === 'publish' || memoryOperation === 'withdraw')) {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    if (user.role !== 'leader') {
      sendApiError(res, 403, 'FORBIDDEN', '只有领导可以审核共享经验。')
      return true
    }
    const body = await readJsonBody<unknown>(req)
    const result = await reviewSharedMemory(
      knowledge, { userId: user.id, role: user.role }, memoryOperation, body,
      memoryPath?.[1] ? decodeSegment(memoryPath[1]) : undefined,
    )
    sendJson(res, 200, result)
    return true
  }

  if ((method === 'GET' || method === 'PUT') && pathname === '/api/me/answer-preference') {
    const user = requireAuthenticatedUser(req, res)
    if (!user) return true
    if (method === 'GET') {
      sendJson(res, 200, { style: store.getAnswerStyle(user.id) })
      return true
    }
    const body = await readJsonBody<unknown>(req)
    const style = body && typeof body === 'object' && 'style' in body ? body.style : undefined
    if (style !== 'brief' && style !== 'steps') {
      sendApiError(res, 400, 'INVALID_INPUT', '答复偏好须为 brief 或 steps。')
      return true
    }
    store.setAnswerStyle(user.id, style)
    sendJson(res, 200, { style })
    return true
  }

  return false
}
