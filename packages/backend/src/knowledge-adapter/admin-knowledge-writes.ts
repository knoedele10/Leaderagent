import type { DatabaseSync } from 'node:sqlite'
import type { KnowledgeService, KnowledgeStore } from '@leader/knowledge'
import { queueBrainWrite } from '../brain-bridge/write-queue.js'

type Version = { documentId: string; version: string }

function ruleTargets(input: unknown): Version[] {
  if (!Array.isArray(input) || !input.length) throw new Error('规则文件须是非空数组。')
  const targets = new Map<string, Version>()
  for (const rule of input) {
    const id = rule && typeof rule === 'object' ? Reflect.get(rule, 'citationId') : undefined
    const match = typeof id === 'string' && /^document:([\w.-]+):([\w.-]+):p[1-9]\d*$/i.exec(id)
    if (!match || !match[1] || !match[2]) throw new Error('条款规则需要有效的原文引用 ID。')
    const documentId = match[1], version = match[2]
    targets.set(`${documentId}:${version}`, { documentId, version })
  }
  return [...targets.values()]
}

export function createAdminKnowledgeWrites(dbPath: string, db: DatabaseSync, store: KnowledgeStore, service: KnowledgeService,
  write: <T>(action: () => T) => T) {
  const lock = <T>(action: () => T) => queueBrainWrite(`knowledge:${dbPath}`, async () => write(action))
  const readDoc = db.prepare('SELECT status, active, published, withdrawn FROM knowledge_documents WHERE document_id=? AND version=?')
  const markPublished = db.prepare('UPDATE knowledge_documents SET published=? WHERE document_id=? AND version=?')
  const deactivate = db.prepare('UPDATE knowledge_documents SET active=0 WHERE document_id=? AND version=?')
  const deleteIndex = db.prepare(`DELETE FROM knowledge_search WHERE rowid IN (
    SELECT row_id FROM knowledge_passages WHERE document_id=? AND version=?
  )`)

  function rebuildPublished(target: Version) {
    const { documentId, version } = target
    // The release API also deactivates demo samples. Preserve them for in-place reindexing only.
    const sample = db.prepare('SELECT version FROM knowledge_documents WHERE document_id=? AND sample_active=1').get(documentId)
    const sampleIndex = typeof sample?.version === 'string' ? db.prepare(`
      SELECT f.rowid, f.title_terms, f.section_terms, f.passage_terms FROM knowledge_sample_search f
      JOIN knowledge_passages p ON p.row_id=f.rowid WHERE p.document_id=? AND p.version=?
    `).all(documentId, sample.version) : []
    deleteIndex.run(documentId, version)
    deactivate.run(documentId, version)
    store.publishDocuments([target], { restore: true })
    if (typeof sample?.version === 'string') {
      db.prepare('UPDATE knowledge_documents SET sample_active=1 WHERE document_id=? AND version=?').run(documentId, sample.version)
      const add = db.prepare('INSERT INTO knowledge_sample_search(rowid,title_terms,section_terms,passage_terms) VALUES(?,?,?,?)')
      for (const item of sampleIndex) add.run(item.rowid!, item.title_terms!, item.section_terms!, item.passage_terms!)
    }
  }

  return {
    stageAdminRules(input: unknown) {
      const targets = ruleTargets(input)
      return lock(() => {
        const active: Version[] = []
        for (const target of targets) {
          const { documentId, version } = target
          const row = readDoc.get(documentId, version)
          if (row?.status !== 'reviewed' || row.withdrawn !== 0) throw new Error(`资料 ${documentId} @ ${version} 不存在、未审核或已撤回。`)
          if (row.published === 1) {
            if (row.active !== 1) throw new Error(`资料 ${documentId} @ ${version} 为历史版本；不能变更历史规则。`)
            active.push(target)
          }
        }
        for (const target of active) markPublished.run(0, target.documentId, target.version)
        const result = service.stageRules(input)
        for (const target of active) {
          markPublished.run(1, target.documentId, target.version)
          if (result.staged) rebuildPublished(target)
        }
        return result
      })
    },
    importAdminMarkdown(markdown: string) {
      return lock(() => {
        const imported = store.stageMarkdown(markdown)
        const { documentId, version } = imported
        const row = readDoc.get(documentId, version)
        if (row?.status !== 'reviewed') return imported
        if (row.withdrawn !== 0 || (row.published === 1 && row.active !== 1)) {
          throw new Error('不可通过重传激活已撤回或已被替换的版本，请使用新版本。')
        }
        if (row.published !== 1) {
          if (row.active === 1) { deleteIndex.run(documentId, version); deactivate.run(documentId, version) }
          store.publishDocuments([{ documentId, version }])
        }
        return imported
      })
    },
  }
}
