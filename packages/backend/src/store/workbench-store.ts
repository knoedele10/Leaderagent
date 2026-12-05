import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AccountStatus,
  AnswerSource,
  ApiError,
  AuthUser,
  ConversationDetail,
  ConversationMode,
  ConversationSummary,
  ConversationTurn,
  InterviewDirection,
  InterviewStatus,
  RunAnswer,
  RunFeedback,
  RunSnapshot,
  RunStatus,
  RunTraceStep,
  SubmitFeedbackResponse,
  TracePhase,
  TurnRole,
  UserRole,
} from '@leader/shared'
import type { KnowledgeConditions } from '../knowledge-adapter/port.js'
import { openWorkbenchDatabase } from './database.js'
import { InterviewStore } from './interview-store.js'

interface UserRow {
  id: string
  username: string
  password_hash: string
  display_name: string
  role: UserRole
  status: AccountStatus
  created_at: string
}

interface SessionUserRow extends UserRow {
  expires_at: string
}

interface ConversationRow {
  id: string
  user_id: string
  mode: ConversationMode
  title: string
  known_conditions_json: string
  clarify_rounds: number
  created_at: string
  updated_at: string
}

interface TurnRow {
  id: string
  conversation_id: string
  turn_order: number
  request_id: string | null
  role: TurnRole
  content: string
  model_id: string | null
  created_at: string
}

interface RunRow {
  id: string
  conversation_id: string
  user_turn_id: string
  assistant_turn_id: string
  retry_of: string | null
  status: RunStatus
  sequence: number
  text: string
  model_id: string | null
  trace_json: string
  answer_id: string | null
  answer_json: string | null
  error_json: string | null
  created_at: string
  updated_at: string
}

export interface StoredUserRecord {
  user: AuthUser
  passwordHash: string
}

export interface ConversationAgentState {
  id: string
  userId: string
  mode: ConversationMode
  title: string
  knownConditions: KnowledgeConditions
  clarifyRounds: number
  interviewDirection?: InterviewDirection
  interviewTopic?: string
  turns: Array<{ id: string; role: TurnRole; content: string; createdAt: string }>
}

export type CreateOrGetConversationResult =
  | { kind: 'created'; detail: ConversationDetail }
  | { kind: 'existing'; detail: ConversationDetail }
  | { kind: 'conflict'; code: 'FORBIDDEN_OWNER' | 'MODE_MISMATCH' }

export type BeginMessageRunResult =
  | { kind: 'created'; turnId: string; runId: string; userTurnId: string }
  | { kind: 'idempotent'; turnId: string; runId: string }
  | { kind: 'request_conflict' }
  | { kind: 'run_active' }
  | { kind: 'archived' }
  | { kind: 'not_found' }

export type BeginRetryRunResult =
  | {
      kind: 'created'
      conversationId: string
      turnId: string
      runId: string
      prompt: string
      modelId?: string
    }
  | { kind: 'not_found' }
  | { kind: 'run_active' }
  | { kind: 'invalid_state' }

function mapUserRow(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
  }
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapRunRow(row: RunRow): RunSnapshot {
  const snapshot: RunSnapshot = {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.assistant_turn_id,
    status: row.status,
    sequence: row.sequence,
    text: row.text,
    trace: safeParseJson<RunTraceStep[]>(row.trace_json, []),
  }
  if (row.model_id) snapshot.modelId = row.model_id
  if (row.answer_json) snapshot.answer = safeParseJson<RunAnswer | undefined>(row.answer_json, undefined)
  if (row.error_json) snapshot.error = safeParseJson<ApiError | undefined>(row.error_json, undefined)
  return snapshot
}

function buildConversationTitle(content: string): string {
  const clean = content.replace(/\s+/g, ' ').trim()
  if (!clean) return '新对话'
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean
}

export class WorkbenchStore {
  readonly db: DatabaseSync

  constructor(dbPath?: string) {
    this.db = openWorkbenchDatabase(dbPath)
  }

  close(): void {
    this.db.close()
  }

