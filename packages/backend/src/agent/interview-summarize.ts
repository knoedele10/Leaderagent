import { createHash } from 'node:crypto'
import {
  INTERVIEW_CARD_TARGETS,
  INTERVIEW_CONFLICT_RESOLUTIONS,
  TAKEAWAY_DISPOSITIONS,
  type ConfirmInterviewSummaryResponse,
  type InterviewCardTarget,
  type InterviewConflictItem,
  type InterviewConflictResolution,
  type InterviewDirection,
  type InterviewTakeawayItem,
  type TakeawayDisposition,
} from '@leader/shared'
import type { BrainBridge, BrainInterviewItemInput } from '../brain-bridge/index.js'
import type { InterviewStore } from '../store/interview-store.js'
import type { WorkbenchStore } from '../store/workbench-store.js'
import type { ModelGateway } from './model-gateway.js'
import { analyzeTurn } from './understand.js'

export class InterviewWorkflowError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'REQUEST_CONFLICT' | 'INTERNAL_ERROR',
    message: string,
  ) {
    super(message)
  }
}

const CARD_TARGETS = new Set<string>(INTERVIEW_CARD_TARGETS)
const DISPOSITIONS = new Set<string>(TAKEAWAY_DISPOSITIONS)
const RESOLUTIONS = new Set<string>(INTERVIEW_CONFLICT_RESOLUTIONS)

function extractConditions(text: string): Record<string, string> {
  const { campus, format, courseType, learnerGroup, refundStage } = analyzeTurn({ prompt: text }).conditions
  return Object.fromEntries(
    Object.entries({ campus, format, courseType, learnerGroup, refundStage })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0),
  )
}

function matchBestQuote(candidate: string, utterances: string[]): string {
  const clean = candidate.replace(/\s+/gu, ' ').trim()
  if (clean && utterances.some(u => u.includes(clean.slice(0, Math.min(clean.length, 16))))) {
    return clean.slice(0, 600)
  }
  const sentences = utterances.flatMap(u => u.split(/(?<=[。！？；\n])/u)).map(s => s.trim()).filter(Boolean)
  if (!sentences.length) return utterances.join('\n').slice(0, 600)
  const chars = new Set([...clean.replace(/[\s，。；：、“”‘’]/gu, '')])
  let best = sentences[0]!
  let bestScore = -1
  for (const s of sentences) {
    const score = [...s].filter(ch => chars.has(ch)).length
    if (score > bestScore) { bestScore = score; best = s }
  }
  return best.slice(0, 600)
}

function deterministicItems(utterances: string[], direction?: InterviewDirection): InterviewTakeawayItem[] {
  const chunks = utterances.flatMap(u => u.split(/\n+/u)).map(s => s.trim()).filter(s => s.length >= 6)
  const merged = chunks.length ? chunks.slice(0, 6) : [utterances.join(' ').trim()].filter(Boolean)
  return merged.map((text, index) => {
    const isCase = /上次|那次|当时|有一回|案例|那回/u.test(text) && !/以后|今后|一律|原则|平时|每次/u.test(text)
    const isStyle = /语气|说话|话术|短句|口吻|不要用|少说|多说|开场白|表达/u.test(text)
    const targetType: InterviewCardTarget = direction === 'people' ? 'entity'
      : isStyle ? 'style' : isCase ? 'case_summary' : 'judgment'
    const disposition: TakeawayDisposition = isCase ? 'case_only' : 'principle'
    const first = text.split(/[。！？；]/u)[0]?.trim() || text
    return {
      id: `take_${index + 1}`,
      title: first.slice(0, 40),
      leaderQuote: text.slice(0, 600),
      cue: first.slice(0, 80),
      response: text.slice(0, 1000),
      disposition,
      targetType,
      visibility: targetType === 'entity' || direction === 'people' ? 'private' : 'public',
    }
  })
}

const SUMMARIZE_PROMPT = '你是企业知识蒸馏师。仅根据 leaderUtterances 中的领导本人原话，'
  + '提炼 1 到 6 条独立可落盘的要点卡片，严禁把访谈官的提问当成领导观点。输出严格 JSON：'
  + '{"items":[{"title":"8-24字标题","leaderQuote":"领导原话摘录","cue":"触发信号",'
  + '"response":"应对做法或可直接模仿的话术","conditionsNote":"适用范围(可空)","exceptionsNote":"例外(可空)",'
  + '"disposition":"principle|case_only","targetType":"judgment|case_summary|style|entity","visibility":"public|private"}]}。'
  + '判断为表达风格习惯选 style，具体人物评价或用人偏好选 entity 且 visibility 设为 private；一次特例选 case_only + case_summary。'

