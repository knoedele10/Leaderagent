import type {
  AnswerConfidence, InterviewCardTarget, InterviewConflictItem, InterviewConflictResolution,
  InterviewDirection, RiskFlag, TakeawayDisposition,
} from '@leader/shared'

export type BrainRole = 'employee' | 'leader'
export type BrainFailure = 'disabled' | 'busy' | 'timeout' | 'aborted' | 'unavailable' | 'invalid_reply' | 'rejected'
export type BrainReply<T> = { ok: true; value: T } | { ok: false; reason: BrainFailure }
export type BrainWhisperDecision = 'adopt_new' | 'keep_old_as_exception' | 'dismiss'
export type BrainMaterialKind = 'document' | 'interview' | 'chat_log' | 'correction'

export interface BrainMatchScore {
  cosine: number | null
  literal: number
  archetype: number
  semantic: number
  case_detail?: number
  total: number
  hop: number
}
export interface BrainCard {
  id: string
  card_type: string
  title: string
  statement: string
  response?: string
  steps?: string[]
  case_distilled?: boolean
  kb_citation_ids?: string[]
  match_score?: BrainMatchScore
  conditions?: Record<string, unknown>
  decisive_conditions?: string[]
  case_context_conditions?: Array<'campus' | 'format'>
  tags: {
    visibility: 'public' | 'private'
    category?: string
    topics?: string[]
    scenes?: string[]
    risks?: RiskFlag[]
  }
}
export interface BrainQuery {
  match_mode: 'direct' | 'analogical' | 'none'
  recommended_confidence: AnswerConfidence
  direct_seed_ids?: string[]
  matched_cards: BrainCard[]
  matched_skills: BrainCard[]
  private_cards: BrainCard[]
  style_guidance?: string[]
  kb_citation_ids: string[]
  missing_conditions?: string[]
  detected_risks: RiskFlag[]
  query_risks?: RiskFlag[]
  matched_archetypes?: string[]
  used_semantic_index?: boolean
  guardrail_alerts: Array<{ edge_type: string; source: string; target: string }>
  provisional_references: Array<{ card_id: string; statement: string; confidence: 'low'; citeable: false;
    visibility?: 'public' | 'private' }>
}
export interface BrainWhisper {
  whisper_id: string
  kind: string
  question: string
  card_id: string
  visibility?: 'public' | 'private'
  options: BrainWhisperDecision[]
  created_at: string
}
export interface BrainPublish {
  card_ids: string[]
  whisper_ids: string[]
  duplicate: boolean
  skipped: number
}
export interface BrainReceipt {
  ingest: BrainPublish | null
  decision: { card_id: string; decision: BrainWhisperDecision; leader_id: string; note: string } | null
}
export interface BrainInterviewItemInput {
  id: string
  title?: string
  leaderQuote: string
  cue: string
  response: string
  conditionsNote?: string
  exceptionsNote?: string
  conditions?: Record<string, string>
  disposition: TakeawayDisposition
  targetType?: InterviewCardTarget
  visibility?: 'public' | 'private'
  conflictResolution?: InterviewConflictResolution
  conflictTargetId?: string
}
export interface BrainInterviewPublishResult {
  cardIds: string[]
  supersededIds: string[]
  counts: { principle: number; case: number; style: number; entity: number; discarded: number }
  duplicate: boolean
}
export interface BrainArtifacts { version: string; prompt: string; skills: string[] }
export interface BrainBridge {
  enabled: boolean
  readonly brainDir?: string
  close?(): void
  query(input: { query: string; viewerRole: BrainRole; conditions?: Record<string, string>; signal?: AbortSignal }):
    Promise<BrainReply<BrainQuery>>
  artifacts(role: BrainRole, skillIds: string[]): Promise<BrainReply<BrainArtifacts>>
  receipt(input: { requestId?: string; whisperId?: string }): Promise<BrainReply<BrainReceipt>>
  ingest(input: { kind: BrainMaterialKind; text: string; sourceId: string; leaderId?: string; requestId?: string }):
    Promise<BrainReply<BrainPublish>>
  checkInterviewConflicts?(input: { items: BrainInterviewItemInput[]; signal?: AbortSignal }):
    Promise<BrainReply<Record<string, InterviewConflictItem[]>>>
  publishInterview?(input: {
    requestId: string; conversationId: string; roundCode: string; leaderId: string
    direction?: InterviewDirection; items: BrainInterviewItemInput[]; mode?: 'rule' | 'auto'
  }): Promise<BrainReply<BrainInterviewPublishResult>>
  listWhispers(): Promise<BrainReply<BrainWhisper[]>>
  resolveWhisper(input: { whisperId: string; decision: BrainWhisperDecision; leaderId: string; note: string }):
    Promise<BrainReply<{ cardId: string }>>
  compile(input?: { mode?: 'rule' | 'auto' }): Promise<BrainReply<true>>
  build?(input?: { dbPath?: string; mode?: 'rule' | 'auto'; fallbackToPilot?: boolean }):
    Promise<BrainReply<{ sourceMode: string }>>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}
