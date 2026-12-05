import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createArtifactLoader } from './artifact-loader.js'
import { createStdioClient } from './stdio-client.js'
import { createVectorRefresh } from './vector-refresh.js'
import { queueBrainWrite } from './write-queue.js'
import { isBrainQuery, isRecord, isStringArray, isWhisper, validDecision } from './types.js'
import type { BrainBridge, BrainPublish, BrainReceipt, BrainReply } from './types.js'

export * from './types.js'

export const MAX_MATERIAL_BYTES = 1024 * 1024
const BUILD_WRITE_TIMEOUT_MS = 120_000
const workspace = fileURLToPath(new URL('../../../../', import.meta.url))
const defaultPythonDir = fileURLToPath(new URL('../../python/', import.meta.url))
const invalid = { ok: false, reason: 'invalid_reply' } as const
const disabled = { ok: false, reason: 'disabled' } as const

function publish(value: unknown): BrainPublish | null {
  if (!isRecord(value) || !isStringArray(value.card_ids) || !isStringArray(value.whisper_ids)
    || typeof value.duplicate !== 'boolean') return null
  return { card_ids: value.card_ids, whisper_ids: value.whisper_ids, duplicate: value.duplicate,
    skipped: typeof value.skipped === 'number' ? value.skipped : 0 }
}

