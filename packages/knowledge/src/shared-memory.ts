import { createHash, randomUUID } from 'node:crypto'
import { isSearchablePassage } from './knowledge.js'
import type { DatabaseSync } from 'node:sqlite'
import { documentCitationId, memoryCitationId, parseDocumentCitationId } from './citations.js'
import {
  KnowledgeWriteError,
  type KnowledgeCitation,
  type KnowledgePreview,
  type KnowledgeScope,
  type KnowledgeViewer,
  type KnowledgeVisibility,
  type PublishMemoryInput,
  type SaveMemoryDraftInput,
  type SearchConditions,
  type SharedMemoryKind,
  type WithdrawMemoryInput,
} from './contracts.js'
import { buildMatch, decodeScope, selectScopedMatches, tokenize } from './retrieval.js'

const schema = `
  CREATE TABLE IF NOT EXISTS knowledge_memory_revisions (
    row_id INTEGER PRIMARY KEY,
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'superseded', 'withdrawn')),
    kind TEXT NOT NULL CHECK (kind IN ('principle', 'case')),
    title TEXT NOT NULL,
    conclusion TEXT NOT NULL,
    applicability TEXT,
    exceptions TEXT,
    scope_json TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    published_by TEXT,
    published_at TEXT,
    withdrawn_by TEXT,
    withdrawn_at TEXT,
    withdrawal_reason TEXT,
    UNIQUE (memory_id, revision)
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_memory_one_published
    ON knowledge_memory_revisions (memory_id) WHERE status = 'published';

  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_memory_one_draft
    ON knowledge_memory_revisions (memory_id) WHERE status = 'draft';

  CREATE TABLE IF NOT EXISTS knowledge_memory_sources (
    revision_id INTEGER NOT NULL REFERENCES knowledge_memory_revisions (row_id) ON DELETE CASCADE,
    source_passage_id INTEGER NOT NULL REFERENCES knowledge_passages (row_id),
    position INTEGER NOT NULL,
    PRIMARY KEY (revision_id, source_passage_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS knowledge_memory_writes (
    actor_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY (actor_id, operation, request_id)
  ) STRICT;

  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_memory_search
    USING fts5(title_terms, judgment_terms, tokenize = 'unicode61');
`

// Both search and direct preview check the current state of the exact source versions.
const sourceState = `
  SELECT 1 FROM knowledge_memory_sources s
  JOIN knowledge_passages p ON p.row_id = s.source_passage_id
  JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
  LEFT JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id
  WHERE s.revision_id = m.row_id
`
const invalidSource = `${sourceState} AND (d.withdrawn = 1 OR d.status <> 'reviewed' OR d.published = 0
  OR (m.visibility = 'public' AND r.visibility = 'private'))`
const replacedPolicy = `${sourceState} AND d.kind = 'policy' AND d.active = 0`

type MemoryRow = {
  row_id: number
  memory_id: string
  revision: number
  status: 'draft' | 'published' | 'superseded' | 'withdrawn'
  kind: SharedMemoryKind
  title: string
  conclusion: string
  applicability: string | null
  exceptions: string | null
  scope_json: string | null
  visibility: KnowledgeVisibility
}

type WriteOperation = 'save' | 'publish' | 'withdraw'

function required(value: string, field: string) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeWriteError('invalid_input', `${field} 不能为空。`)
  }
  return value.trim()
}

function publishingActor(actor: KnowledgeViewer) {
  if (actor?.role !== 'leader') throw new KnowledgeWriteError('forbidden', '只有领导可以改写共享经验。')
  return required(actor.userId, '操作者 ID')
}

function checkedRevision(revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new KnowledgeWriteError('invalid_input', '版本须为正整数。')
  }
  return revision
}

function checkedScope(scope?: KnowledgeScope) {
  if (scope === undefined) return null
  try {
    return JSON.stringify(decodeScope(JSON.stringify(scope)))
  } catch {
    throw new KnowledgeWriteError('invalid_input', '适用范围须包含有效的校区或试听形式。')
  }
}

