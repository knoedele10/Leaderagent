export type SearchConditions = { campus?: string; format?: 'online' | 'offline' }

export type KnowledgeScope = {
  campus?: { kind: 'all' | 'unknown' } | { kind: 'specific'; names: string[] }
  format?: 'online' | 'offline' | 'any' | 'unknown'
}

export type KnowledgeDocumentKind = 'policy' | 'fact' | 'case'
export type KnowledgeVisibility = 'public' | 'private'
export type KnowledgeViewer = { userId: string; role: 'employee' | 'leader' | 'admin' }
export type KnowledgeEvidenceKind = KnowledgeDocumentKind | 'judgment'
export type KnowledgeCondition = keyof SearchConditions
export type KnowledgeEvidenceBucket = 'policy' | 'case'
export type KnowledgeSearchPurpose = KnowledgeEvidenceBucket | 'mixed'
export type KnowledgeEvidenceStatus =
  | { status: 'candidates' | 'no_match' }
  | { status: 'missing_conditions'; missingConditions: KnowledgeCondition[] }

export interface KnowledgeCitation {
  citationId: string
  kind: KnowledgeEvidenceKind
  title: string
  locator: string
  version: string
  visibility: KnowledgeVisibility
  text: string
  scope?: KnowledgeScope
  source?: string
}

export type KnowledgePreview =
  | { status: 'ok'; detail: KnowledgeCitation & { sourceCitationIds?: string[]; applicability?: string; exceptions?: string } }
  | { status: 'forbidden' }
  | { status: 'not_found' }

export interface KnowledgeRetrieveInput {
  viewer: KnowledgeViewer
  query: string
  conditions?: SearchConditions
  purpose?: KnowledgeSearchPurpose
}

export interface KnowledgeRetrieveResult {
  documents: KnowledgeCitation[]
  memories: KnowledgeCitation[]
  matchStatus: 'candidates' | 'no_match'
  missingConditions: KnowledgeCondition[]
  evidence?: Partial<Record<KnowledgeEvidenceBucket, KnowledgeEvidenceStatus>>
}

export type SharedMemoryKind = 'principle' | 'case'

interface MemoryWriteRequest {
  actor: KnowledgeViewer
  requestId: string
}

export interface SaveMemoryDraftInput extends MemoryWriteRequest {
  memoryId?: string
  expectedRevision?: number
  kind: SharedMemoryKind
  title: string
  conclusion: string
  sourceCitationIds: string[]
  applicability?: string
  exceptions?: string
  scope?: KnowledgeScope
  visibility: KnowledgeVisibility
}

export interface PublishMemoryInput extends MemoryWriteRequest {
  memoryId: string
  revision: number
}

export interface WithdrawMemoryInput extends MemoryWriteRequest {
  memoryId: string
  expectedRevision: number
  reason: string
}

export type KnowledgeWriteErrorCode = 'forbidden' | 'invalid_input' | 'invalid_source' | 'not_found' | 'conflict'

export class KnowledgeWriteError extends Error {
  constructor(readonly code: KnowledgeWriteErrorCode, message: string) {
    super(message)
    this.name = 'KnowledgeWriteError'
  }
}
