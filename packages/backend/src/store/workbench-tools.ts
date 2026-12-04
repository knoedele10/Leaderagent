import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AnswerSource,
  CreatePersonalMemoryRequest,
  ExperienceCandidate,
  PersonalMemoryItem,
} from '@leader/shared'

interface PersonalMemoryRow {
  id: string
  content: string
  answer_id: string | null
  conversation_id: string | null
  created_at: string
}

interface CandidateRow {
  id: string
  answer_id: string
  conversation_id: string
  summary: string
  citation_ids_json: string
  created_at: string
}

function mapPersonalMemory(row: PersonalMemoryRow): PersonalMemoryItem {
  return {
    id: row.id,
    content: row.content,
    ...(row.answer_id && row.conversation_id
      ? { source: { answerId: row.answer_id, conversationId: row.conversation_id } }
      : {}),
    createdAt: row.created_at,
  }
}

function mapCandidate(row: CandidateRow): ExperienceCandidate {
  return {
    id: row.id,
    source: { answerId: row.answer_id, conversationId: row.conversation_id },
    summary: row.summary,
    citationIds: JSON.parse(row.citation_ids_json) as string[],
    status: 'pending_review',
    createdAt: row.created_at,
  }
}

const selectPersonalMemories = `
  SELECT m.id, m.content, m.answer_id, r.conversation_id, m.created_at
  FROM personal_memory_items m LEFT JOIN runs r ON r.answer_id = m.answer_id
  WHERE m.user_id = ?
`

const selectExperienceCandidates = `
  SELECT c.id, c.answer_id, r.conversation_id, c.summary, c.citation_ids_json, c.created_at
  FROM experience_candidates c JOIN runs r ON r.answer_id = c.answer_id
  WHERE c.user_id = ?
`

type SaveResult<T> =
  | { kind: 'created' | 'existing'; item: T }
  | { kind: 'conflict' }

export class WorkbenchToolsStore {
  constructor(private readonly db: DatabaseSync) {}

  listMemories(userId: string): PersonalMemoryItem[] {
    const rows = this.db.prepare(selectPersonalMemories + ' ORDER BY m.created_at DESC, m.id')
      .all(userId) as unknown as PersonalMemoryRow[]
    return rows.map(mapPersonalMemory)
  }

  saveMemory(userId: string, input: CreatePersonalMemoryRequest): SaveResult<PersonalMemoryItem> {
    const answerId = input.answerId ?? null
    const inserted = this.db.prepare(`
      INSERT INTO personal_memory_items (id, user_id, request_id, content, answer_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, request_id) DO NOTHING
    `).run(randomUUID(), userId, input.requestId, input.content, answerId, new Date().toISOString())
    const row = this.db.prepare(selectPersonalMemories + ' AND m.request_id = ?')
      .get(userId, input.requestId) as unknown as PersonalMemoryRow
    if (row.content !== input.content || row.answer_id !== answerId) return { kind: 'conflict' }
    return { kind: inserted.changes ? 'created' : 'existing', item: mapPersonalMemory(row) }
  }

  deleteMemory(userId: string, memoryId: string): boolean {
    const result = this.db.prepare('DELETE FROM personal_memory_items WHERE user_id = ? AND id = ?')
      .run(userId, memoryId)
    return result.changes > 0
  }

  listCandidates(userId: string): ExperienceCandidate[] {
    const rows = this.db.prepare(selectExperienceCandidates + ' ORDER BY c.created_at DESC, c.id')
      .all(userId) as unknown as CandidateRow[]
    return rows.map(mapCandidate)
  }

  saveCandidate(
    userId: string, source: AnswerSource, summary: string, citationIds: string[],
  ): SaveResult<ExperienceCandidate> {
    const inserted = this.db.prepare(`
      INSERT INTO experience_candidates (id, user_id, answer_id, summary, citation_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, answer_id) DO NOTHING
    `).run(randomUUID(), userId, source.answerId, summary, JSON.stringify(citationIds), new Date().toISOString())
    const row = this.db.prepare(selectExperienceCandidates + ' AND c.answer_id = ?')
      .get(userId, source.answerId) as unknown as CandidateRow
    if (row.summary !== summary) return { kind: 'conflict' }
    return { kind: inserted.changes ? 'created' : 'existing', item: mapCandidate(row) }
  }
}
