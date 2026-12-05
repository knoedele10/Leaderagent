import {
  confirmInterviewTakeaways,
  InterviewWorkflowError,
  summarizeInterviewConversation,
} from '../agent/index.js'
import { hasRole } from '../auth/index.js'
import { createBrainBridge } from '../brain-bridge/index.js'
import { InterviewStore } from '../store/interview-store.js'
import { decodeSegment, readJsonBody, sendApiError, sendJson } from './http-base.js'
import type { RouteContext } from './route-context.js'

export async function interviewRoutes(context: RouteContext): Promise<void> {
  const { method, pathname, req, res, store, gateway, requireAuthenticatedUser } = context
  const user = requireAuthenticatedUser(req, res)
  if (!user) return
  if (!hasRole(user, ['leader'])) {
    sendApiError(res, 403, 'FORBIDDEN', '仅领导角色可执行深聊提炼与归档。')
    return
  }

  const match = pathname.match(/^\/api\/interviews\/([^/]+)\/(summarize|confirm)$/)
  if (method !== 'POST' || !match?.[1] || !match[2]) {
    sendApiError(res, 404, 'NOT_FOUND', '深聊接口不存在。')
    return
  }

  const conversationId = decodeSegment(match[1])
  const interviewStore = context.interviewStore ?? new InterviewStore(store.db)
  const brain = context.brain ?? createBrainBridge({ enabled: false })

  try {
    if (match[2] === 'summarize') {
      const result = await summarizeInterviewConversation({
        conversationId, userId: user.id, store, interviewStore, brain, gateway,
      })
      sendJson(res, 200, result)
      return
    }
    const body = await readJsonBody<unknown>(req)
    const result = await confirmInterviewTakeaways({
      conversationId, userId: user.id, body, store, interviewStore, brain, gateway,
    })
    sendJson(res, 200, result)
  } catch (error) {
    if (error instanceof InterviewWorkflowError) {
      sendApiError(res, error.status, error.code, error.message)
      return
    }
    throw error
  }
}
