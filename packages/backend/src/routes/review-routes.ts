import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthUser, WhisperItem } from '@leader/shared'
import { analyzeTurn } from '../agent/understand.js'
import { validDecision, type BrainBridge, type BrainPublish, type BrainWhisper } from '../brain-bridge/index.js'
import type { OpsStore } from '../store/ops-store.js'
import { boundedText, conflict, invalid, missing, offline, readOpsJson, segment, sendOps } from './ops-http.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const correctionRequest = (key: string) => `correction-${digest(key)}`
const labels: Record<string, string> = {
  conflict: '规则冲突需裁决', promotion_confirm: '多来源推断待确认',
  directive_confirm: '新口径待确认', gap_clarify: '高风险口径缺书面依据',
}
const choice = { adopt_new: '采用新口径', keep_old_as_exception: '仅作为例外', dismiss: '不适用' } as const
const toItem = (record: BrainWhisper, saved?: WhisperItem): WhisperItem => ({
  id: record.whisper_id, triggerLabel: labels[record.kind] ?? '判断需确认', question: record.question,
  options: record.options.map(o => choice[o]), status: saved?.status === 'deferred' ? 'deferred' : 'queued',
  createdAt: record.created_at,
})

export function createReviewRoutes(ops: OpsStore, brain: BrainBridge) {
  const pending = new Set<string>()
  async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (pending.has(key)) return conflict('该记录正在处理。')
    pending.add(key)
    try { return await fn() } finally { pending.delete(key) }
  }
  async function publishCorrection(key: string, leaderId: string, conclusion: string, conditionsNote: string, rationale: string,
    question: string, visibility: 'public' | 'private' = 'public'): Promise<BrainPublish> {
    const requestId = correctionRequest(key)
    const old = await brain.receipt({ requestId })
    if (!old.ok) return offline()
    if (old.value.ingest) {
      if (old.value.ingest.card_ids.length && !(await brain.compile()).ok) return offline()
      return old.value.ingest
    }
    const { campus, format, courseType, learnerGroup } = analyzeTurn({ prompt: conditionsNote }).conditions
    const isRefund = [question, conclusion, conditionsNote].some(prompt => analyzeTurn({ prompt }).scenario === 'refund')
    const refundStage = isRefund ? analyzeTurn({ prompt: `退款 ${conditionsNote}` }).conditions.refundStage : undefined
    const conditions = Object.fromEntries(Object.entries({ campus, format, refundStage, courseType, learnerGroup })
      .filter(([, value]) => Boolean(value)))
    const result = await brain.ingest({ requestId, sourceId: requestId, leaderId, kind: 'correction',
      text: JSON.stringify({ text: conclusion, visibility, conditions, decisive_conditions: Object.keys(conditions),
        ...(rationale ? { rationale } : {}), ...(conditionsNote ? { conditions_note: conditionsNote } : {}) }) })
    if (!result.ok) return offline()
    return result.value
  }

  return async (req: IncomingMessage, res: ServerResponse, url: URL, actor: AuthUser): Promise<void> => {
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/review/queue') return sendOps(res, 200, { items: ops.queue() })
    if (req.method === 'GET' && path === '/api/review/whispers') {
      const got = await brain.listWhispers()
      if (!got.ok) return offline()
      const items = got.value.map(w => toItem(w, ops.whisperState(w.whisper_id)))
      const seen = new Set(items.map(item => item.id))
      return sendOps(res, 200, { items: [...items, ...ops.unfinishedWhispers().filter(item => !seen.has(item.id))] })
    }
    const match = path.match(/^\/api\/review\/(queue|whispers)\/([^/]+)$/)
    if (!match || req.method !== 'POST') return missing('复盘接口不存在。')
    const id = segment(match[2]!)
    const body = await readOpsJson(req)
    const action = body.action
    return serialized(`${match[1]}:${id}`, async () => {
      if (match[1] === 'queue') {
        const item = ops.review(id)
        if (!item) return missing()
        if (action !== 'confirm' && action !== 'correct') return invalid('复盘操作无效。')
        const correction = action === 'correct' ? { conclusion: boundedText(body.correctedConclusion, 2000, true),
          rationale: boundedText(body.rationale, 1000), conditionsNote: boundedText(body.conditionsNote, 500) } : undefined
        if (correction && !brain.enabled) return offline()
        const fingerprint = digest(JSON.stringify({ action, correction }))
        let row = ops.startReview(id, fingerprint, actor.id, correction)
        if (row.fingerprint !== fingerprint && row.status === 'pending' && !row.card_id && !row.whisper_id && brain.enabled) {
          const receipt = await brain.receipt({ requestId: correctionRequest(`${id}:${row.fingerprint}`) })
          if (receipt.ok && receipt.value.ingest?.card_ids.length === 0) {
            ops.clearReviewAttempt(id, row.fingerprint)
            row = ops.startReview(id, fingerprint, actor.id, correction)
          }
        }
        if (row.fingerprint !== fingerprint) return conflict('该复盘已有另一次处理记录。')
        if (!correction || row.status === 'corrected' || row.whisper_id) return sendOps(res, 200, ops.review(id)!)
        const result = await publishCorrection(`${id}:${fingerprint}`, actor.id, correction.conclusion,
          correction.conditionsNote, correction.rationale, item.question)
        const cardId = result.card_ids[0]
        if (!cardId) {
          ops.clearReviewAttempt(id, fingerprint)
          return conflict('未生成可发布的纠偏卡，请修改内容后重试。')
        }
        ops.linkReview(id, cardId, result.whisper_ids[0])
        return sendOps(res, 200, ops.review(id)!)
      }
      if (action !== 'confirm' && action !== 'amend' && action !== 'not_applicable' && action !== 'later') {
        return invalid('轻问操作无效。')
      }
      const operation = ops.whisperOperation(id)
      const saved = operation?.item
      if (saved?.status === 'answered') return sendOps(res, 200, saved)
      const queue = await brain.listWhispers()
      if (!queue.ok) return offline()
      const whisper = queue.value.find(item => item.whisper_id === id)
      if (!whisper && !saved) return missing()
      const item = whisper ? toItem(whisper, saved) : saved!
      let intent = operation?.intent
      // Read the existing decision/empty receipt before reserving or replacing an intent.
      const receipt = action !== 'later' || intent
        ? await brain.receipt({ whisperId: id, requestId: intent?.amendmentRequestId }) : undefined
      if (receipt && !receipt.ok) return offline()
      const previous = receipt?.value.decision
      if (intent?.amendmentRequestId && !previous && receipt?.value.ingest?.card_ids.length === 0) {
        ops.clearWhisperIntent(id, intent.fingerprint)
        intent = undefined
      }
      if (action === 'later') {
        if (!whisper || intent || previous) return conflict('轻问已有待发布裁决，请先完成重试。')
        const output = { ...item, status: 'deferred' as const }
        ops.setWhisperState(output, actor.id)
        return sendOps(res, 200, output)
      }
      const selected = boundedText(body.selectedOption, 80)
      const note = boundedText(body.answerText, 600, action === 'amend')
      const decision = action === 'amend' || action === 'not_applicable' ? 'dismiss' : selected
        ? (validDecision(selected) ? selected : Object.keys(choice).find(key => choice[key as keyof typeof choice] === selected))
        : whisper?.options.find(key => key !== 'dismiss') ??
          Object.keys(choice).find(key => key !== 'dismiss' && item.options.includes(choice[key as keyof typeof choice]))
      if (!validDecision(decision) || (action === 'confirm' && decision === 'dismiss')) return invalid('选择的裁决不合法。')
      if (whisper && !whisper.options.includes(decision)) return invalid('这条轻问不允许该操作。')
      const rationale = action === 'amend' ? boundedText(body.rationale, 1000) : ''
      const conditionsNote = action === 'amend' ? boundedText(body.conditionsNote, 500) : ''
      const extras = rationale || conditionsNote ? [rationale, conditionsNote] : []
      const fingerprint = digest(JSON.stringify([action, decision, note, ...extras]))
      if (previous && previous.decision !== decision) return conflict('轻问已有其他裁决。')
      if (intent && intent.fingerprint !== fingerprint) return conflict('已存在不同的待发布裁决。')
      const visibility = intent?.visibility ?? whisper?.visibility ?? 'private'
      const amendmentKey = action === 'amend' ? `amend:${id}:${digest(extras.length ? JSON.stringify([note, ...extras]) : note)}` : undefined
      ops.setWhisperState(item, actor.id, { fingerprint, visibility,
        ...(amendmentKey ? { amendmentRequestId: correctionRequest(amendmentKey) } : {}) })
      const amendment = amendmentKey
        ? await publishCorrection(amendmentKey, actor.id, note, conditionsNote, rationale, item.question, visibility) : null
      const amendedCard = amendment?.card_ids[0]
      if (amendment && !amendedCard) {
        ops.clearWhisperIntent(id, fingerprint)
        return conflict('修订未生成新卡，原轻问仍保留，可以修改后重试。')
      }
      const result = previous ? (await brain.compile()).ok ? { ok: true as const, value: { cardId: previous.card_id } } : null
        : await brain.resolveWhisper({ whisperId: id, decision, leaderId: actor.id, note: note || `领导已选择：${choice[decision]}` })
      if (!result?.ok) return offline()
      if (amendedCard) ops.settleReviews(id, { cardId: amendedCard, nextWhisper: amendment?.whisper_ids[0] })
      else ops.settleReviews(id, decision === 'dismiss' ? undefined : { cardId: result.value.cardId })
      const output = { ...item, status: 'answered' as const }
      ops.setWhisperState(output, actor.id)
      return sendOps(res, 200, output)
    })
  }
}
