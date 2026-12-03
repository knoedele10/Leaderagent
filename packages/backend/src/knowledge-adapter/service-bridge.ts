import type { CitationDetail, CitationItem, CitationSourceKind, CitationVisibility } from '@leader/shared'
import type { PublishMemoryInput, SaveMemoryDraftInput, WithdrawMemoryInput } from '@leader/knowledge'
import { retrievalConditions, type PilotConfiguration } from './pilot-readiness.js'
import type {
  EvidenceBucketStatus, KnowledgeCatalog, KnowledgeEvidenceBucket, KnowledgePort, KnowledgePreviewResult,
  KnowledgeReadiness, KnowledgeRetrieveInput, KnowledgeRetrieveResult, ViewerContext,
} from './port.js'

interface KnowledgeHitLike {
  citationId: string
  kind: CitationSourceKind
  title: string
  visibility: CitationVisibility
  text?: string
  snippet?: string
  content?: string
  locator?: string
  version?: string
  context?: string
  source?: string
  sourceCitationIds?: string[]
  applicability?: string
  exceptions?: string
  highlights?: string[]
  statusLabel?: string
  updatedAt?: string
}

interface KnowledgeRetrieveLike {
  documents: KnowledgeHitLike[]
  memories: KnowledgeHitLike[]
  matchStatus?: 'candidates' | 'no_match'
  missingConditions?: string[]
  evidence?: Partial<Record<KnowledgeEvidenceBucket, EvidenceBucketStatus>>
  conflictDetected?: boolean
  conflictSummary?: string
  diagnostics?: { exclusions?: Readonly<Record<string, number>> }
}

type KnowledgePreviewLike =
  | { status: 'ok'; detail: KnowledgeHitLike }
  | { status: 'forbidden' }
  | { status: 'not_found' }

/** Require only fields used by the backend and allow the knowledge service to stay synchronous. */
export interface ExternalKnowledgeServiceLike {
  retrieve(input: KnowledgeRetrieveInput): KnowledgeRetrieveLike | Promise<KnowledgeRetrieveLike>
  preview(viewer: ViewerContext, citationId: string): KnowledgePreviewLike | Promise<KnowledgePreviewLike>
  readiness?(): { activeReviewedDocuments: number; activeReviewedPassages: number }
  catalog?(viewer: ViewerContext): KnowledgeCatalog | Promise<KnowledgeCatalog>
  saveMemoryDraft?(input: SaveMemoryDraftInput): Awaited<ReturnType<NonNullable<KnowledgePort['saveMemoryDraft']>>>
  publishMemory?(input: PublishMemoryInput): Awaited<ReturnType<NonNullable<KnowledgePort['publishMemory']>>>
  withdrawMemory?(input: WithdrawMemoryInput): Awaited<ReturnType<NonNullable<KnowledgePort['withdrawMemory']>>>
}

export type ServiceBridgeOptions =
  | PilotConfiguration
  | { includeAllReviewedOnNonPolicy?: boolean; pilot?: PilotConfiguration }

const permittedViewer = (v: ViewerContext): ViewerContext => (v.role === 'admin' ? { ...v, role: 'employee' } : v)

function resolveOptions(input?: ServiceBridgeOptions) {
  if (!input) return { pilot: { status: 'not_configured' } as PilotConfiguration, includeAll: false }
  if ('status' in input) return { pilot: input, includeAll: false }
  return {
    pilot: input.pilot ?? ({ status: 'not_configured' } as PilotConfiguration),
    includeAll: Boolean(input.includeAllReviewedOnNonPolicy),
  }
}

function toCitationItem(item: KnowledgeHitLike): CitationItem {
  const snippet = item.text?.trim() ? item.text : item.snippet
  return {
    citationId: item.citationId,
    kind: item.kind,
    title: item.title,
    ...(snippet ? { snippet } : {}),
    ...(item.locator ? { locator: item.locator } : {}),
    ...(item.version ? { version: item.version } : {}),
    ...(item.context ? { context: item.context } : {}),
    visibility: item.visibility,
  }
}

function toCitationDetail(item: KnowledgeHitLike): CitationDetail {
  return {
    ...toCitationItem(item),
    content: item.content ?? item.text ?? item.snippet ?? '',
    ...(item.source ? { source: item.source } : {}),
    ...(item.sourceCitationIds?.length ? { sourceCitationIds: [...item.sourceCitationIds] } : {}),
    ...(item.applicability ? { applicability: item.applicability } : {}),
    ...(item.exceptions ? { exceptions: item.exceptions } : {}),
    ...(item.highlights ? { highlights: item.highlights } : {}),
    ...(item.statusLabel ? { statusLabel: item.statusLabel } : {}),
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
  }
}

function dedupeByCitationId(items: CitationItem[]): CitationItem[] {
  const ids = new Set<string>()
  return items.filter(({ citationId }) => {
    if (ids.has(citationId)) return false
    ids.add(citationId)
    return true
  })
}

