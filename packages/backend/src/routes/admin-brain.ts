import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AuthUser, ConversationTurn } from '@leader/shared'
import { getBusinessRecordId } from '../agent/business-records.js'
import { analyzeTurn, isSameTaskFollowUp, isTopicReset } from '../agent/understand.js'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { LiveKnowledgeRuntime } from '../knowledge-adapter/live-knowledge.js'
import type { KnowledgeConditions } from '../knowledge-adapter/port.js'
import type { WorkbenchStore } from '../store/index.js'
import { boundedText, invalid, missing, offline, readOptionalOpsJson, readOpsJson, sendOps } from './ops-http.js'

const CARD_TYPES = ['policy_rule', 'case_summary', 'judgment', 'framework', 'skill', 'style', 'entity'] as const
const isDerived = (card: RawCard) =>
  card.card_type === 'skill' || card.card_type === 'style' || card.card_type === 'framework' || card.id.startsWith('SELF-ARCH-')

interface RawAnchor {
  citation_id: string
  kind?: string
  title?: string
  locator?: string
  version?: string
  visibility?: string
  text?: string
  category?: string
}

interface RawCard {
  id: string
  card_type: string
  title: string
  statement: string
  cue?: string
  steps?: string[]
  conditions?: Record<string, unknown>
  exclusions?: string[]
  decisive_conditions?: string[]
  boundary_note?: string
  aliases?: string[]
  status?: string
  confidence?: number
  updated_at?: string
  kb_citation_ids?: string[]
  relations?: Array<{ relation_type: string; target_id: string; note?: string }>
  tags?: {
    category?: string; stability?: string; visibility?: string
    question_types?: string[]; topics?: string[]; scenes?: string[]; archetypes?: string[]; risks?: string[]
  }
}

interface RawGraph {
  generated_at?: string | null
  source_summary?: Record<string, unknown>
  kb_anchors?: Record<string, RawAnchor>
  cards?: RawCard[]
  nodes?: Array<{ id: string; node_type?: string; visibility?: string }>
  edges?: Array<{ source: string; target: string }>
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return fallback }
}

/** Project only confirmed public cards, public anchors, and public vector IDs for admin inspection. */
export function readAdminBrainOverview(brain: BrainBridge) {
  const empty = {
    enabled: brain.enabled, generatedAt: null as string | null, extractorMode: 'disabled',
    typeCounts: Object.fromEntries(CARD_TYPES.map(t => [t, 0])) as Record<string, number>,
    summary: { cardCount: 0, nodeCount: 0, edgeCount: 0, kbRecordCount: 0 },
    vectors: { modelId: null as string | null, embeddingMode: 'disabled', count: 0 },
    artifactsVersion: null as string | null, cards: [] as RawCard[], anchors: {} as Record<string, RawAnchor>,
  }
  if (!brain.brainDir) return empty
  const graph = readJson<RawGraph>(join(brain.brainDir, 'graph', 'knowledge_graph.json'), {})
  const emb = readJson<{ model_id?: string | null; embedding_mode?: string; vectors?: Record<string, unknown> }>(
    join(brain.brainDir, 'graph', 'embeddings.json'), {},
  )
  const manifest = readJson<{ version?: string | null } | null>(join(brain.brainDir, 'prompts', 'prompt_manifest.json'), null)

  const anchors = Object.fromEntries(
    Object.entries(graph.kb_anchors ?? {}).filter(([, row]) => row?.visibility === 'public'),
  )
  const legacy = Boolean(graph.source_summary?.legacy_synthesis)
  const rawCards = (graph.cards ?? []).filter(card =>
    card.status === 'confirmed' && card.tags?.visibility === 'public' && !(legacy && isDerived(card)),
  )
  const cardIds = new Set(rawCards.map(c => c.id))
  const anchorNodes = new Set(Object.keys(anchors).map(id => `kb:${id}`))
  const baseIds = new Set([...cardIds, ...anchorNodes])
  const publicTags = new Set((graph.nodes ?? []).filter(n => n.id.startsWith('tag:') && n.visibility === 'public').map(n => n.id))
  const allowed = (id: string) => baseIds.has(id) || publicTags.has(id)
  const visibleEdges = (graph.edges ?? []).filter(e => allowed(e.source) && allowed(e.target)
    && (baseIds.has(e.source) || baseIds.has(e.target)))
  const connected = new Set(visibleEdges.flatMap(e => [e.source, e.target]))
  const visibleNodes = (graph.nodes ?? []).filter(n => baseIds.has(n.id) || (publicTags.has(n.id) && connected.has(n.id)))
  const cards = rawCards.map(card => ({
    ...card,
    kb_citation_ids: (card.kb_citation_ids ?? []).filter(id => Object.hasOwn(anchors, id)),
    relations: (card.relations ?? []).filter(rel => cardIds.has(rel.target_id)),
  }))
  const typeCounts = Object.fromEntries(CARD_TYPES.map(t => [t, 0])) as Record<string, number>
  for (const c of cards) typeCounts[c.card_type] = (typeCounts[c.card_type] ?? 0) + 1
  const vecKeys = Object.keys(emb.vectors ?? {}).filter(id => cardIds.has(id))

  return {
    enabled: brain.enabled,
    generatedAt: graph.generated_at ?? null,
    extractorMode: String(graph.source_summary?.extractor_mode ?? 'rule'),
    typeCounts,
    summary: { cardCount: cards.length, nodeCount: visibleNodes.length, edgeCount: visibleEdges.length, kbRecordCount: Object.keys(anchors).length },
    vectors: {
      modelId: emb.model_id ?? null,
      embeddingMode: String(emb.embedding_mode ?? graph.source_summary?.embedding_mode ?? 'disabled'),
      count: vecKeys.length,
    },
    artifactsVersion: manifest?.version ?? null,
    cards,
    anchors,
  }
}

