import type { DatabaseSync } from 'node:sqlite'
import type { AuthUser, MaterialRecord, ReviewQueueItem, ReviewTriggerKind, RunAnswer, WhisperItem } from '@leader/shared'

export type MaterialRoute = 'knowledge_sqlite' | 'document' | 'interview' | 'chat_log'
export interface StoredMaterial extends MaterialRecord { sourceId: string; processingRoute: MaterialRoute | null }
export interface WhisperIntent { fingerprint: string; visibility: 'public' | 'private'; amendmentRequestId?: string }
type StoredWhisper = { item: WhisperItem; intent?: WhisperIntent }
function parseWhisper(raw: string): StoredWhisper {
  const data = JSON.parse(raw) as StoredWhisper | WhisperItem
  return 'item' in data ? data : { item: data }
}
export interface ReviewResolution { answer_id: string; fingerprint: string; status: 'pending' | 'confirmed' | 'corrected';
  whisper_id: string | null; card_id: string | null }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES users(id), source_id TEXT NOT NULL,
  card_ids_json TEXT, whisper_ids_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  processing_route TEXT
);
CREATE TABLE IF NOT EXISTS review_resolutions (
  answer_id TEXT PRIMARY KEY REFERENCES runs(answer_id), fingerprint TEXT NOT NULL,
  status TEXT NOT NULL, resolved_by TEXT NOT NULL REFERENCES users(id), card_id TEXT, whisper_id TEXT,
  corrected_conclusion TEXT, rationale TEXT, conditions_note TEXT, resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_review_whisper ON review_resolutions(whisper_id);
CREATE TABLE IF NOT EXISTS whisper_states (
  whisper_id TEXT PRIMARY KEY, state TEXT NOT NULL, response_json TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id), updated_at TEXT NOT NULL
);
`
const now = () => new Date().toISOString()
const reviewSelect = `SELECT r.answer_id, r.conversation_id, r.text AS twin_reply, r.answer_json, r.created_at,
 t.content AS question, u.display_name, f.reason AS feedback_reason, rr.status AS reviewed, rr.resolved_at
 FROM runs r JOIN turns t ON t.id=r.user_turn_id JOIN conversations c ON c.id=r.conversation_id
 JOIN users u ON u.id=c.user_id LEFT JOIN feedback f ON f.answer_id=r.answer_id AND f.user_id=c.user_id
 LEFT JOIN review_resolutions rr ON rr.answer_id=r.answer_id WHERE r.status='completed' AND r.answer_json IS NOT NULL`

type ReviewRow = {answer_id: string; conversation_id: string; twin_reply: string; answer_json: string; created_at: string;
  question: string; display_name: string; feedback_reason: string | null; reviewed: ReviewQueueItem['status'] | null;
  resolved_at: string | null }
function mapReview(row: ReviewRow): ReviewQueueItem | undefined {
  const answer = JSON.parse(row.answer_json) as RunAnswer
  const triggers: ReviewTriggerKind[] = []
  if (answer.riskFlags.length) triggers.push('high_risk')
  if (answer.confidence === 'low' && answer.pendingLeaderConfirm) triggers.push('low_confidence')
  if (row.feedback_reason) triggers.push('employee_feedback')
  if (!triggers.length) return undefined
  return { id: row.answer_id, answerId: row.answer_id, conversationId: row.conversation_id,
    askerName: row.display_name, question: row.question, twinReply: row.twin_reply, triggers,
    citations: answer.citations.filter(c => c.visibility === 'public'), status: row.reviewed ?? 'pending',
    createdAt: row.created_at, ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    ...(row.feedback_reason ? { feedbackReason: row.feedback_reason } : {}) }
}
const materialColumns = `id, name, kind, status, uploaded_by AS uploadedBy, source_id AS sourceId,
 created_at AS createdAt, updated_at AS updatedAt, error, processing_route AS processingRoute`

export class OpsStore {
  constructor(private db: DatabaseSync) {
    db.exec(SCHEMA)
    if (!db.prepare('PRAGMA table_info(materials)').all().some(row => row.name === 'processing_route')) {
      db.exec('ALTER TABLE materials ADD COLUMN processing_route TEXT')
    }
    db.prepare("UPDATE materials SET status='failed', error='处理已中断，请重试。' WHERE status='processing'").run()
  }
  users(): AuthUser[] {
    return this.db.prepare('SELECT id, username, display_name AS displayName, role, status, created_at AS createdAt FROM users ORDER BY username')
      .all() as unknown as AuthUser[]
  }
  userReferences(userId: string): { materials: number; reviews: number; whispers: number } {
    const materials = this.db.prepare('SELECT COUNT(*) AS n FROM materials WHERE uploaded_by = ?').get(userId) as { n: number } | undefined
    const reviews = this.db.prepare('SELECT COUNT(*) AS n FROM review_resolutions WHERE resolved_by = ?').get(userId) as { n: number } | undefined
    const whispers = this.db.prepare('SELECT COUNT(*) AS n FROM whisper_states WHERE updated_by = ?').get(userId) as { n: number } | undefined
    return { materials: materials?.n ?? 0, reviews: reviews?.n ?? 0, whispers: whispers?.n ?? 0 }
  }
  material(id: string): StoredMaterial | undefined {
    return this.db.prepare(`SELECT ${materialColumns} FROM materials WHERE id=?`).get(id) as unknown as StoredMaterial
  }
  materials(): StoredMaterial[] {
    return this.db.prepare(`SELECT ${materialColumns} FROM materials ORDER BY created_at DESC LIMIT 250`)
      .all() as unknown as StoredMaterial[]
  }
  addMaterial(input: { id: string; name: string; kind: string; actor: string; sourceId: string; processingRoute?: MaterialRoute }) {
    const stamp = now()
    this.db.prepare(`INSERT INTO materials (id,name,kind,status,uploaded_by,source_id,created_at,updated_at,processing_route)
      VALUES (?,?,?,'queued',?,?,?,?,?)`).run(input.id,input.name,input.kind,input.actor,input.sourceId,stamp,stamp,input.processingRoute ?? null)
  }
  claimMaterial(id: string) {
    return this.db.prepare(`UPDATE materials SET status='processing', error=NULL, updated_at=? WHERE id=?
      AND status IN ('queued','failed')`).run(now(), id).changes === 1
  }
  finishMaterial(id: string, result: { card_ids: string[]; whisper_ids: string[] } | null, error?: string) {
    this.db.prepare('UPDATE materials SET status=?,card_ids_json=?,whisper_ids_json=?,error=?,updated_at=? WHERE id=?')
      .run(result ? 'ready' : 'failed', result ? JSON.stringify(result.card_ids) : null,
        result ? JSON.stringify(result.whisper_ids) : null, error ?? null, now(), id)
  }
  removeMaterial(id: string) {
    return this.db.prepare("DELETE FROM materials WHERE id=? AND status<>'processing'").run(id).changes === 1
  }
  review(id: string) {
    const row = this.db.prepare(`${reviewSelect} AND r.answer_id=?`).get(id) as unknown as ReviewRow | undefined
    return row ? mapReview(row) : undefined
  }
  queue() {
    return (this.db.prepare(`${reviewSelect} AND (f.reason IS NOT NULL OR json_array_length(r.answer_json,'$.riskFlags')>0
      OR (json_extract(r.answer_json,'$.confidence')='low' AND json_extract(r.answer_json,'$.pendingLeaderConfirm')=1))
      ORDER BY (rr.resolved_at IS NULL) DESC, r.created_at DESC LIMIT 250`).all() as unknown as ReviewRow[])
      .map(mapReview).filter((item): item is ReviewQueueItem => item !== undefined)
  }
  resolution(id: string): ReviewResolution | undefined {
    return this.db.prepare('SELECT answer_id,fingerprint,status,whisper_id,card_id FROM review_resolutions WHERE answer_id=?')
      .get(id) as unknown as ReviewResolution | undefined
  }
  startReview(id: string, fingerprint: string, actor: string, correction?: { conclusion: string; rationale: string; conditionsNote: string }) {
    this.db.prepare(`INSERT INTO review_resolutions(answer_id,fingerprint,status,resolved_by,
      corrected_conclusion,rationale,conditions_note,resolved_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(answer_id) DO NOTHING`).run(id, fingerprint, correction ? 'pending' : 'confirmed', actor,
      correction ? '[由 Python 脱敏归档]' : null, null, null, correction ? null : now())
    return this.resolution(id)!
  }
  clearReviewAttempt(id: string, fingerprint: string) {
    this.db.prepare(`DELETE FROM review_resolutions WHERE answer_id=? AND fingerprint=?
      AND status='pending' AND card_id IS NULL AND whisper_id IS NULL`).run(id, fingerprint)
  }
  linkReview(id: string, cardId: string, whisperId?: string) {
    this.db.prepare('UPDATE review_resolutions SET card_id=?,whisper_id=?,status=?,resolved_at=? WHERE answer_id=?')
      .run(cardId, whisperId ?? null, whisperId ? 'pending' : 'corrected', whisperId ? null : now(), id)
  }
  settleReviews(whisperId: string, output?: { cardId: string; nextWhisper?: string }) {
    if (output) {
      this.db.prepare('UPDATE review_resolutions SET status=?,card_id=?,whisper_id=?,resolved_at=? WHERE whisper_id=?')
        .run(output.nextWhisper ? 'pending' : 'corrected', output.cardId, output.nextWhisper ?? null,
          output.nextWhisper ? null : now(), whisperId)
    } else {
      this.db.prepare("DELETE FROM review_resolutions WHERE whisper_id=? AND status='pending'").run(whisperId)
    }
  }
  whisperState(id: string) { return this.whisperOperation(id)?.item }
  whisperOperation(id: string) {
    const row = this.db.prepare('SELECT response_json FROM whisper_states WHERE whisper_id=?').get(id)
    return row ? parseWhisper(String(row.response_json)) : undefined
  }
  unfinishedWhispers(): WhisperItem[] {
    return this.db.prepare("SELECT response_json FROM whisper_states WHERE state <> 'answered'").all()
      .map(row => parseWhisper(String(row.response_json))).filter(record => record.intent).map(record => record.item)
  }
  clearWhisperIntent(id: string, fingerprint: string) {
    this.db.prepare(`UPDATE whisper_states SET response_json=json_remove(response_json,'$.intent'),updated_at=?
      WHERE whisper_id=? AND state<>'answered' AND json_extract(response_json,'$.intent.fingerprint')=?`)
      .run(now(), id, fingerprint)
  }
  setWhisperState(item: WhisperItem, actor: string, intent?: WhisperIntent) {
    this.db.prepare(`INSERT INTO whisper_states(whisper_id,state,response_json,updated_by,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(whisper_id) DO UPDATE SET state=excluded.state,response_json=excluded.response_json,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(item.id,item.status,JSON.stringify({ item, intent }),actor,now())
  }
}
