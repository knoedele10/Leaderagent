import type { CitationDetail, CitationItem } from '@leader/shared'
import type {
  EvidenceBucketStatus, KnowledgePort, KnowledgePreviewResult, KnowledgeRetrieveInput, KnowledgeRetrieveResult, ViewerContext,
} from './port.js'

interface ServiceCitation extends CitationItem { text?: string }
interface ServiceDetail extends ServiceCitation { content?: string }
interface ServiceRetrieve {
  documents: ServiceCitation[]
  memories: ServiceCitation[]
  matchStatus?: 'candidates' | 'no_match'
  missingConditions?: string[]
  evidence?: Partial<Record<'policy' | 'case', EvidenceBucketStatus>>
}
type ServicePreview = { status: 'ok'; detail: ServiceDetail } | { status: 'forbidden' } | { status: 'not_found' }

/** Public structure of @leader/knowledge, without importing or writing its persistence layer. */
export interface ExternalKnowledgeServiceLike {
  retrieve(input: {
    viewer: ViewerContext; query: string; conditions?: { campus?: string; format?: 'online' | 'offline' }
    purpose?: KnowledgeRetrieveInput['purpose']
  }): ServiceRetrieve | Promise<ServiceRetrieve>
  preview(viewer: ViewerContext, citationId: string): ServicePreview | Promise<ServicePreview>
}
const permittedViewer = (v: ViewerContext): ViewerContext => v.role === 'admin' ? { ...v, role: 'employee' } : v

function summary(raw: ServiceCitation): CitationItem {
  return { citationId: raw.citationId, title: raw.title, kind: raw.kind, visibility: raw.visibility,
    ...(raw.locator !== undefined ? { locator: raw.locator } : {}),
    ...(raw.snippet !== undefined || raw.text !== undefined ? { snippet: (raw.snippet ?? raw.text ?? '').slice(0, 480) } : {}) }
}
function distinct(items: CitationItem[]) {
  return [...new Map(items.map(item => [item.citationId, item])).values()]
}

export function createKnowledgeServicePort(service: ExternalKnowledgeServiceLike): KnowledgePort {
  return {
    async retrieve(input): Promise<KnowledgeRetrieveResult> {
      const { campus, format } = input.conditions ?? {}
      const scoped = { ...(campus ? { campus } : {}), ...(format === 'online' || format === 'offline' ? { format } : {}) }
      const raw = await service.retrieve({ viewer: permittedViewer(input.viewer), query: input.query,
        ...(Object.keys(scoped).length ? { conditions: scoped } : {}), ...(input.purpose ? { purpose: input.purpose } : {}) })
      const publicItems = (items: ServiceCitation[]) => items.filter(c => c.visibility === 'public').map(summary)
      const documents = publicItems(raw.documents)
      const memories = publicItems(raw.memories)
      const citations = distinct([...documents, ...memories])
      const result: KnowledgeRetrieveResult = {
        citations, documents, memories, matchStatus: citations.length ? 'candidates' : 'no_match',
        ...(raw.missingConditions?.length ? { missingConditions: [...raw.missingConditions] } : {}),
        ...(raw.evidence ? { evidence: raw.evidence } : {}),
      }
      if (input.viewer.role === 'leader') {
        result.leaderTrace = { privateItems: distinct([...raw.documents, ...raw.memories]
          .filter(item => item.visibility === 'private').map(summary)), blockedItems: [] }
      }
      return result
    },
    async preview(viewer, citationId): Promise<KnowledgePreviewResult> {
      const res = await service.preview(permittedViewer(viewer), citationId)
      if (res.status !== 'ok') return res
      if (res.detail.visibility === 'private' && viewer.role !== 'leader') return { status: 'forbidden' }
      if (res.detail.citationId !== citationId) return { status: 'not_found' }
      const content = res.detail.content ?? res.detail.text
      if (content === undefined) return { status: 'not_found' }
      const detail: CitationDetail = { ...summary(res.detail), content }
      return { status: 'ok', detail }
    },
  }
}
