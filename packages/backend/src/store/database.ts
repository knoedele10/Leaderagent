import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))

/** 后端独立业务库路径（与知识库 .data/knowledge.sqlite 物理隔离）。 */
export function resolveWorkbenchDbPath(path = process.env.WORKBENCH_DB_PATH || '.data/workbench.sqlite'): string {
  return path === ':memory:' ? path : resolve(workspaceRoot, path)
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('employee', 'leader', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS answer_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  answer_style TEXT NOT NULL CHECK (answer_style IN ('brief', 'steps'))
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('ask', 'interview')),
  title TEXT NOT NULL,
  known_conditions_json TEXT NOT NULL DEFAULT '{}',
  clarify_rounds INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_order INTEGER NOT NULL,
  request_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('asker', 'twin', 'interviewer', 'leader')),
  content TEXT NOT NULL,
  model_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_turns_conversation_order ON turns(conversation_id, turn_order ASC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  assistant_turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  retry_of TEXT REFERENCES runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  sequence INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '',
  model_id TEXT,
  trace_json TEXT NOT NULL DEFAULT '[]',
  answer_id TEXT UNIQUE,
  answer_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_one_active_per_conv ON runs(conversation_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_runs_assistant_turn ON runs(assistant_turn_id, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  answer_id TEXT NOT NULL REFERENCES runs(answer_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(answer_id, user_id)
);

CREATE TABLE IF NOT EXISTS personal_memory_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  content TEXT NOT NULL,
  answer_id TEXT REFERENCES runs(answer_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, request_id)
);

CREATE TABLE IF NOT EXISTS experience_candidates (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answer_id TEXT NOT NULL REFERENCES runs(answer_id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  citation_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, answer_id)
);

CREATE TABLE IF NOT EXISTS interview_sessions (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  round_code TEXT NOT NULL,
  direction TEXT CHECK (direction IN ('business', 'people', 'foundation', 'playbook', 'preference', 'capability')),
  topic TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'summarizing', 'awaiting_confirm', 'archived')),
  takeaways_json TEXT,
  archived_at TEXT,
  archived_card_ids_json TEXT,
  confirm_request_id TEXT,
  confirm_digest TEXT,
  confirm_result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_interview_sessions_user ON interview_sessions(user_id, created_at ASC);
`

export function openWorkbenchDatabase(path?: string): DatabaseSync {
  const filename = resolveWorkbenchDbPath(path)
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true })
  }
  const db = new DatabaseSync(filename)
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    if (filename !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;')
    }
    db.exec(SCHEMA_SQL)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
