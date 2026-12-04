import type { DatabaseSync } from 'node:sqlite'

/** Replay an accepted request even if its old model is no longer in the catalog. Never creates a turn. */
export function replayExistingMessage(db: DatabaseSync, conversationId: string, owner: string, requestId: string, content: string) {
  const row = db.prepare(`SELECT t.content, r.id AS runId, r.assistant_turn_id AS turnId
    FROM turns t JOIN conversations c ON c.id=t.conversation_id
    LEFT JOIN runs r ON r.user_turn_id=t.id
    WHERE c.id=? AND c.user_id=? AND t.request_id=? ORDER BY r.rowid DESC LIMIT 1`)
    .get(conversationId, owner, requestId)
  if (!row) return { kind: 'missing' } as const
  return row.content === content && typeof row.runId === 'string' && typeof row.turnId === 'string'
    ? { kind: 'replay', runId: row.runId, turnId: row.turnId } as const : { kind: 'conflict' } as const
}

export function setRetryModel(db: DatabaseSync, runId: string, modelId: string | undefined) {
  db.prepare("UPDATE runs SET model_id=? WHERE id=? AND status='running' AND retry_of IS NOT NULL").run(modelId ?? null, runId)
}