export function createBrainBridge(options: {
  enabled?: boolean; brainDir?: string; pythonDir?: string; pythonBin?: string
  maxConcurrent?: number; outputLimit?: number; queryTimeoutMs?: number; writeTimeoutMs?: number
  refreshEmbeddings?: boolean
} = {}): BrainBridge {
  const enabled = options.enabled ?? process.env.WORKBENCH_BRAIN_MODE !== 'disabled'
  const brainDir = resolve(options.brainDir ?? process.env.WORKBENCH_BRAIN_DIR ?? join(workspace, '.data', 'brain'))
  const load = createArtifactLoader(brainDir)
  const settings = {
    pythonBin: options.pythonBin ?? process.env.WORKBENCH_PYTHON_BIN ?? 'python',
    pythonDir: options.pythonDir ?? defaultPythonDir, maxConcurrent: options.maxConcurrent ?? 3,
    outputLimit: options.outputLimit ?? 2 * 1024 * 1024, queryTimeoutMs: options.queryTimeoutMs ?? 10_000,
    writeTimeoutMs: options.writeTimeoutMs ?? 45_000,
  }
  const send = createStdioClient(settings)
  const sendWrite = createStdioClient({ ...settings, maxConcurrent: 1 })
  const sendBuild = createStdioClient({ ...settings, maxConcurrent: 1, writeTimeoutMs: BUILD_WRITE_TIMEOUT_MS })
  const background = createStdioClient({ ...settings, maxConcurrent: 1, writeTimeoutMs: 90_000 })
  const refresh = enabled && (options.refreshEmbeddings ?? (!process.env.NODE_TEST_CONTEXT
    && process.env.WORKBENCH_BRAIN_EMBED_REFRESH !== 'disabled'))
    ? createVectorRefresh(signal => queueBrainWrite(brainDir, async () => signal.aborted
      ? { ok: false, reason: 'aborted' } : background({ action: 'refresh_embeddings', brain_dir: brainDir }, signal))) : undefined
  const call = (body: Record<string, unknown>, signal?: AbortSignal): Promise<BrainReply<unknown>> =>
    enabled ? send({ ...body, brain_dir: brainDir }, signal) : Promise.resolve(disabled)
  const write = (body: Record<string, unknown>): Promise<BrainReply<unknown>> => enabled
    ? queueBrainWrite(brainDir, () => (body.action === 'build' ? sendBuild : sendWrite)({ ...body, brain_dir: brainDir }))
    : Promise.resolve(disabled)
  return {
    enabled,
    brainDir,
    close: () => refresh?.close(),
    async query({ query, viewerRole, conditions, signal }) {
      const res = await call({ action: 'query', query, viewer_role: viewerRole, conditions }, signal)
      if (!res.ok) return res
      if (!isBrainQuery(res.value)) return invalid
      const v = res.value
      return { ok: true, value: { ...v,
        matched_cards: v.matched_cards.filter(card => card.tags.visibility === 'public'),
        matched_skills: v.matched_skills.filter(card => card.tags.visibility === 'public'),
        private_cards: viewerRole === 'leader' ? v.private_cards : [],
        provisional_references: v.provisional_references.filter(ref => ref.visibility === 'public' || viewerRole === 'leader'),
        ...(isStringArray(v.matched_archetypes) ? { matched_archetypes: v.matched_archetypes } : {}),
        used_semantic_index: Boolean(v.used_semantic_index),
      } }
    },
    artifacts: (role, skillIds) => enabled ? load(role, skillIds) : Promise.resolve(disabled),
    async receipt({ requestId, whisperId }) {
      const res = await call({ action: 'receipt', request_id: requestId, whisper_id: whisperId })
      if (!res.ok) return res
      const data = res.value
      if (!isRecord(data) || data.ok !== true) return invalid
      const d = data.decision
      let decision: BrainReceipt['decision'] = null
      if (d !== null) {
        if (!isRecord(d) || !validDecision(d.decision) || typeof d.card_id !== 'string'
          || typeof d.leader_id !== 'string' || typeof d.note !== 'string') return invalid
        decision = { card_id: d.card_id, decision: d.decision, leader_id: d.leader_id, note: d.note }
      }
      const ingest = publish(data.ingest)
      if (data.ingest !== null && !ingest) return invalid
      return { ok: true, value: { ingest, decision } }
    },
    async ingest({ kind, text, sourceId, leaderId, requestId }) {
      if (!enabled) return disabled
      if (!text.trim() || Buffer.byteLength(text, 'utf8') > MAX_MATERIAL_BYTES) return { ok: false, reason: 'rejected' }
      const res = await write({ action: 'ingest', text, kind, source_id: sourceId,
        leader_id: leaderId, request_id: requestId })
      if (!res.ok) return res
      const result = publish(res.value)
      if (result && result.card_ids.length > result.whisper_ids.length) refresh?.schedule()
      return result ? { ok: true, value: result } : invalid
    },
    async listWhispers() {
      const res = await call({ action: 'list_whispers' })
      if (!res.ok) return res
      const body = res.value
      if (!isRecord(body) || body.ok !== true || !Array.isArray(body.whispers) || !body.whispers.every(isWhisper)) {
        return invalid
      }
      return { ok: true, value: body.whispers }
    },
    async resolveWhisper({ whisperId, decision, leaderId, note }) {
      const res = await write({ action: 'resolve_whisper', whisper_id: whisperId, decision, leader_id: leaderId, note })
      if (!res.ok) return res
      const body = res.value
      if (!isRecord(body) || body.ok !== true || !isRecord(body.decision) || typeof body.decision.card_id !== 'string') {
        return invalid
      }
      refresh?.schedule()
      return { ok: true, value: { cardId: body.decision.card_id } }
    },
    async compile(input = {}) {
      const res = await write({ action: 'compile', mode: input.mode ?? 'rule' })
      if (!res.ok) return res
      if (!isRecord(res.value) || res.value.ok !== true) return invalid
      refresh?.schedule()
      return { ok: true, value: true }
    },
    async build(input = {}) {
      const res = await write({
        action: 'build',
        out_dir: brainDir,
        ...(input.dbPath ? { db_path: input.dbPath } : {}),
        mode: input.mode ?? 'rule',
        fallback_to_pilot: input.fallbackToPilot ?? true,
      })
      if (!res.ok) return res
      if (!isRecord(res.value) || typeof res.value.source_mode !== 'string') return invalid
      refresh?.schedule()
      return { ok: true, value: { sourceMode: res.value.source_mode } }
    },
  }
}
