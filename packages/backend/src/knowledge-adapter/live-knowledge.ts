import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KnowledgeService, KnowledgeStore, openDatabase } from '@leader/knowledge'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgePort } from './port.js'
import { createKnowledgeServicePort } from './service-bridge.js'
import { loadPilotManifest } from './pilot-readiness.js'
import { createCitationAuthority } from './citation-authority.js'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export interface LiveKnowledgeImportResult {
  documentId: string
  version: string
  imported: boolean
  passageCount: number
}

export type KnowledgeSyncOutcome = 'synced' | 'unchanged' | 'failed'

export interface LiveKnowledgeRuntime {
  dbPath: string
  db: DatabaseSync
  service: KnowledgeService
  store: KnowledgeStore
  port: KnowledgePort
  fingerprint: () => string
  hasKnowledgeFrontmatter: (markdown: string) => boolean
  tryImportMarkdown: (markdown: string) => LiveKnowledgeImportResult | null
  close: () => void
}

function detectKnowledgeFrontmatter(raw: string): boolean {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== '---') return false
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end <= 1) return false
  const header = lines.slice(1, end).join('\n')
  return /^(?:id|version|title|source|status|kind|scope):/m.test(header)
}

export function openLiveKnowledge(rawDbPath: string): LiveKnowledgeRuntime {
  const dbPath = rawDbPath === ':memory:' ? ':memory:' : resolve(workspaceRoot, rawDbPath)
  const db = openDatabase(dbPath)
  const service = new KnowledgeService(db)
  const store = new KnowledgeStore(db)
  const pilot = loadPilotManifest(process.env.KNOWLEDGE_PILOT_MANIFEST)
  const port: KnowledgePort = {
    ...createKnowledgeServicePort(service, { includeAllReviewedOnNonPolicy: true, pilot }),
    resolveForAnswer: createCitationAuthority(db, store, service),
  }
  let closed = false

  const docsStmt = db.prepare(`
    SELECT document_id, version, kind, category, scope_json
    FROM knowledge_documents
    WHERE active = 1 AND withdrawn = 0 AND status = 'reviewed' AND published = 1
    ORDER BY document_id, version
  `)
  const memsStmt = db.prepare(`
    SELECT memory_id, revision, kind, visibility, scope_json
    FROM knowledge_memory_revisions
    WHERE status = 'published'
    ORDER BY memory_id, revision
  `)
  const rulesStmt = db.prepare(`
    SELECT p.document_id, p.version, p.passage_id, r.visibility, r.rule_json
    FROM knowledge_passage_rules r
    JOIN knowledge_passages p ON p.row_id = r.passage_row_id
    JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
    WHERE d.active = 1 AND d.withdrawn = 0 AND d.status = 'reviewed' AND d.published = 1
    ORDER BY p.document_id, p.version, p.passage_id
  `)

  const sourcesStmt = db.prepare(`SELECT m.memory_id, m.revision, d.document_id, d.version,
    d.active, d.status, d.withdrawn, d.published
    FROM knowledge_memory_revisions m JOIN knowledge_memory_sources s ON s.revision_id = m.row_id
    JOIN knowledge_passages p ON p.row_id = s.source_passage_id
    JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
    WHERE m.status = 'published' ORDER BY m.memory_id, m.revision, s.position`)

  return {
    dbPath,
    db,
    service,
    store,
    port,
    fingerprint() {
      if (closed) return ''
      const docs = docsStmt.all()
      const mems = memsStmt.all()
      const rules = rulesStmt.all()
      const sources = sourcesStmt.all()
      return createHash('sha256').update(JSON.stringify({ docs, mems, rules, sources })).digest('hex')
    },
    hasKnowledgeFrontmatter: detectKnowledgeFrontmatter,
    tryImportMarkdown(markdown: string) {
      if (!detectKnowledgeFrontmatter(markdown)) return null
      return store.importMarkdown(markdown)
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}

export function attachBrainKnowledgeSync(
  brain: BrainBridge,
  live: LiveKnowledgeRuntime,
): { brain: BrainBridge; sync: () => Promise<KnowledgeSyncOutcome> } {
  if (!brain.enabled || !brain.build || live.dbPath === ':memory:') {
    return { brain, sync: async () => 'unchanged' }
  }
  let lastSyncedFp = ''
  let inflight: Promise<KnowledgeSyncOutcome> | null = null

  const sync = (): Promise<KnowledgeSyncOutcome> => {
    if (inflight) return inflight
    inflight = (async () => {
      let didSync = false
      while (true) {
        const fp = live.fingerprint()
        if (!fp || fp === lastSyncedFp) return didSync ? 'synced' : 'unchanged'
        const mode = process.env.WORKBENCH_BRAIN_SYNC_MODE === 'auto' ? 'auto' : 'rule'
        const built = await brain.build!({ dbPath: live.dbPath, mode, fallbackToPilot: false })
        if (!built.ok) return 'failed'
        lastSyncedFp = fp
        didSync = true
      }
    })().finally(() => { inflight = null })
    return inflight
  }

  return {
    sync,
    brain: {
      ...brain,
      async query(input) {
        await sync()
        return brain.query(input)
      },
    },
  }
}
