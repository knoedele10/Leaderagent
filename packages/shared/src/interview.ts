/** 领导深聊 6 大采集方向：业务、人物、底盘、打法、偏好、能力。 */
export const INTERVIEW_DIRECTIONS = [
  'business',
  'people',
  'foundation',
  'playbook',
  'preference',
  'capability',
] as const
export type InterviewDirection = (typeof INTERVIEW_DIRECTIONS)[number]

export type InterviewStatus = 'in_progress' | 'summarizing' | 'awaiting_confirm' | 'archived'

/** 收尾确认单中每条要点的定性处置方式。 */
export const TAKEAWAY_DISPOSITIONS = ['principle', 'case_only', 'discard'] as const
export type TakeawayDisposition = (typeof TAKEAWAY_DISPOSITIONS)[number]

export interface InterviewTakeawayItem {
  id: string
  leaderQuote: string
  cue: string
  response: string
  conditionsNote?: string
  exceptionsNote?: string
  disposition: TakeawayDisposition
}

export interface InterviewState {
  roundCode: string
  direction?: InterviewDirection
  topic: string
  status: InterviewStatus
  turnCount: number
  takeaways?: InterviewTakeawayItem[]
}

export interface SummarizeInterviewResponse {
  items: InterviewTakeawayItem[]
}

export interface ConfirmInterviewSummaryRequest {
  items: InterviewTakeawayItem[]
}

export interface ConfirmInterviewSummaryResponse {
  archivedAt: string
  principleCount: number
  caseCount: number
  discardedCount: number
}