export async function summarizeInterviewConversation(params: {
  conversationId: string
  userId: string
  store: WorkbenchStore
  interviewStore: InterviewStore
  brain: BrainBridge
  gateway: ModelGateway
}): Promise<{ items: InterviewTakeawayItem[] }> {
  const { conversationId, userId, store, interviewStore, brain, gateway } = params
  const conv = store.getConversationStateForUser(conversationId, userId)
  if (!conv || conv.mode !== 'interview') throw new InterviewWorkflowError(404, 'NOT_FOUND', '深聊会话不存在或无权访问。')

  const begun = interviewStore.beginSummarize(conversationId, userId)
  if (!begun.ok) {
    if (begun.code === 'NOT_FOUND') throw new InterviewWorkflowError(404, 'NOT_FOUND', '深聊轮次不存在。')
    if (begun.code === 'ARCHIVED') throw new InterviewWorkflowError(409, 'REQUEST_CONFLICT' as const, '该轮深聊已归档。')
    throw new InterviewWorkflowError(409, 'REQUEST_CONFLICT', '仍有访谈回复正在生成，请稍候再提炼。')
  }
  const previousStatus = begun.state.status === 'summarizing' ? 'in_progress' : begun.state.status
  const utterances = conv.turns.filter(t => t.role === 'leader' && t.content.trim()).map(t => t.content.trim())
  if (!utterances.length) {
    interviewStore.restoreStatus(conversationId, previousStatus)
    return { items: [] }
  }

  try {
    let items: InterviewTakeawayItem[] = []
    if (gateway.isRemoteConfigured() || gateway.canUseLocalModel?.()) {
      const parsed = await gateway.completeJson<{ items?: Array<Record<string, unknown>> }>({
        signal: AbortSignal.timeout(25_000),
        systemPrompt: SUMMARIZE_PROMPT,
        userPrompt: JSON.stringify({ direction: begun.state.direction ?? 'business', topic: begun.state.topic, leaderUtterances: utterances }),
      }).catch(() => null)
      const rawList = Array.isArray(parsed?.items) ? parsed.items : []
      items = rawList.slice(0, 6).flatMap((row, index): InterviewTakeawayItem[] => {
        if (!row || typeof row !== 'object') return []
        const resp = typeof row.response === 'string' ? row.response.trim().slice(0, 1000) : ''
        if (!resp) return []
        const disp: TakeawayDisposition = row.disposition === 'case_only' ? 'case_only' : 'principle'
        const rawTarget = typeof row.targetType === 'string' && CARD_TARGETS.has(row.targetType)
          ? (row.targetType as InterviewCardTarget)
          : (disp === 'case_only' ? 'case_summary' : 'judgment')
        const rawVis = row.visibility === 'private' ? 'private' : 'public'
        const visibility = rawTarget === 'entity' || begun.state.direction === 'people' ? 'private' : rawVis
        const title = typeof row.title === 'string' ? row.title.trim().slice(0, 64) : ''
        const cue = (typeof row.cue === 'string' ? row.cue.trim() : title || resp).slice(0, 120)
        const quote = matchBestQuote(typeof row.leaderQuote === 'string' ? row.leaderQuote : '', utterances)
        const condNote = typeof row.conditionsNote === 'string' ? row.conditionsNote.trim().slice(0, 200) : ''
        const excNote = typeof row.exceptionsNote === 'string' ? row.exceptionsNote.trim().slice(0, 200) : ''
        return [{
          id: `take_${index + 1}`, ...(title ? { title } : {}), leaderQuote: quote, cue, response: resp,
          ...(condNote ? { conditionsNote: condNote } : {}), ...(excNote ? { exceptionsNote: excNote } : {}),
          disposition: disp, targetType: rawTarget, visibility,
        }]
      })
    }
    if (!items.length) items = deterministicItems(utterances, begun.state.direction)

    if (brain.enabled && brain.checkInterviewConflicts) {
      const conflictRes = await brain.checkInterviewConflicts({
        items: items.map(item => ({
          ...item, conditions: extractConditions(`${item.cue} ${item.conditionsNote ?? ''}`),
        })),
      })
      if (conflictRes.ok) {
        items = items.map(item => {
          const hits = conflictRes.value[item.id] ?? []
          return hits.length
            ? { ...item, conflicts: hits, conflictTargetId: hits[0]!.cardId, conflictResolution: 'keep_both' }
            : item
        })
      }
    }
    interviewStore.saveTakeaways(conversationId, items, 'awaiting_confirm')
    return { items }
  } catch (error) {
    interviewStore.restoreStatus(conversationId, previousStatus)
    throw error
  }
}

