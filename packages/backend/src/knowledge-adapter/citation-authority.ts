import type { DatabaseSync } from 'node:sqlite'
import type { KnowledgeService, KnowledgeStore } from '@leader/knowledge'
import type { KnowledgePort } from './port.js'

/** Keep exact-ID currentness checks inside the live knowledge adapter. Historical preview is separate. */
export function createCitationAuthority(db: DatabaseSync, _store: KnowledgeStore, service: KnowledgeService):
  NonNullable<KnowledgePort['resolveForAnswer']> {
  const currentDoc = db.prepare(`SELECT 1 FROM knowledge_documents
    WHERE document_id = ? AND version = ? AND active = 1 AND published = 1 AND withdrawn = 0 AND status = 'reviewed'`)
  const existingCase = db.prepare(`SELECT 1 FROM knowledge_documents
    WHERE document_id = ? AND version = ? AND published = 1 AND withdrawn = 0 AND status = 'reviewed'`)
  const published = db.prepare(`SELECT 1 FROM knowledge_memory_revisions m
    WHERE m.memory_id = ? AND m.revision = ? AND m.status = 'published' AND m.visibility = 'public'
      AND EXISTS (SELECT 1 FROM knowledge_memory_sources s WHERE s.revision_id = m.row_id)
      AND NOT EXISTS (
        SELECT 1 FROM knowledge_memory_sources s
        LEFT JOIN knowledge_passages p ON p.row_id = s.source_passage_id
        LEFT JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
        WHERE s.revision_id = m.row_id AND (d.document_id IS NULL OR d.withdrawn = 1
          OR d.status <> 'reviewed' OR d.published = 0 OR (d.kind = 'policy' AND d.active = 0))
      )`)
  return async (viewer, citationId, conditions, use = 'answer') => {
    const doc = /^document:([\w.-]+):([\w.-]+):p[1-9]\d*$/i.exec(citationId)
    const memory = /^memory:([a-f0-9-]+):([1-9]\d*)$/i.exec(citationId)
    if (!doc && (!memory || !published.get(memory[1]!, Number(memory[2])))) return null
    const result = service.preview(viewer.role === 'admin' ? { ...viewer, role: 'employee' } : viewer, citationId)
    if (result.status !== 'ok' || result.detail.visibility !== 'public') return null
    const { detail } = result
    const historicalCase = detail.kind === 'case' && use !== 'answer'
    if (doc && !(historicalCase ? existingCase : currentDoc).get(doc[1]!, doc[2]!)) return null
    if (!historicalCase && use !== 'support') {
      const { campus, format } = detail.scope ?? {}
      const strict = detail.kind === 'policy' || detail.kind === 'judgment'
      if (campus?.kind === 'specific' && (!conditions.campus || !campus.names.includes(conditions.campus))) return null
      if (strict && conditions.campus && campus?.kind !== 'specific' && campus?.kind !== 'all') return null
      if ((format === 'online' || format === 'offline') && conditions.format !== format) return null
      if (strict && conditions.format && (format === undefined || format === 'unknown')) return null
    }
    return {
      citationId: detail.citationId, title: detail.title, kind: detail.kind, visibility: 'public',
      locator: detail.locator, snippet: detail.text.slice(0, 480),
      ...(detail.version ? { version: detail.version } : {}),
      ...(detail.context ? { context: detail.context } : {}),
    }
  }
}
