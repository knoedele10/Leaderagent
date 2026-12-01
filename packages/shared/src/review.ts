import type { CitationItem } from './chat.js'

export type ReviewTriggerKind = 'high_risk' | 'low_confidence' | 'employee_feedback'
export type ReviewStatus = 'pending' | 'confirmed' | 'corrected'

export interface ReviewQueueItem {
  id: string
  answerId: string
  conversationId: string
  askerName: string
  question: string
  twinReply: string
  triggers: ReviewTriggerKind[]
  feedbackReason?: string
  citations: CitationItem[]
  status: ReviewStatus
  createdAt: string
  resolvedAt?: string
}

export interface ResolveReviewRequest {
  action: 'confirm' | 'correct'
  correctedConclusion?: string
  rationale?: string
  conditionsNote?: string
}

export type WhisperAction = 'confirm' | 'amend' | 'not_applicable' | 'later'

export interface WhisperItem {
  id: string
  triggerLabel: string
  question: string
  options: string[]
  status: 'queued' | 'answered' | 'deferred'
  createdAt: string
}

export interface RespondWhisperRequest {
  action: WhisperAction
  selectedOption?: string
  answerText?: string
}

export type MaterialStatus = 'queued' | 'processing' | 'ready' | 'failed'

export interface MaterialRecord {
  id: string
  name: string
  kind: 'policy' | 'meeting' | 'chat_log' | 'other'
  status: MaterialStatus
  uploadedBy: string
  createdAt: string
  updatedAt: string
  error?: string
}

export interface ModelDescriptor {
  id: string
  label: string
  supportsImage?: boolean
}

export interface ModelCatalogResponse {
  models: ModelDescriptor[]
  defaultModelId: string
}