function validateConfirmItems(raw: unknown, storedTakeaways: InterviewTakeawayItem[], direction?: InterviewDirection): {
  items: InterviewTakeawayItem[]
  bridgeItems: BrainInterviewItemInput[]
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InterviewWorkflowError(400, 'INVALID_INPUT', '请求体须为 JSON 对象。')
  const rawItems = (raw as { items?: unknown }).items
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 20) {
    throw new InterviewWorkflowError(400, 'INVALID_INPUT', '确认单要点数量须为 1–20 条。')
  }
  const storedById = new Map(storedTakeaways.map(item => [item.id, item]))
  const items: InterviewTakeawayItem[] = []
  const bridgeItems: BrainInterviewItemInput[] = []

  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new InterviewWorkflowError(400, 'INVALID_INPUT', '要点格式无效。')
    const rec = entry as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : ''
    const disp = typeof rec.disposition === 'string' && DISPOSITIONS.has(rec.disposition) ? (rec.disposition as TakeawayDisposition) : null
    if (!id || !disp) throw new InterviewWorkflowError(400, 'INVALID_INPUT', '每条要点须包含有效 id 与定性选择。')
    const quote = typeof rec.leaderQuote === 'string' ? rec.leaderQuote.trim().slice(0, 600) : ''
    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 96) : undefined
    const condNote = typeof rec.conditionsNote === 'string' ? rec.conditionsNote.trim().slice(0, 500) : undefined
    const excNote = typeof rec.exceptionsNote === 'string' ? rec.exceptionsNote.trim().slice(0, 500) : undefined
    const rawResp = typeof rec.response === 'string' ? rec.response.trim().slice(0, 4000) : ''
    const rawCue = typeof rec.cue === 'string' ? rec.cue.trim().slice(0, 160) : ''
    if (disp !== 'discard' && !rawResp) throw new InterviewWorkflowError(400, 'INVALID_INPUT', '保留的要点应对做法不能为空。')
    const targetType = typeof rec.targetType === 'string' && CARD_TARGETS.has(rec.targetType)
      ? (rec.targetType as InterviewCardTarget)
      : (disp === 'case_only' ? 'case_summary' : 'judgment')
    const rawVis = rec.visibility === 'private' ? 'private' : rec.visibility === 'public' ? 'public' : undefined
    const visibility = targetType === 'entity' || direction === 'people' ? 'private' : (rawVis ?? 'public')
    const conflictRes = typeof rec.conflictResolution === 'string' && RESOLUTIONS.has(rec.conflictResolution)
      ? (rec.conflictResolution as InterviewConflictResolution) : undefined
    const conflictTargetId = typeof rec.conflictTargetId === 'string' && rec.conflictTargetId.trim()
      ? rec.conflictTargetId.trim().slice(0, 100) : undefined
    const storedConflicts: InterviewConflictItem[] = storedById.get(id)?.conflicts ?? []
    const normalized: InterviewTakeawayItem = {
      id, ...(title ? { title } : {}), leaderQuote: quote, cue: rawCue || title || rawResp.slice(0, 60),
      response: rawResp, ...(condNote ? { conditionsNote: condNote } : {}),
      ...(excNote ? { exceptionsNote: excNote } : {}), disposition: disp, targetType, visibility,
      ...(storedConflicts.length ? { conflicts: storedConflicts } : {}),
      ...(conflictRes ? { conflictResolution: conflictRes } : {}),
      ...(conflictTargetId ? { conflictTargetId } : {}),
    }
    if (disp !== 'discard' && conflictRes === 'supersede' && conflictTargetId) {
      const matched = storedConflicts.find(c => c.cardId === conflictTargetId)
      if (matched?.isPolicy || conflictTargetId.startsWith('RULE-')) {
        throw new InterviewWorkflowError(400, 'INVALID_INPUT', '现行正式制度条款不可通过深聊覆盖，请选择「挂为特例」或「保留原样」。')
      }
    }
    items.push(normalized)
    bridgeItems.push({ ...normalized, conditions: extractConditions(`${normalized.cue} ${normalized.conditionsNote ?? ''}`) })
  }
  return { items, bridgeItems }
}

