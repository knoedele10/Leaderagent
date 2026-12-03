import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KnowledgeService, KnowledgeStore, openDatabase } from '@leader/knowledge'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgePort } from './port.js'
import { createKnowledgeServicePort } from './service-bridge.js'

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
  const port = createKnowledgeServicePort(service, { includeAllReviewedOnNonPolicy: true })
  let closed = false

  const docsStmt = db.prepare(`
    SELECT document_id, version, kind, scope_json
    FROM knowledge_documents
    WHERE active = 1 AND withdrawn = 0 AND status = 'reviewed'
    ORDER BY document_id, version
  `)
  const memsStmt = db.prepare(`
    SELECT memory_id, revision, kind, visibility, scope_json
    FROM knowledge_memory_revisions
    WHERE status = 'published'
    ORDER BY memory_id, revision
  `)

  return {
    dbPath,
    service,
    store,
    port,
    fingerprint() {
      if (closed) return ''
      const docs = docsStmt.all()
      const mems = memsStmt.all()
      if (!docs.length && !mems.length) return ''
      return createHash('sha256').update(JSON.stringify({ docs, mems })).digest('hex')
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
