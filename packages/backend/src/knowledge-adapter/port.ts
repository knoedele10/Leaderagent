import type {
  CitationDetail,
  CitationItem,
  LeaderReasoningTrace,
  UserRole,
} from '@leader/shared'
import type { KnowledgeRuleConditions, KnowledgeScope, PublishMemoryInput, SaveMemoryDraftInput, WithdrawMemoryInput } from '@leader/knowledge'

/** 每次检索和原文预览必须透传调用方身份，便于知识库侧做角色权限隔离。 */
export interface ViewerContext {
  userId: string
  role: UserRole
}

export interface KnowledgeConditions {
  campus?: string
  format?: 'online' | 'offline'
  refundStage?: 'before_start' | 'after_start'
  pendingQuestion?: string
  activeQuestion?: string
  scenario?: string
  task?: string
  [key: string]: string | undefined
}

export type KnowledgeEvidenceBucket = 'policy' | 'fact' | 'case'
export type KnowledgePurpose = KnowledgeEvidenceBucket | 'mixed'

export type EvidenceBucketStatus =
  | { status: 'candidates' | 'no_match' | 'conflict' }
  | { status: 'missing_conditions'; missingConditions: string[] }

export interface KnowledgeRetrieveInput {
  viewer: ViewerContext
  query: string
  conditions?: KnowledgeConditions
  purpose?: KnowledgePurpose
  scenario?: string
  task?: string
}

export interface KnowledgeRetrieveResult {
  citations: CitationItem[]
  documents?: CitationItem[]
  memories?: CitationItem[]
  matchStatus?: 'candidates' | 'no_match'
  missingConditions?: string[]
  evidence?: Partial<Record<KnowledgeEvidenceBucket, EvidenceBucketStatus>>
  conflictDetected?: boolean
  conflictSummary?: string
  diagnostics?: { exclusions?: Readonly<Record<string, number>> }
  leaderTrace?: LeaderReasoningTrace
}

export type KnowledgePreviewResult =
  | { status: 'ok'; detail: CitationDetail }
  | { status: 'forbidden' }
  | { status: 'not_found' }

export type KnowledgeReadiness =
  | { ready: true }
  | {
      ready: false
      reason: 'mock_mode' | 'empty_library' | 'pilot_not_configured' | 'invalid_pilot_manifest'
        | 'pilot_references_missing' | 'knowledge_unavailable'
    }

export interface KnowledgeCatalog {
  documents: Array<{
    documentId: string
    version: string
    title: string
    category?: string
    kind?: KnowledgeEvidenceBucket
    scope?: KnowledgeScope
  }>
  scenarios: Array<{
    scenario: string
    task?: string
    category?: string
    citationId: string
    title: string
    locator: string
    requiredConditions: string[]
    appliesWhen?: KnowledgeRuleConditions
    exclusions?: KnowledgeRuleConditions[]
  }>
}

/**
 * 后端知识库防腐端口（Anti-Corruption Layer）。
 * 知识库包（@leader/knowledge）内部结构未来如何重构，只需替换或升级此接口的适配器实现，
 * 严禁在 knowledge-adapter 目录外直接耦合知识库底层表结构与实现细节。
 */
export type CitationUse = 'answer' | 'analogy' | 'support'

export interface KnowledgePort {
  retrieve(input: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult>
  preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult>
  readiness?(): Promise<KnowledgeReadiness>
  catalog?(viewer: ViewerContext): Promise<KnowledgeCatalog>
  saveMemoryDraft?(input: SaveMemoryDraftInput): Promise<{ memoryId: string; revision: number; status: 'draft' }>
  publishMemory?(input: PublishMemoryInput): Promise<{ memoryId: string; revision: number; status: 'published'; citationId: string }>
  withdrawMemory?(input: WithdrawMemoryInput): Promise<{ memoryId: string; revision: number; status: 'withdrawn' }>
  /** Strict current authority by default; historical case and synthesis support are reference-only. */
  resolveForAnswer?(viewer: ViewerContext, citationId: string, conditions: KnowledgeConditions,
    use?: CitationUse): Promise<CitationItem | null>
}