function asCitation(row: MemoryRow): KnowledgeCitation {
  return {
    citationId: memoryCitationId(row.memory_id, row.revision),
    kind: row.kind === 'principle' ? 'judgment' : 'case',
    title: row.title,
    locator: row.kind === 'principle' ? '共享经验 · 原则' : '共享经验 · 案例',
    version: String(row.revision),
    visibility: row.visibility,
    ...(row.scope_json ? { scope: decodeScope(row.scope_json) } : {}),
    text: [
      row.conclusion,
      row.applicability && `适用条件：${row.applicability}`,
      row.exceptions && `例外：${row.exceptions}`,
    ].filter(Boolean).join('\n'),
  }
}

export class SharedMemoryStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(schema)
  }

  saveMemoryDraft(input: SaveMemoryDraftInput) {
    const actorId = publishingActor(input.actor)
    if (input.kind !== 'principle' && input.kind !== 'case') {
      throw new KnowledgeWriteError('invalid_input', '经验类型须为原则或案例。')
    }
    if (input.visibility !== 'public' && input.visibility !== 'private') {
      throw new KnowledgeWriteError('invalid_input', '经验可见性无效。')
    }
    if (!Array.isArray(input.sourceCitationIds) || input.sourceCitationIds.length === 0) {
      throw new KnowledgeWriteError('invalid_source', '需要至少一段资料引用。')
    }
    if ((input.memoryId === undefined) !== (input.expectedRevision === undefined)) {
      throw new KnowledgeWriteError('invalid_input', '编辑经验时需要经验 ID 和预期版本。')
    }
    const memoryId = input.memoryId === undefined ? undefined : required(input.memoryId, '经验 ID')
    const expectedRevision = input.expectedRevision === undefined ? undefined : checkedRevision(input.expectedRevision)
    const title = required(input.title, '标题')
    const conclusion = required(input.conclusion, '结论')
    const sourceIds = [...new Set(input.sourceCitationIds.map(id => required(id, '资料引用')))]
    const { kind, visibility } = input
    const applicability = input.applicability?.trim() || null
    const exceptions = input.exceptions?.trim() || null
    const scope = checkedScope(input.scope)

    return this.write('save', actorId, input.requestId, {
      memoryId, expectedRevision, title, conclusion, sourceIds, kind, visibility, applicability, exceptions, scope,
    }, () => {
      const sources = sourceIds.map(id => this.sourcePassageId(id))
      const id = memoryId ?? randomUUID()
      let revision = 1
      if (memoryId) {
        const latest = this.latestRevision(memoryId)
        if (latest.status === 'withdrawn' || latest.revision !== expectedRevision) {
          throw new KnowledgeWriteError('conflict', '经验已撤回或版本发生变化。')
        }
        revision = latest.revision + 1
        if (latest.status === 'draft') {
          this.db.prepare('DELETE FROM knowledge_memory_sources WHERE revision_id = ?').run(latest.row_id)
          this.db.prepare('DELETE FROM knowledge_memory_revisions WHERE row_id = ?').run(latest.row_id)
        }
      }
      const insert = this.db.prepare(`
        INSERT INTO knowledge_memory_revisions
        (memory_id, revision, status, kind, title, conclusion, applicability, exceptions, scope_json, visibility, created_by, created_at)
        VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, revision, kind, title, conclusion, applicability, exceptions, scope, visibility, actorId, new Date().toISOString())
      const link = this.db.prepare(`
        INSERT INTO knowledge_memory_sources (revision_id, source_passage_id, position) VALUES (?, ?, ?)
      `)
      sources.forEach((sourceId, position) => link.run(insert.lastInsertRowid, sourceId, position))
      return { memoryId: id, revision, status: 'draft' as const }
    })
  }

  publishMemory(input: PublishMemoryInput) {
    const actorId = publishingActor(input.actor)
    const memoryId = required(input.memoryId, '经验 ID')
    const revision = checkedRevision(input.revision)
    return this.write('publish', actorId, input.requestId, { memoryId, revision }, () => {
      const draft = this.latestRevision(memoryId)
      if (draft.status !== 'draft' || draft.revision !== revision) {
        throw new KnowledgeWriteError('conflict', '待发布草稿已变更。')
      }
      const approval = this.db.prepare(`
        SELECT 1 FROM knowledge_memory_revisions m
        WHERE m.row_id = ? AND EXISTS (SELECT 1 FROM knowledge_memory_sources WHERE revision_id = m.row_id)
          AND NOT EXISTS (${invalidSource}) AND NOT EXISTS (${replacedPolicy})
      `).get(draft.row_id)
      if (!approval) throw new KnowledgeWriteError('invalid_source', '发布需要未撤回、已审核且适用的出处。')

      this.removePublishedIndex(memoryId)
      this.db.prepare(`
        UPDATE knowledge_memory_revisions SET status = 'superseded' WHERE memory_id = ? AND status = 'published'
      `).run(memoryId)
      this.db.prepare(`
        UPDATE knowledge_memory_revisions SET status = 'published', published_by = ?, published_at = ? WHERE row_id = ?
      `).run(actorId, new Date().toISOString(), draft.row_id)
      this.db.prepare(`
        INSERT INTO knowledge_memory_search (rowid, title_terms, judgment_terms) VALUES (?, ?, ?)
      `).run(draft.row_id, tokenize(draft.title).join(' '), tokenize(asCitation(draft).text).join(' '))
      return { memoryId, revision, status: 'published' as const, citationId: memoryCitationId(memoryId, revision) }
    })
  }

  withdrawMemory(input: WithdrawMemoryInput) {
    const actorId = publishingActor(input.actor)
    const memoryId = required(input.memoryId, '经验 ID')
    const revision = checkedRevision(input.expectedRevision)
    const reason = required(input.reason, '撤回原因')
    return this.write('withdraw', actorId, input.requestId, { memoryId, revision, reason }, () => {
      this.latestRevision(memoryId)
      const published = this.db.prepare(`
        SELECT revision FROM knowledge_memory_revisions WHERE memory_id = ? AND status = 'published'
      `).get(memoryId)
      if (published?.revision !== revision) {
        throw new KnowledgeWriteError('conflict', '经验的正式版本已变更。')
      }
      this.removePublishedIndex(memoryId)
      this.db.prepare(`
        UPDATE knowledge_memory_revisions
        SET status = 'withdrawn', withdrawn_by = ?, withdrawn_at = ?, withdrawal_reason = ?
        WHERE memory_id = ?
      `).run(actorId, new Date().toISOString(), reason, memoryId)
      return { memoryId, revision, status: 'withdrawn' as const }
    })
  }

  search(viewer: KnowledgeViewer, query: string, conditions: SearchConditions, kind: SharedMemoryKind | null = null) {
    return selectScopedMatches(this.rankedMatches(viewer, buildMatch(query), kind), conditions)
  }

  preview(viewer: KnowledgeViewer, memoryId: string, revision: number): KnowledgePreview {
    const row = this.db.prepare(`
      SELECT m.*, active.visibility AS current_visibility
      FROM knowledge_memory_revisions m
      JOIN knowledge_memory_revisions active ON active.memory_id = m.memory_id AND active.status = 'published'
      WHERE m.memory_id = ? AND m.revision = ? AND m.status IN ('published', 'superseded')
        AND NOT EXISTS (${invalidSource})
    `).get(memoryId, revision) as (MemoryRow & { current_visibility: KnowledgeVisibility }) | undefined
    if (!row) return { status: 'not_found' }
    const privateCitation = row.visibility === 'private' || row.current_visibility === 'private'
    if (privateCitation && viewer.role !== 'leader') return { status: 'forbidden' }
    const sources = this.db.prepare(`
      SELECT p.document_id, p.version, p.passage_id
      FROM knowledge_memory_sources s JOIN knowledge_passages p ON p.row_id = s.source_passage_id
      WHERE s.revision_id = ? ORDER BY s.position
    `).all(row.row_id)
    return {
      status: 'ok',
      detail: {
        ...asCitation(row),
        visibility: privateCitation ? 'private' : 'public',
        sourceCitationIds: sources.map(source => documentCitationId(
          source.document_id as string, source.version as string, source.passage_id as string,
        )),
        ...(row.applicability ? { applicability: row.applicability } : {}),
        ...(row.exceptions ? { exceptions: row.exceptions } : {}),
      },
    }
  }

  private *rankedMatches(viewer: KnowledgeViewer, match: string, kind: SharedMemoryKind | null) {
    if (!match) return
    const rows = this.db.prepare(`
      SELECT m.*
      FROM knowledge_memory_search JOIN knowledge_memory_revisions m ON m.row_id = knowledge_memory_search.rowid
      WHERE knowledge_memory_search MATCH ? AND m.status = 'published'
        AND (? IS NULL OR m.kind = ?)
        AND (m.visibility = 'public' OR ? = 'leader')
        AND NOT EXISTS (${invalidSource}) AND NOT EXISTS (${replacedPolicy})
      ORDER BY bm25(knowledge_memory_search, 3.0, 1.0), m.row_id
    `).iterate(match, kind, kind, viewer.role)
    for (const result of rows) {
      const row = result as unknown as MemoryRow
      yield asCitation(row)
    }
  }

  private sourcePassageId(citationId: string) {
    const locator = parseDocumentCitationId(citationId)
    const row = locator && this.db.prepare(`
      SELECT row_id, text FROM knowledge_passages WHERE document_id = ? AND version = ? AND passage_id = ?
    `).get(...locator)
    if ((typeof row?.row_id !== 'number' && typeof row?.row_id !== 'bigint') || !isSearchablePassage(row.text as string)) {
      throw new KnowledgeWriteError('invalid_source', '找不到引用的资料段落。')
    }
    return row.row_id
  }

  private latestRevision(memoryId: string): MemoryRow {
    const row = this.db.prepare(`
      SELECT * FROM knowledge_memory_revisions WHERE memory_id = ? ORDER BY revision DESC LIMIT 1
    `).get(memoryId) as MemoryRow | undefined
    if (!row) throw new KnowledgeWriteError('not_found', '经验不存在。')
    return row
  }

  private removePublishedIndex(memoryId: string) {
    this.db.prepare(`
      DELETE FROM knowledge_memory_search WHERE rowid IN (
        SELECT row_id FROM knowledge_memory_revisions WHERE memory_id = ? AND status = 'published'
      )
    `).run(memoryId)
  }

  private write<T>(
    operation: WriteOperation,
    actorId: string,
    requestId: string,
    payload: object,
    apply: () => T,
  ): T {
    const key = required(requestId, '请求 ID')
    const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const receipt = this.db.prepare(`
        SELECT fingerprint, result_json FROM knowledge_memory_writes
        WHERE actor_id = ? AND operation = ? AND request_id = ?
      `).get(actorId, operation, key)
      let result: T
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) {
          throw new KnowledgeWriteError('conflict', '该请求 ID 已用于其他输入。')
        }
        result = JSON.parse(receipt.result_json as string) as T
      } else {
        result = apply()
        this.db.prepare(`
          INSERT INTO knowledge_memory_writes (actor_id, operation, request_id, fingerprint, result_json)
          VALUES (?, ?, ?, ?, ?)
        `).run(actorId, operation, key, fingerprint, JSON.stringify(result))
      }
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
