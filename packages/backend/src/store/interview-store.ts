import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ConfirmInterviewSummaryResponse,
  InterviewDirection,
  InterviewState,
  InterviewStatus,
  InterviewTakeawayItem,
} from '@leader/shared'

interface InterviewRow {
  conversation_id: string
  user_id: string
  round_code: string
  direction: InterviewDirection | null
  topic: string
  status: InterviewStatus
  takeaways_json: string | null
  archived_at: string | null
  archived_card_ids_json: string | null
  confirm_request_id: string | null
  confirm_digest: string | null
  confirm_result_json: string | null
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export type BeginInterviewConfirmResult =
  | { kind: 'not_found' }
  | { kind: 'run_active' }
  | { kind: 'conflict' }
  | { kind: 'request_conflict' }
  | { kind: 'idempotent'; result: ConfirmInterviewSummaryResponse }
  | { kind: 'ready'; roundCode: string; direction?: InterviewDirection; storedTakeaways: InterviewTakeawayItem[] }

export class InterviewStore {
  constructor(readonly db: DatabaseSync) {}

  private runInTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* noop */ }
      throw error
    }
  }

  ensureSession(input: {
    conversationId: string
    userId: string
    direction?: InterviewDirection
    topic: string
    openingText: string
    displayTitle: string
    nowIso?: string
  }): InterviewState {
    return this.runInTx(() => {
      const existing = this.getState(input.conversationId, input.userId)
      if (existing) return existing
      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM interview_sessions WHERE user_id = ?')
        .get(input.userId) as { cnt: number }
      const roundCode = `R${String((countRow?.cnt ?? 0) + 1).padStart(2, '0')}`
      const now = input.nowIso ?? new Date().toISOString()

      this.db.prepare(`
        INSERT INTO interview_sessions (
          conversation_id, user_id, round_code, direction, topic, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'in_progress', ?, ?)
      `).run(input.conversationId, input.userId, roundCode, input.direction ?? null, input.topic, now, now)

      const turnCheck = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM turns WHERE conversation_id = ?')
        .get(input.conversationId) as { cnt: number }
      if ((turnCheck?.cnt ?? 0) === 0 && input.openingText.trim()) {
        this.db.prepare(`
          INSERT INTO turns (id, conversation_id, turn_order, request_id, role, content, model_id, created_at)
          VALUES (?, ?, 1, NULL, 'interviewer', ?, NULL, ?)
        `).run(`turn_${randomUUID()}`, input.conversationId, input.openingText.trim(), now)
      }
      this.db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
        .run(input.displayTitle || `${roundCode} · 深聊`, now, input.conversationId)
      return this.getState(input.conversationId, input.userId)!
    })
  }

  getState(conversationId: string, userId: string): InterviewState | null {
    const row = this.db.prepare(`
      SELECT conversation_id, user_id, round_code, direction, topic, status,
             takeaways_json, archived_at, archived_card_ids_json,
             confirm_request_id, confirm_digest, confirm_result_json
      FROM interview_sessions
      WHERE conversation_id = ? AND user_id = ?
    `).get(conversationId, userId) as InterviewRow | undefined
    if (!row) return null

    const turnRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM turns WHERE conversation_id = ? AND role = 'leader'")
      .get(conversationId) as { cnt: number }
    const takeaways = parseJson<InterviewTakeawayItem[] | undefined>(row.takeaways_json, undefined)
    const archivedCardIds = parseJson<string[] | undefined>(row.archived_card_ids_json, undefined)
    return {
      roundCode: row.round_code,
      ...(row.direction ? { direction: row.direction } : {}),
      topic: row.topic,
      status: row.status,
      turnCount: turnRow?.cnt ?? 0,
      ...(takeaways ? { takeaways } : {}),
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      ...(archivedCardIds ? { archivedCardIds } : {}),
    }
  }

  beginSummarize(conversationId: string, userId: string):
    | { ok: true; state: InterviewState }
    | { ok: false; code: 'NOT_FOUND' | 'ARCHIVED' | 'RUN_ACTIVE' } {
    return this.runInTx(() => {
      const state = this.getState(conversationId, userId)
      if (!state) return { ok: false, code: 'NOT_FOUND' }
      if (state.status === 'archived') return { ok: false, code: 'ARCHIVED' }
      const activeRun = this.db
        .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running' LIMIT 1")
        .get(conversationId) as { id: string } | undefined
      if (activeRun) return { ok: false, code: 'RUN_ACTIVE' }
      this.db.prepare("UPDATE interview_sessions SET status = 'summarizing', updated_at = ? WHERE conversation_id = ?")
        .run(new Date().toISOString(), conversationId)
      return { ok: true, state }
    })
  }

  restoreStatus(conversationId: string, status: InterviewStatus): void {
    this.db.prepare('UPDATE interview_sessions SET status = ?, updated_at = ? WHERE conversation_id = ?')
      .run(status, new Date().toISOString(), conversationId)
  }

  saveTakeaways(conversationId: string, takeaways: InterviewTakeawayItem[], nextStatus: InterviewStatus = 'awaiting_confirm'): void {
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE interview_sessions
      SET takeaways_json = ?, status = ?, updated_at = ?
      WHERE conversation_id = ?
    `).run(JSON.stringify(takeaways), nextStatus, now, conversationId)
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId)
  }

  beginConfirm(conversationId: string, userId: string, requestId: string, digest: string): BeginInterviewConfirmResult {
    return this.runInTx(() => {
      const row = this.db.prepare(`
        SELECT conversation_id, user_id, round_code, direction, topic, status,
               takeaways_json, archived_at, archived_card_ids_json,
               confirm_request_id, confirm_digest, confirm_result_json
        FROM interview_sessions
        WHERE conversation_id = ? AND user_id = ?
      `).get(conversationId, userId) as InterviewRow | undefined
      if (!row) return { kind: 'not_found' }

      if (row.confirm_request_id && row.confirm_request_id === requestId) {
        if (row.confirm_digest === digest && row.confirm_result_json) {
          return { kind: 'idempotent', result: JSON.parse(row.confirm_result_json) as ConfirmInterviewSummaryResponse }
        }
        if (row.confirm_digest !== digest) return { kind: 'request_conflict' }
      }
      if (row.status === 'archived') {
        if (row.confirm_digest === digest && row.confirm_result_json && !requestId) {
          return { kind: 'idempotent', result: JSON.parse(row.confirm_result_json) as ConfirmInterviewSummaryResponse }
        }
        return { kind: 'conflict' }
      }
      const activeRun = this.db
        .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running' LIMIT 1")
        .get(conversationId) as { id: string } | undefined
      if (activeRun) return { kind: 'run_active' }

      return {
        kind: 'ready',
        roundCode: row.round_code,
        ...(row.direction ? { direction: row.direction } : {}),
        storedTakeaways: parseJson<InterviewTakeawayItem[]>(row.takeaways_json, []),
      }
    })
  }

  finishConfirm(conversationId: string, input: {
    items: InterviewTakeawayItem[]
    requestId: string
    digest: string
    result: ConfirmInterviewSummaryResponse
  }): void {
    const now = input.result.archivedAt
    this.runInTx(() => {
      this.db.prepare(`
        UPDATE interview_sessions
        SET status = 'archived',
            takeaways_json = ?,
            archived_at = ?,
            archived_card_ids_json = ?,
            confirm_request_id = ?,
            confirm_digest = ?,
            confirm_result_json = ?,
            updated_at = ?
        WHERE conversation_id = ?
      `).run(
        JSON.stringify(input.items),
        input.result.archivedAt,
        JSON.stringify(input.result.cardIds ?? []),
        input.requestId,
        input.digest,
        JSON.stringify(input.result),
        now,
        conversationId,
      )
      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId)
    })
  }
}
