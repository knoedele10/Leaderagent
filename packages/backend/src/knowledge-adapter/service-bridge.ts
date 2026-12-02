import type { CitationDetail, CitationItem } from '@leader/shared'
import type {
  EvidenceBucketStatus,
  KnowledgePort,
  KnowledgePreviewResult,
  KnowledgeRetrieveInput,
  KnowledgeRetrieveResult,
  ViewerContext,
} from './port.js'

/**
 * 与知识库分支（feat/knowledge-shared-memory）中的 KnowledgeService 结构化对齐的最小鸭子类型接口。
 * 待知识库分支合入后可直接传入 KnowledgeService 实例，无需修改 ChatAgent 与路由层代码。
 */
export interface ExternalKnowledgeServiceLike {
  retrieve(input: {
    viewer: ViewerContext
    query: string
    conditions?: { campus?: string; format?: 'online' | 'offline' }
    purpose?: 'policy' | 'case' | 'mixed'
  }):
    | {
        documents: CitationItem[]
        memories: CitationItem[]
        matchStatus?: 'candidates' | 'no_match'
        missingConditions?: Array<'campus' | 'format' | string>
        evidence?: Partial<Record<'policy' | 'case', EvidenceBucketStatus>>
      }
    | Promise<{
        documents: CitationItem[]
        memories: CitationItem[]
        matchStatus?: 'candidates' | 'no_match'
        missingConditions?: Array<'campus' | 'format' | string>
        evidence?: Partial<Record<'policy' | 'case', EvidenceBucketStatus>>
      }>
  preview(
    viewer: ViewerContext,
    citationId: string,
  ):
    | { status: 'ok'; detail: CitationDetail }
    | { status: 'forbidden' }
    | { status: 'not_found' }
    | Promise<KnowledgePreviewResult>
}

function dedupeByCitationId(items: CitationItem[]): CitationItem[] {
  const seen = new Set<string>()
  const output: CitationItem[] = []
  for (const item of items) {
    if (seen.has(item.citationId)) continue
    seen.add(item.citationId)
    output.push(item)
  }
  return output
}

export function createKnowledgeServicePort(service: ExternalKnowledgeServiceLike): KnowledgePort {
  return {
    async retrieve(input: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult> {
      const scopedConditions: { campus?: string; format?: 'online' | 'offline' } = {}
      if (input.conditions?.campus) scopedConditions.campus = input.conditions.campus
      if (input.conditions?.format === 'online' || input.conditions?.format === 'offline') {
        scopedConditions.format = input.conditions.format
      }

      const raw = await service.retrieve({
        viewer: input.viewer,
        query: input.query,
        ...(Object.keys(scopedConditions).length > 0 ? { conditions: scopedConditions } : {}),
        ...(input.purpose ? { purpose: input.purpose } : {}),
      })

      const combined = dedupeByCitationId([...(raw.documents ?? []), ...(raw.memories ?? [])])
      const publicItems = combined.filter((item) => item.visibility === 'public')
      const privateItems = combined.filter((item) => item.visibility === 'private')

      // 双重防御：绝不向非 leader 透传任何 private 条目
      const publicDocuments = (raw.documents ?? []).filter((item) => item.visibility === 'public')
      const publicMemories = (raw.memories ?? []).filter((item) => item.visibility === 'public')

      const result: KnowledgeRetrieveResult = {
        citations: publicItems,
        documents: publicDocuments,
        memories: publicMemories,
        matchStatus: raw.matchStatus ?? (publicItems.length > 0 ? 'candidates' : 'no_match'),
        ...(raw.missingConditions && raw.missingConditions.length > 0
          ? { missingConditions: [...raw.missingConditions] }
          : {}),
        ...(raw.evidence ? { evidence: raw.evidence } : {}),
      }

      if (input.viewer.role === 'leader' || input.viewer.role === 'admin') {
        result.leaderTrace = {
          privateItems,
          blockedItems: [],
        }
      }

      return result
    },

    async preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult> {
      const res = await service.preview(viewer, citationId)
      if (res.status === 'ok' && res.detail.visibility === 'private' && viewer.role !== 'leader' && viewer.role !== 'admin') {
        return { status: 'forbidden' }
      }
      return res
    },
  }
}
