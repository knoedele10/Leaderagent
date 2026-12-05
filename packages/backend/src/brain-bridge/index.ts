import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createArtifactLoader } from './artifact-loader.js'
import { createStdioClient } from './stdio-client.js'
import { createVectorRefresh } from './vector-refresh.js'
import { queueBrainWrite } from './write-queue.js'
import { isBrainQuery, isRecord, isStringArray, isWhisper, validDecision } from './types.js'
import type { BrainBridge, BrainInterviewItemInput, BrainPublish, BrainReceipt, BrainReply } from './types.js'
import type { InterviewConflictItem } from '@leader/shared'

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
        ...(v.style_guidance ? { style_guidance: v.style_guidance } : {}),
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
    async checkInterviewConflicts({ items, signal }) {
      const mapped = items.map(item => ({
        id: item.id, title: item.title ?? '', cue: item.cue, response: item.response,
        target_type: item.targetType ?? '', disposition: item.disposition,
        ...(item.conditions ? { conditions: item.conditions } : {}),
      }))
      const res = await call({ action: 'check_interview_conflicts', items: mapped }, signal)
      if (!res.ok) return res
      const data = res.value
      if (!isRecord(data) || data.ok !== true || !isRecord(data.conflicts)) return invalid
      const parsed: Record<string, InterviewConflictItem[]> = {}
      for (const [id, rawList] of Object.entries(data.conflicts)) {
        if (!Array.isArray(rawList)) return invalid
        parsed[id] = rawList.filter(isRecord).flatMap(entry =>
          typeof entry.card_id === 'string' && typeof entry.card_title === 'string'
          && typeof entry.card_type === 'string' && typeof entry.statement === 'string'
          && typeof entry.is_policy === 'boolean' && typeof entry.reason === 'string'
            ? [{ cardId: entry.card_id, cardTitle: entry.card_title, cardType: entry.card_type,
              statement: entry.statement, isPolicy: entry.is_policy, reason: entry.reason }]
            : [])
      }
      return { ok: true, value: parsed }
    },
    async publishInterview({ requestId, conversationId, roundCode, leaderId, direction, items, mode }) {
      const toSnake = (item: BrainInterviewItemInput) => ({
        id: item.id, title: item.title ?? '', leader_quote: item.leaderQuote, cue: item.cue, response: item.response,
        conditions_note: item.conditionsNote ?? '', exceptions_note: item.exceptionsNote ?? '',
        ...(item.conditions ? { conditions: item.conditions } : {}), disposition: item.disposition,
        ...(item.targetType ? { target_type: item.targetType } : {}),
        ...(item.visibility ? { visibility: item.visibility } : {}),
        ...(item.conflictResolution ? { conflict_resolution: item.conflictResolution } : {}),
        ...(item.conflictTargetId ? { conflict_target_id: item.conflictTargetId } : {}),
      })
      const res = await write({
        action: 'publish_interview', request_id: requestId, conversation_id: conversationId,
        round_code: roundCode, leader_id: leaderId, ...(direction ? { direction } : {}),
        items: items.map(toSnake), mode: mode ?? 'rule',
      })
      if (!res.ok) return res
      const v = res.value
      if (!isRecord(v) || v.ok !== true || !isStringArray(v.card_ids) || !isStringArray(v.superseded_ids)
        || !isRecord(v.counts) || typeof v.duplicate !== 'boolean') return invalid
      if (v.card_ids.length) refresh?.schedule()
      return { ok: true, value: {
        cardIds: v.card_ids, supersededIds: v.superseded_ids, duplicate: v.duplicate,
        counts: {
          principle: Number(v.counts.principle ?? 0), case: Number(v.counts.case ?? 0),
          style: Number(v.counts.style ?? 0), entity: Number(v.counts.entity ?? 0),
          discarded: Number(v.counts.discarded ?? 0),
        },
      } }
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
