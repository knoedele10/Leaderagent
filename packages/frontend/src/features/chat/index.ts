import type { AnswerConfidence, ConversationDetail, RunAnswer } from '@leader/shared'

/** 分身对话主工作台（/chat）占位：承载三角色问答流、把握度标、高风险抄送提示与追问卡。 */
export interface ChatViewState {
  activeConversation: ConversationDetail | null
  streamingText: string
  isRunning: boolean
}

export const confidenceLabels: Record<AnswerConfidence, string> = {
  high: '把握度：高',
  medium: '把握度：中',
  low: '把握度：低',
}

export function needsLeaderAttention(answer: Pick<RunAnswer, 'pendingLeaderConfirm' | 'riskFlags'>): boolean {
  return answer.pendingLeaderConfirm || answer.riskFlags.length > 0
}