  private runInImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback error when already rolled back
      }
      throw error
    }
  }

  // ==================== Users & Sessions ====================

  createUser(input: {
    id?: string
    username: string
    passwordHash: string
    displayName: string
    role: UserRole
    status?: AccountStatus
    createdAt?: string
  }): { created: true; user: AuthUser } | { created: false } {
    const id = input.id ?? `user_${randomUUID()}`
    const createdAt = input.createdAt ?? new Date().toISOString()
    const status = input.status ?? 'active'

    const stmt = this.db.prepare(`
      INSERT INTO users (id, username, password_hash, display_name, role, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(username) DO NOTHING
    `)
    const info = stmt.run(id, input.username, input.passwordHash, input.displayName, input.role, status, createdAt)
    if (info.changes === 0) {
      return { created: false }
    }
    const found = this.findUserById(id)
    if (!found) {
      throw new Error(`Failed to reload inserted user ${id}`)
    }
    return { created: true, user: found.user }
  }

  findUserByUsername(username: string): StoredUserRecord | null {
    const row = this.db
      .prepare('SELECT id, username, password_hash, display_name, role, status, created_at FROM users WHERE username = ?')
      .get(username) as UserRow | undefined
    if (!row) return null
    return {
      user: mapUserRow(row),
      passwordHash: row.password_hash,
    }
  }

  findUserById(userId: string): StoredUserRecord | null {
    const row = this.db
      .prepare('SELECT id, username, password_hash, display_name, role, status, created_at FROM users WHERE id = ?')
      .get(userId) as UserRow | undefined
    if (!row) return null
    return {
      user: mapUserRow(row),
      passwordHash: row.password_hash,
    }
  }

  updateUser(
    userId: string,
    patch: { role?: UserRole; status?: AccountStatus; displayName?: string; passwordHash?: string },
  ): AuthUser | null {
    const existing = this.findUserById(userId)
    if (!existing) return null
    const role = patch.role ?? existing.user.role
    const status = patch.status ?? existing.user.status
    const displayName = patch.displayName ?? existing.user.displayName
    const passwordHash = patch.passwordHash ?? existing.passwordHash
    this.db
      .prepare('UPDATE users SET role = ?, status = ?, display_name = ?, password_hash = ? WHERE id = ?')
      .run(role, status, displayName, passwordHash, userId)
    if (status === 'disabled') {
      this.deleteUserSessions(userId)
    }
    return this.findUserById(userId)?.user ?? null
  }

  createSession(input: { tokenHash: string; userId: string; expiresAt: string; createdAt?: string }): void {
    const createdAt = input.createdAt ?? new Date().toISOString()
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(input.tokenHash, input.userId, input.expiresAt, createdAt)
  }

  findActiveSessionUser(tokenHash: string, nowIso = new Date().toISOString()): { user: AuthUser; expiresAt: string } | null {
    const row = this.db
      .prepare(`
        SELECT u.id, u.username, u.password_hash, u.display_name, u.role, u.status, u.created_at, s.expires_at
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
      `)
      .get(tokenHash) as SessionUserRow | undefined

    if (!row) return null
    if (row.expires_at <= nowIso || row.status !== 'active') {
      this.deleteSession(tokenHash)
      return null
    }
    return {
      user: mapUserRow(row),
      expiresAt: row.expires_at,
    }
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
  }

  deleteUserSessions(userId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
  }

  // ==================== Conversations ====================

  listConversations(userId: string): ConversationSummary[] {
    const rows = this.db
      .prepare(`
        SELECT c.id, c.mode, c.title, c.updated_at, i.round_code, i.status AS interview_status
        FROM conversations c
        LEFT JOIN interview_sessions i ON i.conversation_id = c.id
        WHERE c.user_id = ?
        ORDER BY c.updated_at DESC
      `)
      .all(userId) as Array<{
        id: string; mode: ConversationMode; title: string; updated_at: string
        round_code: string | null; interview_status: InterviewStatus | null
      }>

    return rows.map((row) => ({
      id: row.id,
      mode: row.mode,
      title: row.title,
      updatedAt: row.updated_at,
      ...(row.round_code ? { roundCode: row.round_code } : {}),
      ...(row.interview_status ? { interviewStatus: row.interview_status } : {}),
    }))
  }

  createOrGetConversation(input: {
    id: string
    userId: string
    mode: ConversationMode
    title?: string
    nowIso?: string
  }): CreateOrGetConversationResult {
    const existing = this.db
      .prepare('SELECT id, user_id, mode, title, known_conditions_json, clarify_rounds, created_at, updated_at FROM conversations WHERE id = ?')
      .get(input.id) as ConversationRow | undefined

    if (existing) {
      if (existing.user_id !== input.userId) {
        return { kind: 'conflict', code: 'FORBIDDEN_OWNER' }
      }
      if (existing.mode !== input.mode) {
        return { kind: 'conflict', code: 'MODE_MISMATCH' }
      }
      const detail = this.getConversationForUser(input.id, input.userId)
      if (!detail) {
        return { kind: 'conflict', code: 'FORBIDDEN_OWNER' }
      }
      return { kind: 'existing', detail }
    }

    const now = input.nowIso ?? new Date().toISOString()
    const title = input.title?.trim() || '新对话'
    this.db
      .prepare(`
        INSERT INTO conversations (id, user_id, mode, title, known_conditions_json, clarify_rounds, created_at, updated_at)
        VALUES (?, ?, ?, ?, '{}', 0, ?, ?)
      `)
      .run(input.id, input.userId, input.mode, title, now, now)

    const detail = this.getConversationForUser(input.id, input.userId)
    if (!detail) {
      throw new Error(`Failed to load newly created conversation ${input.id}`)
    }
    return { kind: 'created', detail }
  }

  getConversationForUser(conversationId: string, userId: string): ConversationDetail | null {
    const conv = this.db
      .prepare('SELECT id, user_id, mode, title, known_conditions_json, clarify_rounds, created_at, updated_at FROM conversations WHERE id = ? AND user_id = ?')
      .get(conversationId, userId) as ConversationRow | undefined
    if (!conv) return null

    const turnRows = this.db
      .prepare(`
        SELECT id, conversation_id, turn_order, request_id, role, content, model_id, created_at
        FROM turns
        WHERE conversation_id = ?
        ORDER BY turn_order ASC, created_at ASC
      `)
      .all(conversationId) as unknown as TurnRow[]

    const runRows = this.db
      .prepare(`
        SELECT id, conversation_id, user_turn_id, assistant_turn_id, retry_of, status, sequence, text, model_id, trace_json, answer_id, answer_json, error_json, created_at, updated_at
        FROM runs
        WHERE conversation_id = ?
        ORDER BY created_at DESC, rowid DESC
      `)
      .all(conversationId) as unknown as RunRow[]

    const latestRunByAssistantTurn = new Map<string, RunSnapshot>()
    for (const runRow of runRows) {
      if (!latestRunByAssistantTurn.has(runRow.assistant_turn_id)) {
        const snapshot = mapRunRow(runRow)
        this.attachFeedbackForOwner(snapshot, runRow.answer_id, userId)
        latestRunByAssistantTurn.set(runRow.assistant_turn_id, snapshot)
      }
    }

    const turns: ConversationTurn[] = turnRows.map((turn) => {
      const attachedRun = latestRunByAssistantTurn.get(turn.id)
      const mapped: ConversationTurn = {
        id: turn.id,
        role: turn.role,
        content: attachedRun ? attachedRun.text : turn.content,
        createdAt: turn.created_at,
      }
      if (attachedRun) {
        mapped.run = attachedRun
      }
      return mapped
    })

    const interview = conv.mode === 'interview' ? new InterviewStore(this.db).getState(conv.id, userId) : null
    return {
      id: conv.id,
      mode: conv.mode,
      title: conv.title,
      updatedAt: conv.updated_at,
      turns,
      ...(interview ? { interview } : {}),
    }
  }

  getConversationStateForUser(conversationId: string, userId: string): ConversationAgentState | null {
    const conv = this.db
      .prepare('SELECT id, user_id, mode, title, known_conditions_json, clarify_rounds, created_at, updated_at FROM conversations WHERE id = ? AND user_id = ?')
      .get(conversationId, userId) as ConversationRow | undefined
    if (!conv) return null

    const turnRows = this.db
      .prepare(`
        SELECT id, role, content, created_at
        FROM turns
        WHERE conversation_id = ?
        ORDER BY turn_order ASC, created_at ASC
      `)
      .all(conversationId) as Array<{ id: string; role: TurnRole; content: string; created_at: string }>

    const interview = conv.mode === 'interview' ? new InterviewStore(this.db).getState(conv.id, userId) : null
    return {
      id: conv.id,
      userId: conv.user_id,
      mode: conv.mode,
      title: conv.title,
      knownConditions: safeParseJson<KnowledgeConditions>(conv.known_conditions_json, {}),
      clarifyRounds: conv.clarify_rounds,
      ...(interview?.direction ? { interviewDirection: interview.direction } : {}),
      ...(interview?.topic ? { interviewTopic: interview.topic } : {}),
      turns: turnRows.map((row) => ({
        id: row.id,
        role: row.role,
        content: row.content,
        createdAt: row.created_at,
      })),
    }
  }

  deleteConversationForUser(
    conversationId: string,
    userId: string,
  ): { kind: 'deleted' } | { kind: 'not_found' } | { kind: 'run_active' } {
    return this.runInImmediateTx(() => {
      const conv = this.db
        .prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?')
        .get(conversationId, userId) as { id: string } | undefined
      if (!conv) return { kind: 'not_found' }

      const active = this.db
        .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running' LIMIT 1")
        .get(conversationId) as { id: string } | undefined
      if (active) return { kind: 'run_active' }

      const hasReviewTable = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_resolutions'")
        .get()
      if (hasReviewTable) {
        this.db
          .prepare('DELETE FROM review_resolutions WHERE answer_id IN (SELECT answer_id FROM runs WHERE conversation_id = ? AND answer_id IS NOT NULL)')
          .run(conversationId)
      }

      const info = this.db
        .prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?')
        .run(conversationId, userId)
      return info.changes > 0 ? { kind: 'deleted' } : { kind: 'not_found' }
    })
  }

  deleteUserAccount(userId: string): { kind: 'deleted'; removedResolutions: number } | { kind: 'not_found' } | { kind: 'run_active' } {
    return this.runInImmediateTx(() => {
      if (!this.findUserById(userId)) return { kind: 'not_found' }
      const active = this.db
        .prepare("SELECT r.id FROM runs r JOIN conversations c ON r.conversation_id = c.id WHERE c.user_id = ? AND r.status = 'running' LIMIT 1")
        .get(userId) as { id: string } | undefined
      if (active) return { kind: 'run_active' }

      let removedResolutions = 0
      const hasReviewTable = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_resolutions'")
        .get()
      if (hasReviewTable) {
        const resInfo = this.db
          .prepare('DELETE FROM review_resolutions WHERE answer_id IN (SELECT r.answer_id FROM runs r JOIN conversations c ON r.conversation_id = c.id WHERE c.user_id = ? AND r.answer_id IS NOT NULL)')
          .run(userId)
        removedResolutions = Number(resInfo.changes)
      }

      const info = this.db.prepare('DELETE FROM users WHERE id = ?').run(userId)
      return info.changes > 0 ? { kind: 'deleted', removedResolutions } : { kind: 'not_found' }
    })
  }

  updateConversationMemory(
    conversationId: string,
    patch: { knownConditions: KnowledgeConditions; clarifyRounds: number },
  ): void {
    this.db
      .prepare('UPDATE conversations SET known_conditions_json = ?, clarify_rounds = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patch.knownConditions), patch.clarifyRounds, new Date().toISOString(), conversationId)
  }

  // ==================== Messages & Runs ====================

  beginMessageRun(input: {
    conversationId: string
    userId: string
    requestId: string
    content: string
    modelId?: string
    nowIso?: string
  }): BeginMessageRunResult {
    return this.runInImmediateTx(() => {
      const conv = this.db
        .prepare('SELECT id, user_id, mode, title FROM conversations WHERE id = ? AND user_id = ?')
        .get(input.conversationId, input.userId) as { id: string; user_id: string; mode: ConversationMode; title: string } | undefined

      if (!conv) {
        return { kind: 'not_found' }
      }
      if (conv.mode === 'interview') {
        const session = this.db
          .prepare('SELECT status FROM interview_sessions WHERE conversation_id = ?')
          .get(input.conversationId) as { status: string } | undefined
        if (session?.status === 'archived') {
          return { kind: 'archived' }
        }
      }

      const existingTurn = this.db
        .prepare('SELECT id, content FROM turns WHERE conversation_id = ? AND request_id = ?')
        .get(input.conversationId, input.requestId) as { id: string; content: string } | undefined

      if (existingTurn) {
        if (existingTurn.content !== input.content) {
          return { kind: 'request_conflict' }
        }
        const existingRun = this.db
          .prepare('SELECT id, assistant_turn_id FROM runs WHERE user_turn_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(existingTurn.id) as { id: string; assistant_turn_id: string } | undefined
        if (!existingRun) {
          return { kind: 'request_conflict' }
        }
        return { kind: 'idempotent', turnId: existingRun.assistant_turn_id, runId: existingRun.id }
      }

      const activeRun = this.db
        .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running' LIMIT 1")
        .get(input.conversationId) as { id: string } | undefined
      if (activeRun) {
        return { kind: 'run_active' }
      }

      const maxOrderRow = this.db
        .prepare('SELECT COALESCE(MAX(turn_order), 0) AS max_order FROM turns WHERE conversation_id = ?')
        .get(input.conversationId) as { max_order: number }
      const nextOrder = (maxOrderRow?.max_order ?? 0) + 1

      const now = input.nowIso ?? new Date().toISOString()
      const userTurnId = `turn_${randomUUID()}`
      const assistantTurnId = `turn_${randomUUID()}`
      const runId = `run_${randomUUID()}`
      const modelId = input.modelId ?? null

      const userRole: TurnRole = conv.mode === 'interview' ? 'leader' : 'asker'
      const assistantRole: TurnRole = conv.mode === 'interview' ? 'interviewer' : 'twin'
      this.db
        .prepare(`
          INSERT INTO turns (id, conversation_id, turn_order, request_id, role, content, model_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(userTurnId, input.conversationId, nextOrder, input.requestId, userRole, input.content, modelId, now)

      this.db
        .prepare(`
          INSERT INTO turns (id, conversation_id, turn_order, request_id, role, content, model_id, created_at)
          VALUES (?, ?, ?, NULL, ?, '', ?, ?)
        `)
        .run(assistantTurnId, input.conversationId, nextOrder + 1, assistantRole, modelId, now)

      this.db
        .prepare(`
          INSERT INTO runs (id, conversation_id, user_turn_id, assistant_turn_id, retry_of, status, sequence, text, model_id, trace_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, NULL, 'running', 0, '', ?, '[]', ?, ?)
        `)
        .run(runId, input.conversationId, userTurnId, assistantTurnId, modelId, now, now)

      const updatedTitle = conv.title === '新对话' ? buildConversationTitle(input.content) : conv.title
      this.db
        .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
        .run(updatedTitle, now, input.conversationId)

      return { kind: 'created', turnId: assistantTurnId, runId, userTurnId }
    })
  }

  beginRetryRun(input: { runId: string; userId: string; nowIso?: string }): BeginRetryRunResult {
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare(`
          SELECT r.id, r.conversation_id, r.user_turn_id, r.assistant_turn_id, r.status, r.model_id, t.content AS prompt
          FROM runs r
          JOIN conversations c ON c.id = r.conversation_id
          JOIN turns t ON t.id = r.user_turn_id
          WHERE r.id = ? AND c.user_id = ?
        `)
        .get(input.runId, input.userId) as
        | {
            id: string
            conversation_id: string
            user_turn_id: string
            assistant_turn_id: string
            status: RunStatus
            model_id: string | null
            prompt: string
          }
        | undefined

      if (!row) {
        return { kind: 'not_found' }
      }
      if (row.status === 'running') {
        return { kind: 'run_active' }
      }
      if (row.status !== 'failed') {
        return { kind: 'invalid_state' }
      }

      const activeRun = this.db
        .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running' LIMIT 1")
        .get(row.conversation_id) as { id: string } | undefined
      if (activeRun) {
        return { kind: 'run_active' }
      }

      const now = input.nowIso ?? new Date().toISOString()
      const newRunId = `run_${randomUUID()}`

      this.db.prepare("UPDATE turns SET content = '' WHERE id = ?").run(row.assistant_turn_id)
      this.db
        .prepare(`
          INSERT INTO runs (id, conversation_id, user_turn_id, assistant_turn_id, retry_of, status, sequence, text, model_id, trace_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'running', 0, '', ?, '[]', ?, ?)
        `)
        .run(newRunId, row.conversation_id, row.user_turn_id, row.assistant_turn_id, row.id, row.model_id, now, now)

      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, row.conversation_id)

      const result: BeginRetryRunResult = {
        kind: 'created',
        conversationId: row.conversation_id,
        turnId: row.assistant_turn_id,
        runId: newRunId,
        prompt: row.prompt,
      }
      if (row.model_id) {
        result.modelId = row.model_id
      }
      return result
    })
  }

  getRunForUser(runId: string, userId: string): RunSnapshot | null {
    const row = this.db
      .prepare(`
        SELECT r.id, r.conversation_id, r.user_turn_id, r.assistant_turn_id, r.retry_of, r.status, r.sequence, r.text, r.model_id, r.trace_json, r.answer_id, r.answer_json, r.error_json, r.created_at, r.updated_at
        FROM runs r
        JOIN conversations c ON c.id = r.conversation_id
        WHERE r.id = ? AND c.user_id = ?
      `)
      .get(runId, userId) as RunRow | undefined
    if (!row) return null
    const snapshot = mapRunRow(row)
    this.attachFeedbackForOwner(snapshot, row.answer_id, userId)
    return snapshot
  }

  getRunById(runId: string): RunSnapshot | null {
    const row = this.db
      .prepare(`
        SELECT id, conversation_id, user_turn_id, assistant_turn_id, retry_of, status, sequence, text, model_id, trace_json, answer_id, answer_json, error_json, created_at, updated_at
        FROM runs
        WHERE id = ?
      `)
      .get(runId) as RunRow | undefined
    return row ? mapRunRow(row) : null
  }

  appendRunTrace(
    runId: string,
    phase: TracePhase,
    at = new Date().toISOString(),
    knowledge?: RunTraceStep['knowledge'],
  ): RunTraceStep {
    return this.runInImmediateTx(() => {
      const row = this.db.prepare('SELECT trace_json FROM runs WHERE id = ?').get(runId) as { trace_json: string } | undefined
      if (!row) {
        throw new Error(`Run not found: ${runId}`)
      }
      const trace = safeParseJson<RunTraceStep[]>(row.trace_json, [])
      const step: RunTraceStep = {
        stepIndex: trace.length,
        phase,
        at,
        ...(knowledge ? { knowledge } : {}),
      }
      trace.push(step)
      this.db
        .prepare('UPDATE runs SET trace_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(trace), at, runId)
      return step
    })
  }

  appendRunDelta(runId: string, chunk: string): { sequence: number; fullText: string } {
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare('SELECT sequence, text, assistant_turn_id FROM runs WHERE id = ?')
        .get(runId) as { sequence: number; text: string; assistant_turn_id: string } | undefined
      if (!row) {
        throw new Error(`Run not found: ${runId}`)
      }
      const nextSequence = row.sequence + 1
      const fullText = `${row.text}${chunk}`
      const now = new Date().toISOString()
      this.db
        .prepare('UPDATE runs SET sequence = ?, text = ?, updated_at = ? WHERE id = ?')
        .run(nextSequence, fullText, now, runId)
      this.db.prepare('UPDATE turns SET content = ? WHERE id = ?').run(fullText, row.assistant_turn_id)
      return { sequence: nextSequence, fullText }
    })
  }

  completeRun(runId: string, answer: RunAnswer, finalText?: string): RunSnapshot {
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare('SELECT id, conversation_id, assistant_turn_id, text FROM runs WHERE id = ?')
        .get(runId) as { id: string; conversation_id: string; assistant_turn_id: string; text: string } | undefined
      if (!row) {
        throw new Error(`Run not found: ${runId}`)
      }
      const resolvedText = finalText !== undefined ? finalText : row.text
      const now = new Date().toISOString()

      this.db
        .prepare(`
          UPDATE runs
          SET status = 'completed', text = ?, answer_id = ?, answer_json = ?, error_json = NULL, updated_at = ?
          WHERE id = ?
        `)
        .run(resolvedText, answer.id, JSON.stringify(answer), now, runId)

      this.db.prepare('UPDATE turns SET content = ? WHERE id = ?').run(resolvedText, row.assistant_turn_id)
      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, row.conversation_id)

      const updated = this.getRunById(runId)
      if (!updated) {
        throw new Error(`Run missing after completion: ${runId}`)
      }
      return updated
    })
  }

  failRun(runId: string, error: ApiError): RunSnapshot {
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare('SELECT id, conversation_id FROM runs WHERE id = ?')
        .get(runId) as { id: string; conversation_id: string } | undefined
      if (!row) {
        throw new Error(`Run not found: ${runId}`)
      }
      const now = new Date().toISOString()
      this.db
        .prepare(`
          UPDATE runs
          SET status = 'failed', error_json = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(JSON.stringify(error), now, runId)
      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, row.conversation_id)

      const updated = this.getRunById(runId)
      if (!updated) {
        throw new Error(`Run missing after failure: ${runId}`)
      }
      return updated
    })
  }

  recoverInterruptedRuns(nowIso = new Date().toISOString()): number {
    const errorJson = JSON.stringify({
      code: 'INTERNAL_ERROR',
      message: '服务重启导致生成中断，请点击重试。',
    } satisfies ApiError)
    const info = this.db
      .prepare("UPDATE runs SET status = 'failed', error_json = ?, updated_at = ? WHERE status = 'running'")
      .run(errorJson, nowIso)
    return Number(info.changes)
  }

  /**
   * 仅用于测试/运维排障：强制构造异常滞留的 running 状态或修改状态以测试恢复逻辑。
   */
  markRunStatusForTest(runId: string, status: RunStatus, error?: ApiError): void {
    const errorJson = error ? JSON.stringify(error) : null
    this.db
      .prepare('UPDATE runs SET status = ?, error_json = ?, updated_at = ? WHERE id = ?')
      .run(status, errorJson, new Date().toISOString(), runId)
  }

  getAnswerStyle(userId: string): 'brief' | 'steps' {
    const row = this.db.prepare('SELECT answer_style FROM answer_preferences WHERE user_id = ?').get(userId)
    return row?.answer_style === 'brief' ? 'brief' : 'steps'
  }

  setAnswerStyle(userId: string, style: 'brief' | 'steps'): void {
    this.db.prepare(`
      INSERT INTO answer_preferences (user_id, answer_style) VALUES (?, ?)
      ON CONFLICT (user_id) DO UPDATE SET answer_style = excluded.answer_style
    `).run(userId, style)
  }

  // ==================== Feedback ====================

  /**
   * 按回答与归属人读取已保存反馈；回答须属于该用户会话，反馈也须为该用户所提交。
   */
  getFeedbackForAnswer(answerId: string, userId: string): RunFeedback | null {
    const row = this.db
      .prepare(`
        SELECT f.id, f.reason
        FROM feedback f
        JOIN runs r ON r.answer_id = f.answer_id
        JOIN conversations c ON c.id = r.conversation_id
        WHERE f.answer_id = ? AND f.user_id = ? AND c.user_id = ?
      `)
      .get(answerId, userId, userId) as { id: string; reason: string } | undefined
    return row ? { feedbackId: row.id, reason: row.reason } : null
  }

  getAnswerForOwner(answerId: string, userId: string): { source: AnswerSource; answer: RunAnswer } | null {
    const row = this.db.prepare(`
      SELECT r.conversation_id, r.answer_json FROM runs r
      JOIN conversations c ON c.id = r.conversation_id
      WHERE r.answer_id = ? AND r.status = 'completed' AND c.user_id = ?
    `).get(answerId, userId) as { conversation_id: string; answer_json: string } | undefined
    const answer = row && safeParseJson<RunAnswer | null>(row.answer_json, null)
    return row && answer ? { source: { answerId, conversationId: row.conversation_id }, answer } : null
  }

  private attachFeedbackForOwner(snapshot: RunSnapshot, answerId: string | null, userId: string): void {
    if (!answerId) return
    const feedback = this.getFeedbackForAnswer(answerId, userId)
    if (feedback) snapshot.feedback = feedback
  }

  submitFeedback(input: { answerId: string; userId: string; reason: string; nowIso?: string }): SubmitFeedbackResponse | null {
    const runOwner = this.db
      .prepare(`
        SELECT r.answer_id
        FROM runs r
        JOIN conversations c ON c.id = r.conversation_id
        WHERE r.answer_id = ? AND c.user_id = ?
      `)
      .get(input.answerId, input.userId) as { answer_id: string } | undefined

    if (!runOwner) {
      return null
    }

    const now = input.nowIso ?? new Date().toISOString()
    const newId = `fb_${randomUUID()}`

    this.db
      .prepare(`
        INSERT INTO feedback (id, answer_id, user_id, reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(answer_id, user_id) DO UPDATE SET
          reason = excluded.reason,
          updated_at = excluded.updated_at
      `)
      .run(newId, input.answerId, input.userId, input.reason, now, now)

    const saved = this.db
      .prepare('SELECT id FROM feedback WHERE answer_id = ? AND user_id = ?')
      .get(input.answerId, input.userId) as { id: string } | undefined

    if (!saved) {
      throw new Error(`Failed to persist feedback for answer ${input.answerId}`)
    }
    return { feedbackId: saved.id }
  }
}
