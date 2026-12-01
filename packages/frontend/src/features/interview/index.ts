import type { InterviewDirection, InterviewState, InterviewTakeawayItem } from '@leader/shared'

/** 领导深聊采集工作台（/interview）占位：主题发起面板、沉浸式访谈与《本轮收获确认单》。 */
export const interviewDirectionLabels: Record<InterviewDirection, string> = {
  business: '业务信息',
  people: '人物信息',
  foundation: '本人底盘',
  playbook: '本人打法',
  preference: '本人偏好',
  capability: '本人能力',
}

export interface InterviewWorkspaceState {
  session: InterviewState | null
  draftTakeaways: InterviewTakeawayItem[]
}
