import type { KnowledgeCitation, KnowledgeVisibility } from './contracts.js'
import type { KnowledgePassage } from './knowledge.js'

export function documentCitationId(documentId: string, version: string, passageId: string) {
  return `document:${documentId}:${version}:${passageId}`
}

export function parseDocumentCitationId(citationId: string): [string, string, string] | undefined {
  const match = /^document:([a-z0-9._-]+):([a-z0-9._-]+):(p[1-9][0-9]*)$/i.exec(citationId)
  if (match?.[1] && match[2] && match[3]) return [match[1], match[2], match[3]]
}

export function documentCitation(passage: KnowledgePassage, visibility: KnowledgeVisibility = 'public'): KnowledgeCitation {
  return {
    citationId: documentCitationId(passage.documentId, passage.version, passage.passageId),
    kind: passage.kind ?? 'fact',
    title: passage.title,
    locator: passage.section,
    version: passage.version,
    visibility,
    text: passage.text,
    ...(passage.context ? { context: passage.context } : {}),
    ...(passage.category ? { category: passage.category } : {}),
    source: passage.source,
    ...(passage.scope ? { scope: passage.scope } : {}),
  }
}

export function memoryCitationId(memoryId: string, revision: number) {
  return `memory:${memoryId}:${revision}`
}

export function parseMemoryCitationId(citationId: string): [string, number] | undefined {
  const match = /^memory:([a-f0-9-]+):([1-9][0-9]*)$/.exec(citationId)
  if (match?.[1] && Number.isSafeInteger(Number(match[2]))) return [match[1], Number(match[2])]
}