export const validRisk = (value: unknown): value is RiskFlag =>
  value === 'money' || value === 'personnel' || value === 'external_commitment' || value === 'irreversible'
export const validDecision = (value: unknown): value is BrainWhisperDecision =>
  value === 'adopt_new' || value === 'keep_old_as_exception' || value === 'dismiss'

function isMatchScore(value: unknown): value is BrainMatchScore {
  return isRecord(value) && (value.cosine === null || typeof value.cosine === 'number'
    && Number.isFinite(value.cosine) && Math.abs(value.cosine) <= 1)
    && ['literal', 'archetype', 'semantic', 'total'].every(key =>
      typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0)
    && (value.case_detail === undefined || (typeof value.case_detail === 'number'
      && Number.isFinite(value.case_detail) && value.case_detail >= 0))
    && (value.hop === 0 || value.hop === 1 || value.hop === 2)
}

function isCard(value: unknown): value is BrainCard {
  return isRecord(value) && ['id', 'card_type', 'title', 'statement'].every(key => typeof value[key] === 'string')
    && isRecord(value.tags) && (value.tags.visibility === 'public' || value.tags.visibility === 'private')
    && (value.tags.category === undefined || typeof value.tags.category === 'string')
    && (value.tags.topics === undefined || isStringArray(value.tags.topics))
    && (value.tags.scenes === undefined || isStringArray(value.tags.scenes))
    && (value.tags.risks === undefined || Array.isArray(value.tags.risks) && value.tags.risks.every(validRisk))
    && (value.steps === undefined || isStringArray(value.steps))
    && (value.case_distilled === undefined || typeof value.case_distilled === 'boolean')
    && (value.response === undefined || typeof value.response === 'string')
    && (value.kb_citation_ids === undefined || isStringArray(value.kb_citation_ids))
    && (value.match_score === undefined || isMatchScore(value.match_score))
    && (value.conditions === undefined || isRecord(value.conditions))
    && (value.decisive_conditions === undefined || isStringArray(value.decisive_conditions))
    && (value.case_context_conditions === undefined || (Array.isArray(value.case_context_conditions)
      && value.case_context_conditions.every(key => key === 'campus' || key === 'format')))
}

export function isBrainQuery(value: unknown): value is BrainQuery {
  if (!isRecord(value)) return false
  const v = value
  return (v.match_mode === 'direct' || v.match_mode === 'analogical' || v.match_mode === 'none')
    && (v.recommended_confidence === 'low' || v.recommended_confidence === 'medium' || v.recommended_confidence === 'high')
    && [v.matched_cards, v.matched_skills, v.private_cards].every(list => Array.isArray(list) && list.every(isCard))
    && (v.style_guidance === undefined || isStringArray(v.style_guidance))
    && (v.direct_seed_ids === undefined || isStringArray(v.direct_seed_ids))
    && isStringArray(v.kb_citation_ids) && (v.missing_conditions === undefined || isStringArray(v.missing_conditions))
    && Array.isArray(v.detected_risks) && v.detected_risks.every(validRisk)
    && (v.query_risks === undefined || Array.isArray(v.query_risks) && v.query_risks.every(validRisk))
    && Array.isArray(v.guardrail_alerts) && v.guardrail_alerts.every((e: unknown) => isRecord(e)
      && typeof e.edge_type === 'string' && typeof e.source === 'string' && typeof e.target === 'string')
    && Array.isArray(v.provisional_references) && v.provisional_references.every((ref: unknown) => isRecord(ref)
      && typeof ref.card_id === 'string' && typeof ref.statement === 'string' && ref.confidence === 'low'
      && ref.citeable === false && (ref.visibility === undefined || ref.visibility === 'public' || ref.visibility === 'private'))
}

export function isWhisper(value: unknown): value is BrainWhisper {
  return isRecord(value) && ['whisper_id', 'kind', 'question', 'card_id', 'created_at']
    .every(key => typeof value[key] === 'string') && Array.isArray(value.options) && value.options.every(validDecision)
    && (value.visibility === undefined || value.visibility === 'public' || value.visibility === 'private')
}
