import type { DatabaseSync } from 'node:sqlite'
import { documentCitation, parseDocumentCitationId, parseMemoryCitationId } from './citations.js'
import type {
  KnowledgeCondition,
  KnowledgeEvidenceStatus,
  KnowledgePreview,
  KnowledgeRetrieveInput,
  KnowledgeRetrieveResult,
  KnowledgeSearchPurpose,
  KnowledgeViewer,
  PublishMemoryInput,
  SaveMemoryDraftInput,
  SearchConditions,
  WithdrawMemoryInput,
} from './contracts.js'
import { KnowledgeStore } from './knowledge.js'
import { retrievalLimit } from './retrieval.js'
import { SharedMemoryStore } from './shared-memory.js'

function evidenceStatus(hasCandidates: boolean, missingConditions: KnowledgeCondition[]): KnowledgeEvidenceStatus {
  if (hasCandidates) return { status: 'candidates' }
  if (missingConditions.length) return { status: 'missing_conditions', missingConditions }
  return { status: 'no_match' }
}

/** Role-aware entry point for the backend. Imports and sample inspection use KnowledgeStore. */
export class KnowledgeService {
  private readonly documents: KnowledgeStore
  private readonly memories: SharedMemoryStore

  constructor(db: DatabaseSync) {
    this.documents = new KnowledgeStore(db)
    this.memories = new SharedMemoryStore(db)
  }

  retrieve({ viewer, query, conditions = {}, purpose }: KnowledgeRetrieveInput): KnowledgeRetrieveResult {
    const scope = { campus: conditions.campus?.trim() || undefined, format: conditions.format }
    if (purpose !== undefined) return this.retrieveByPurpose(viewer, query, scope, purpose)

    const documents = this.documents.searchReviewed(query, scope)
    const memories = this.memories.search(viewer, query, scope)
    return {
      documents: documents.hits.map(documentCitation),
      memories: memories.hits,
      matchStatus: documents.hits.length || memories.hits.length ? 'candidates' : 'no_match',
      missingConditions: [...new Set([...documents.missingConditions, ...memories.missingConditions])],
    }
  }

  private retrieveByPurpose(
    viewer: KnowledgeViewer,
    query: string,
    conditions: SearchConditions,
    purpose: KnowledgeSearchPurpose,
  ): KnowledgeRetrieveResult {
    const policies = purpose === 'policy' || purpose === 'mixed'
      ? this.documents.searchReviewed(query, conditions, 'policy')
      : undefined
    const cases = purpose === 'case' || purpose === 'mixed'
      ? this.documents.searchReviewed(query, conditions, 'case')
      : undefined
    const sharedCaseSlots = retrievalLimit - (cases?.hits.length ?? 0)
    const sharedCases = cases && sharedCaseSlots > 0
      ? this.memories.search(viewer, query, conditions, 'case')
      : undefined
    const documents = [...(policies?.hits ?? []), ...(cases?.hits ?? [])].map(documentCitation)
    const memories = sharedCases?.hits.slice(0, sharedCaseSlots) ?? []

    const evidence: NonNullable<KnowledgeRetrieveResult['evidence']> = {}
    if (policies) evidence.policy = evidenceStatus(policies.hits.length > 0, policies.missingConditions)
    if (cases) {
      const missing = [...new Set([...cases.missingConditions, ...(sharedCases?.missingConditions ?? [])])]
      evidence.case = evidenceStatus(cases.hits.length + memories.length > 0, missing)
    }
    const missingConditions = Object.values(evidence).flatMap(result =>
      result.status === 'missing_conditions' ? result.missingConditions : [])
    return {
      documents,
      memories,
      matchStatus: documents.length || memories.length ? 'candidates' : 'no_match',
      missingConditions: [...new Set(missingConditions)],
      evidence,
    }
  }

  preview(viewer: KnowledgeViewer, citationId: string): KnowledgePreview {
    const document = parseDocumentCitationId(citationId)
    if (document) {
      const passage = this.documents.preview(...document)
      if (passage?.status === 'reviewed') {
        return { status: 'ok', detail: documentCitation(passage) }
      }
      return { status: 'not_found' }
    }
    const memory = parseMemoryCitationId(citationId)
    if (memory) return this.memories.preview(viewer, ...memory)
    return { status: 'not_found' }
  }

  saveMemoryDraft(input: SaveMemoryDraftInput) {
    return this.memories.saveMemoryDraft(input)
  }

  publishMemory(input: PublishMemoryInput) {
    return this.memories.publishMemory(input)
  }

  withdrawMemory(input: WithdrawMemoryInput) {
    return this.memories.withdrawMemory(input)
  }
}