function replayTurnContext(turns: ConversationTurn[], turnId: string) {
  let prev: KnowledgeConditions | undefined
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!
    if (turn.role !== 'asker') continue
    const prompt = turn.content.trim()
    const next = turns[i + 1]
    const run = next?.role === 'twin' ? next.run : undefined
    const target = turn.id === turnId || next?.id === turnId || run?.id === turnId || run?.turnId === turnId
    if (run?.status !== 'completed' || !run.answer) { if (target) return null; continue }
    const pending = isSameTaskFollowUp(prompt, prev) ? prev?.pendingQuestion ?? prev?.activeQuestion : undefined
    const query = pending && !prompt.includes(pending) ? `${pending.slice(0, 240)}\n补充背景：${prompt}` : prompt
    const understanding = analyzeTurn({ prompt, previousConditions: prev })
    const conds = Object.fromEntries(Object.entries(understanding.conditions)
      .filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[0] !== 'pendingQuestion' && pair[0] !== 'activeQuestion'))
    if (target) {
      const retrieved = run.trace.some(step => step.phase === 'gating' && step.knowledge)
      return retrieved ? { query, conditions: conds } : null
    }
    if (understanding.intent === 'social') continue
    if (understanding.isContextlessOpening) {
      if (!prev?.pendingQuestion || isTopicReset(prompt)) prev = undefined
      continue
    }
    if (understanding.realtimeKind && getBusinessRecordId(prompt, understanding.realtimeKind)) {
      prev = understanding.conditions
      continue
    }
    prev = {
      ...understanding.conditions,
      activeQuestion: (pending ?? prompt).slice(0, 400),
      ...(run.answer.kind === 'needs_more_info' ? { pendingQuestion: query.slice(-1200) } : {}),
    }
  }
  return null
}

export function createAdminBrainRoutes({
  store, brain, liveKnowledge,
}: { store: WorkbenchStore; brain: BrainBridge; liveKnowledge?: LiveKnowledgeRuntime }) {
  return async (req: IncomingMessage, res: ServerResponse, path: string, actor: AuthUser): Promise<boolean> => {
    if (req.method === 'GET' && path === '/api/admin/brain') {
      sendOps(res, 200, readAdminBrainOverview(brain))
      return true
    }
    if (req.method === 'POST' && path === '/api/admin/brain/rebuild') {
      if (!brain.enabled) return offline()
      const body = await readOptionalOpsJson(req)
      const requestedMode = body.mode
      if (requestedMode !== undefined && requestedMode !== 'rule' && requestedMode !== 'auto') return invalid('无效的编译模式。')
      const mode: 'rule' | 'auto' = requestedMode === 'rule' || process.env.NODE_TEST_CONTEXT ? 'rule' : 'auto'
      const hasPublished = Boolean(liveKnowledge && liveKnowledge.dbPath !== ':memory:'
        && liveKnowledge.db.prepare("SELECT 1 FROM knowledge_documents WHERE active=1 AND published=1 AND withdrawn=0 LIMIT 1").get())
      const useBuild = Boolean(brain.build && liveKnowledge && liveKnowledge.dbPath !== ':memory:' && (hasPublished || body.sawKb === true))
      const reply = useBuild
        ? await brain.build!({ dbPath: liveKnowledge!.dbPath, mode, fallbackToPilot: false })
        : await brain.compile({ mode })
      if (!reply.ok) return offline()
      sendOps(res, 200, { ok: true, mode, ...readAdminBrainOverview(brain) })
      return true
    }
    if (req.method === 'POST' && path === '/api/admin/brain/explain') {
      if (!brain.enabled) return offline()
      const body = await readOpsJson(req)
      const conversationId = boundedText(body.conversationId, 128, true)
      const turnId = boundedText(body.turnId, 128, true)
      const conv = store.getConversationForUser(conversationId, actor.id)
      if (!conv) return missing('会话不存在或无权访问。')
      const replayed = replayTurnContext(conv.turns, turnId)
      if (!replayed) return missing('未找到对应提问回合。')
      const reply = await brain.query({ query: replayed.query, viewerRole: 'employee', conditions: replayed.conditions })
      if (!reply.ok) {
        sendOps(res, 200, { ok: false, reason: reply.reason, query: replayed.query, conditions: replayed.conditions })
        return true
      }
      const q = reply.value
      sendOps(res, 200, {
        ok: true, query: replayed.query, conditions: replayed.conditions,
        matchMode: q.match_mode, recommendedConfidence: q.recommended_confidence,
        usedSemanticIndex: Boolean(q.used_semantic_index), matchedArchetypes: q.matched_archetypes ?? [],
        missingConditions: q.missing_conditions ?? [], detectedRisks: q.detected_risks,
        guardrailAlerts: q.guardrail_alerts, matchedCards: q.matched_cards, matchedSkills: q.matched_skills,
        citations: q.kb_citation_ids,
      })
      return true
    }
    return false
  }
}
