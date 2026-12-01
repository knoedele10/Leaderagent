import type { DatabaseSync } from 'node:sqlite'
import { documentCitation, parseDocumentCitationId, parseMemoryCitationId } from './citations.js'
import type {
  KnowledgePreview,
  KnowledgeRetrieveInput,
  KnowledgeRetrieveResult,
  KnowledgeViewer,
  PublishMemoryInput,
  SaveMemoryDraftInput,
  WithdrawMemoryInput,
} from './contracts.js'
import { KnowledgeStore } from './knowledge.js'
import { SharedMemoryStore } from './shared-memory.js'

/** Role-aware entry point for the backend. Imports and sample inspection use KnowledgeStore. */
export class KnowledgeService {
  private readonly documents: KnowledgeStore
  private readonly memories: SharedMemoryStore

  constructor(db: DatabaseSync) {
    this.documents = new KnowledgeStore(db)
    this.memories = new SharedMemoryStore(db)
  }

  retrieve({ viewer, query, conditions = {} }: KnowledgeRetrieveInput): KnowledgeRetrieveResult {
    const scope = { campus: conditions.campus?.trim() || undefined, format: conditions.format }
    const documents = this.documents.searchReviewed(query, scope)
    const memories = this.memories.search(viewer, query, scope)
    return {
      documents: documents.hits.map(documentCitation),
      memories: memories.hits,
      matchStatus: documents.hits.length || memories.hits.length ? 'candidates' : 'no_match',
      missingConditions: [...new Set([...documents.missingConditions, ...memories.missingConditions])],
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
