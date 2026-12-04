import type { CitationItem } from './chat.js'

export interface AnswerSource {
  answerId: string
  conversationId: string
}

export interface PersonalMemoryItem {
  id: string
  content: string
  source?: AnswerSource
  createdAt: string
}

export interface CreatePersonalMemoryRequest {
  requestId: string
  content: string
  answerId?: string
}

export interface ActionDraftResponse {
  source: AnswerSource
  draft: string
}

export interface CreateExperienceCandidateRequest {
  summary: string
}

export interface ExperienceCandidate {
  id: string
  source: AnswerSource
  summary: string
  citationIds: string[]
  status: 'pending_review'
  createdAt: string
}

export interface KnowledgeSearchResponse {
  items: CitationItem[]
  missingConditions: string[]
  mode: 'mock' | 'service'
}