export async function confirmInterviewTakeaways(params: {
  conversationId: string; userId: string; body: unknown
  store: WorkbenchStore; interviewStore: InterviewStore; brain: BrainBridge; gateway: ModelGateway
}): Promise<ConfirmInterviewSummaryResponse> {
  const { conversationId, userId, body, store, interviewStore, brain, gateway } = params
  const conv = store.getConversationStateForUser(conversationId, userId)
  if (!conv || conv.mode !== 'interview') throw new InterviewWorkflowError(404, 'NOT_FOUND', '深聊会话不存在或无权访问。')
  const state = interviewStore.getState(conversationId, userId)
  if (!state) throw new InterviewWorkflowError(404, 'NOT_FOUND', '深聊轮次不存在。')

  const { items, bridgeItems } = validateConfirmItems(body, state.takeaways ?? [], state.direction)
  const rawReqId = body && typeof body === 'object' && 'requestId' in body && typeof (body as { requestId?: unknown }).requestId === 'string'
    ? (body as { requestId: string }).requestId.trim().slice(0, 120) : ''
  const digest = createHash('sha256').update(JSON.stringify({ conversationId, items })).digest('hex')
  const requestId = rawReqId || `int_confirm_${digest.slice(0, 24)}`

  const begun = interviewStore.beginConfirm(conversationId, userId, requestId, digest)
  if (begun.kind === 'not_found') throw new InterviewWorkflowError(404, 'NOT_FOUND', '深聊轮次不存在。')
  if (begun.kind === 'run_active') throw new InterviewWorkflowError(409, 'REQUEST_CONFLICT', '仍有访谈回复正在生成，请稍候。')
  if (begun.kind === 'idempotent') return begun.result
  if (begun.kind === 'conflict' || begun.kind === 'request_conflict') {
    throw new InterviewWorkflowError(409, 'REQUEST_CONFLICT', '该轮深聊已归档或请求 ID 与内容冲突。')
  }

  const activeItems = bridgeItems.filter(item => item.disposition !== 'discard')
  let result: ConfirmInterviewSummaryResponse
  if (!activeItems.length) {
    result = {
      archivedAt: new Date().toISOString(), principleCount: 0, caseCount: 0,
      discardedCount: items.length, styleCount: 0, entityCount: 0, supersededCount: 0, cardIds: [],
    }
  } else {
    if (!brain.enabled || !brain.publishInterview) {
      throw new InterviewWorkflowError(503, 'INTERNAL_ERROR', '分析大脑当前离线，无法归档深聊卡片。')
    }
    const published = await brain.publishInterview({
      requestId, conversationId, roundCode: begun.roundCode, leaderId: userId,
      ...(begun.direction ? { direction: begun.direction } : {}), items: bridgeItems,
      mode: gateway.isRemoteConfigured() ? 'auto' : 'rule',
    })
    if (!published.ok) {
      if (published.reason === 'rejected' || published.reason === 'invalid_reply') {
        throw new InterviewWorkflowError(400, 'INVALID_INPUT', '确认单包含不支持覆盖正式制度或格式非法的条目，请检查后重试。')
      }
      throw new InterviewWorkflowError(503, 'INTERNAL_ERROR', '归档到分析卡片失败，请稍后重试。')
    }
    result = {
      archivedAt: new Date().toISOString(),
      principleCount: published.value.counts.principle,
      caseCount: published.value.counts.case,
      discardedCount: published.value.counts.discarded,
      styleCount: published.value.counts.style,
      entityCount: published.value.counts.entity,
      supersededCount: published.value.supersededIds.length,
      cardIds: published.value.cardIds,
    }
  }
  interviewStore.finishConfirm(conversationId, { items, requestId, digest, result })
  return result
}
