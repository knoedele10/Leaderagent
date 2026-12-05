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

/** 深聊要点沉淀到 Analysis Brain 的目标卡片类型（禁止直接写 policy_rule）。 */
export const INTERVIEW_CARD_TARGETS = ['judgment', 'case_summary', 'style', 'entity'] as const
export type InterviewCardTarget = (typeof INTERVIEW_CARD_TARGETS)[number]

/** 确认单中对冲突卡片的当场裁决方式。 */
export const INTERVIEW_CONFLICT_RESOLUTIONS = ['supersede', 'exception', 'keep_both'] as const
export type InterviewConflictResolution = (typeof INTERVIEW_CONFLICT_RESOLUTIONS)[number]

export interface InterviewConflictItem {
  cardId: string
  cardTitle: string
  cardType: string
  statement: string
  isPolicy: boolean
  reason: string
}

export interface InterviewTakeawayItem {
  id: string
  leaderQuote: string
  cue: string
  response: string
  conditionsNote?: string
  exceptionsNote?: string
  disposition: TakeawayDisposition
  title?: string
  targetType?: InterviewCardTarget
  visibility?: 'public' | 'private'
  conflicts?: InterviewConflictItem[]
  conflictResolution?: InterviewConflictResolution
  conflictTargetId?: string
}

export interface InterviewState {
  roundCode: string
  direction?: InterviewDirection
  topic: string
  status: InterviewStatus
  turnCount: number
  takeaways?: InterviewTakeawayItem[]
  archivedAt?: string
  archivedCardIds?: string[]
}

export interface SummarizeInterviewResponse {
  items: InterviewTakeawayItem[]
}

export interface ConfirmInterviewSummaryRequest {
  items: InterviewTakeawayItem[]
  requestId?: string
}

export interface ConfirmInterviewSummaryResponse {
  archivedAt: string
  principleCount: number
  caseCount: number
  discardedCount: number
  styleCount?: number
  entityCount?: number
  supersededCount?: number
  cardIds?: string[]
}