export function createKnowledgeServicePort(
  service: ExternalKnowledgeServiceLike,
  options?: ServiceBridgeOptions,
): KnowledgePort {
  const { pilot, includeAll } = resolveOptions(options)
  const catalog = service.catalog?.bind(service)
  const saveMemoryDraft = service.saveMemoryDraft?.bind(service)
  const publishMemory = service.publishMemory?.bind(service)
  const withdrawMemory = service.withdrawMemory?.bind(service)

  return {
    async retrieve(input: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult> {
      const conditions = retrievalConditions(input.conditions)
      const base = {
        viewer: permittedViewer(input.viewer),
        query: input.query,
        ...(conditions ? { conditions } : {}),
        ...(input.scenario ? { scenario: input.scenario } : {}),
        ...(input.task ? { task: input.task } : {}),
      }
      const raw = await service.retrieve({ ...base, ...(input.purpose ? { purpose: input.purpose } : {}) })
      const broad = includeAll && input.purpose && input.purpose !== 'policy'
        ? await service.retrieve(base)
        : undefined
      const documents = [...raw.documents, ...(broad?.documents ?? [])].map(toCitationItem)
      const memories = [...raw.memories, ...(broad?.memories ?? [])].map(toCitationItem)
      const combined = dedupeByCitationId([...documents, ...memories])
      const publicItems = combined.filter(item => item.visibility === 'public')
      const missingConditions = [...new Set([...(raw.missingConditions ?? []), ...(broad?.missingConditions ?? [])])]
      const evidence = raw.evidence ?? broad?.evidence
      const result: KnowledgeRetrieveResult = {
        citations: publicItems,
        documents: dedupeByCitationId(documents.filter(item => item.visibility === 'public')),
        memories: dedupeByCitationId(memories.filter(item => item.visibility === 'public')),
        matchStatus: publicItems.length > 0 ? 'candidates' : 'no_match',
        ...(missingConditions.length ? { missingConditions } : {}),
        ...(evidence ? { evidence } : {}),
        ...(raw.conflictDetected ? { conflictDetected: true } : {}),
        ...(raw.conflictSummary ? { conflictSummary: raw.conflictSummary } : {}),
        ...(raw.diagnostics ? { diagnostics: raw.diagnostics } : {}),
      }
      if (input.viewer.role === 'leader') {
        result.leaderTrace = { privateItems: combined.filter(item => item.visibility === 'private'), blockedItems: [] }
      }
      return result
    },

    async preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult> {
      const result = await service.preview(permittedViewer(viewer), citationId)
      if (result.status !== 'ok') return result
      if (result.detail.visibility === 'private' && viewer.role !== 'leader') return { status: 'forbidden' }
      if (result.detail.citationId !== citationId) return { status: 'not_found' }
      if (result.detail.content === undefined && result.detail.text === undefined
        && result.detail.snippet === undefined) return { status: 'not_found' }
      return { status: 'ok', detail: toCitationDetail(result.detail) }
    },

    async readiness(): Promise<KnowledgeReadiness> {
      if (!service.readiness) return { ready: false, reason: 'knowledge_unavailable' }
      const counts = service.readiness()
      if (!counts.activeReviewedDocuments || !counts.activeReviewedPassages) {
        return { ready: false, reason: 'empty_library' }
      }
      if (pilot.status !== 'configured') {
        return { ready: false, reason: pilot.status === 'invalid' ? 'invalid_pilot_manifest' : 'pilot_not_configured' }
      }
      for (const { request, expectedCitationIds } of pilot.cases) {
        const result = await service.retrieve(request)
        const top = result.documents.filter(hit => hit.visibility === 'public').slice(0, 3)
        if (result.conflictDetected || (result.missingConditions?.length ?? 0) > 0
          || expectedCitationIds.some(id => !top.some(hit => hit.citationId === id))) {
          return { ready: false, reason: 'pilot_references_missing' }
        }
        for (const id of expectedCitationIds) {
          const preview = await service.preview(request.viewer, id)
          if (preview.status !== 'ok' || preview.detail.visibility !== 'public' || preview.detail.citationId !== id) {
            return { ready: false, reason: 'pilot_references_missing' }
          }
        }
      }
      return { ready: true }
    },

    ...(catalog ? { catalog: async (viewer: ViewerContext) => catalog(permittedViewer(viewer)) } : {}),
    ...(saveMemoryDraft ? { saveMemoryDraft: async (input: SaveMemoryDraftInput) => saveMemoryDraft(input) } : {}),
    ...(publishMemory ? { publishMemory: async (input: PublishMemoryInput) => publishMemory(input) } : {}),
    ...(withdrawMemory ? { withdrawMemory: async (input: WithdrawMemoryInput) => withdrawMemory(input) } : {}),
  }
}
