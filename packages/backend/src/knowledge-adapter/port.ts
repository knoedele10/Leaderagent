import type {
  CitationDetail,
  CitationItem,
  LeaderReasoningTrace,
  UserRole,
} from '@leader/shared'

/** 每次检索和原文预览必须透传调用方身份，便于知识库侧做角色权限隔离。 */
export interface ViewerContext {
  userId: string
  role: UserRole
}

export interface KnowledgeConditions {
  campus?: string
  format?: 'online' | 'offline'
  pendingQuestion?: string
  [key: string]: string | undefined
}

export type KnowledgePurpose = 'policy' | 'case' | 'mixed'

export type EvidenceBucketStatus =
  | { status: 'candidates' }
  | { status: 'no_match' }
  | { status: 'missing_conditions'; missingConditions: string[] }

export interface KnowledgeRetrieveInput {
  viewer: ViewerContext
  query: string
  conditions?: KnowledgeConditions
  purpose?: KnowledgePurpose
}

export interface KnowledgeRetrieveResult {
  citations: CitationItem[]
  documents?: CitationItem[]
  memories?: CitationItem[]
  matchStatus?: 'candidates' | 'no_match'
  missingConditions?: string[]
  evidence?: Partial<Record<'policy' | 'case', EvidenceBucketStatus>>
  conflictDetected?: boolean
  conflictSummary?: string
  leaderTrace?: LeaderReasoningTrace
}

export type KnowledgePreviewResult =
  | { status: 'ok'; detail: CitationDetail }
  | { status: 'forbidden' }
  | { status: 'not_found' }

/**
 * 后端知识库防腐端口（Anti-Corruption Layer）。
 * 知识库包（@leader/knowledge）内部结构未来如何重构，只需替换或升级此接口的适配器实现，
 * 严禁在 knowledge-adapter 目录外直接耦合知识库底层表结构与实现细节。
 */
export type CitationUse = 'answer' | 'analogy' | 'support'

export interface KnowledgePort {
  retrieve(input: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult>
  preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult>
  /** Strict current authority by default; historical case and synthesis support are reference-only. */
  resolveForAnswer?(viewer: ViewerContext, citationId: string, conditions: KnowledgeConditions,
    use?: CitationUse): Promise<CitationItem | null>
}
