import type { ApiError } from './auth.js'
import type { InterviewDirection, InterviewState, InterviewStatus } from './interview.js'

export type ConversationMode = 'ask' | 'interview'
export type AnswerConfidence = 'high' | 'medium' | 'low'

export const RISK_FLAGS = ['money', 'personnel', 'external_commitment', 'irreversible'] as const
export type RiskFlag = (typeof RISK_FLAGS)[number]

/** 对应四类记忆的前端展示标签：制度 / 事实 / 案例 / 判断。 */
export type CitationSourceKind = 'policy' | 'fact' | 'case' | 'judgment'
export type CitationVisibility = 'public' | 'private'

export type TracePhase = 'understanding' | 'retrieving' | 'gating' | 'composing'

export interface AnswerReferenceItem {
  id?: string
  kind: 'policy' | 'fact' | 'case' | 'judgment' | 'framework' | 'style'
  title: string
  tags: string[]
  summary: string
  points: string[]
  boundary?: string
  citationId?: string
  source?: 'brain' | 'knowledge' | 'interview'
  score?: number
}

export interface KnowledgeDecisionTrace {
  mode?: 'mock' | 'service'
  scenario?: string
  task?: string
  purpose?: 'policy' | 'fact' | 'case' | 'mixed'
  matchMode?: 'direct' | 'analogical' | 'none'
  conditionKeys?: string[]
  candidateCount: number
  documentCount?: number
  memoryCount?: number
  missingConditions?: string[]
  conflict?: boolean
  exclusions?: Readonly<Record<string, number>>
  retrievalMs?: number
  caseSynthesis?: 'applied' | 'unapproved' | 'unavailable' | 'fallback'
  citations?: Array<{ citationId: string; version?: string }>
  references?: AnswerReferenceItem[]
  styleGuidance?: string[]
}

export interface RunTraceStep {
  stepIndex: number
  phase: TracePhase
  at: string
  knowledge?: KnowledgeDecisionTrace
}

export interface ClarificationOption {
  id: string
  label: string
  fill: string
}

/** 回答卡片下方展示的引用摘要（不泄漏底层知识库内部表结构）。 */
export interface CitationItem {
  citationId: string
  kind: CitationSourceKind
  title: string
  snippet?: string
  locator?: string
  version?: string
  context?: string
  visibility: CitationVisibility
}

/** 右栏抽屉打开后的完整依据详情。 */
export interface CitationDetail extends CitationItem {
  content: string
  source?: string
  sourceCitationIds?: string[]
  applicability?: string
  exceptions?: string
  highlights?: string[]
  statusLabel?: string
  updatedAt?: string
}

export interface BlockedCardTrace {
  refId: string
  title: string
  reason: string
  detail?: string
}

/** 仅向 leader 角色透视展示：本次用到的私密参考项与被条件闸门拦下的项。 */
export interface LeaderReasoningTrace {
  privateItems: CitationItem[]
  blockedItems: BlockedCardTrace[]
}

export interface RunAnswer {
  id: string
  kind?: 'answered' | 'needs_more_info' | 'insufficient' | 'needs_verification' | 'conversation'
  conclusion: string
  steps: string[]
  followUp?: string
  replyDraft?: string
  clarifications?: ClarificationOption[]
  confidence: AnswerConfidence
  riskFlags: RiskFlag[]
  pendingLeaderConfirm: boolean
  citations: CitationItem[]
  leaderTrace?: LeaderReasoningTrace
}

export type RunStatus = 'running' | 'completed' | 'failed'

/** 员工对某条回答保存的反馈，随运行快照回读；无反馈时字段省略。 */
export interface RunFeedback {
  feedbackId: string
  reason: string
}

export interface RunSnapshot {
  id: string
  conversationId: string
  turnId: string
  status: RunStatus
  sequence: number
  text: string
  modelId?: string
  trace: RunTraceStep[]
  answer?: RunAnswer
  error?: ApiError
  feedback?: RunFeedback
}

export type RunSseEvent =
  | { type: 'snapshot'; payload: RunSnapshot }
  | { type: 'trace'; payload: RunTraceStep & { runId: string } }
  | { type: 'delta'; payload: { sequence: number; text: string } }
  | { type: 'final'; payload: RunSnapshot }
  | { type: 'failed'; payload: RunSnapshot }

export type TurnRole = 'asker' | 'twin' | 'interviewer' | 'leader'

export interface ConversationTurn {
  id: string
  role: TurnRole
  content: string
  createdAt: string
  run?: RunSnapshot
}

export interface ConversationSummary {
  id: string
  mode: ConversationMode
  title: string
  updatedAt: string
  roundCode?: string
  interviewStatus?: InterviewStatus
}

export interface ConversationDetail extends ConversationSummary {
  turns: ConversationTurn[]
  interview?: InterviewState
}

export interface CreateConversationRequest {
  id: string
  mode?: ConversationMode
  direction?: InterviewDirection
  topic?: string
}

export interface SendMessageRequest {
  requestId: string
  content: string
  modelId?: string
}

export interface SendMessageResponse {
  turnId: string
  runId: string
}

export interface SubmitFeedbackRequest {
  reason: string
}

export interface SubmitFeedbackResponse {
  feedbackId: string
}
