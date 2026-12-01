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

export interface KnowledgeRetrieveInput {
  viewer: ViewerContext
  query: string
  conditions?: Record<string, string>
}

export interface KnowledgeRetrieveResult {
  citations: CitationItem[]
  leaderTrace?: LeaderReasoningTrace
  missingConditions?: string[]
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
export interface KnowledgePort {
  retrieve(input: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult>
  preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult>
}
