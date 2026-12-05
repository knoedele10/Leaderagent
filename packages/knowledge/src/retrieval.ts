import type { KnowledgeCondition, KnowledgeEvidenceKind, KnowledgeScope, SearchConditions } from './contracts.js'

export const retrievalLimit = 6

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const uninformativeTerms = new Set([
  '一下', '什么', '可以', '是否', '怎么', '如何', '哪些', '为何', '有没有', '应该', '需要',
  '麻烦', '请问', '帮我', '能否', '一下子', '能不能', '可不可以',
])

export type KnowledgeRankHint = {
  query: string
  scenario?: string
  task?: string
}

type Rankable = {
  citationId?: string
  title?: string
  snippet?: string
  text?: string
}

export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const terms = new Set<string>()
  for (const { segment, isWordLike } of wordSegmenter.segment(normalized)) {
    if (!isWordLike) continue
    for (const word of segment.match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (uninformativeTerms.has(word) || /^\p{Script=Han}$/u.test(word)) continue
      terms.add(word)
    }
  }

  // Bigrams bridge segmenter boundaries, including “试” followed by “听”.
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const characters = Array.from(run)
    for (let index = 1; index < characters.length; index += 1) {
      const bigram = characters.slice(index - 1, index + 1).join('')
      if (!uninformativeTerms.has(bigram)) terms.add(bigram)
    }
  }
  return [...terms]
}

export function buildMatch(query: string): string {
  const text = query.slice(0, 500).normalize('NFKC')
  const aliases: string[] = []
  // Both cues are required so general questions about taking on work stay general.
  if (/(新人|新同事|新来的|刚入职|后备|带教|师傅)/.test(text)
      && /(?:自己|一个人|独立|单独).{0,5}(?:接活|接单|做咨询|接待|上手)/.test(text)) {
    aliases.push('独立开展咨询审核')
  }
  if (/约.{0,4}(?:试一节|体验课)/.test(text)) {
    aliases.push('预约试听')
  }
  // “能不能直接排试听 / 怎么回” should bias lexical search toward booking checks, not enrollment pricing.
  if (/试听/.test(text) && /(?:直接)?(?:约|排)|改期|改约/.test(text)) {
    aliases.push('预约试听', '核实校区', '可用时段')
  }
  if (/(改约|改期|调期|时间冲突)/.test(text)) {
    aliases.push('改约', '备选时间', '试听改期')
  }
  if (/(退费|退款)/.test(text)) {
    aliases.push('退款材料', '退费金额', '退款流程')
  }
  const terms = tokenize(text).slice(0, 32)
  return [...new Set([...terms, ...tokenize(aliases.join(' '))])].map(term => `"${term}"`).join(' OR ')
}

export function isTrialBookingRequest(scenario?: string, task?: string): boolean {
  return scenario === 'trial' && task === 'booking'
}

export function isTrialRescheduleRequest(query: string, scenario?: string, task?: string): boolean {
  if (task === 'reschedule') return true
  const text = query.normalize('NFKC')
  if (!/(改约|改期|调期|时间冲突|冲突了)/.test(text)) return false
  if (scenario && scenario !== 'trial') return false
  return scenario === 'trial' || /试听|体验|约过|预约|上课时间/.test(text)
}

export function isRefundRequest(query: string, scenario?: string, task?: string): boolean {
  if (scenario === 'refund') return true
  if (task === 'amount' && /(退费|退款)/.test(query)) return true
  return /(退费|退款)/.test(query)
}

/** Passages that explain how to book / verify a trial slot. */
export function passageLooksLikeTrialBooking(text: string): boolean {
  return /预约试听|试听前核实|可用时段|场次未确认|排期|核实适用校区|试听交接|已约的?试听/.test(text)
}

/** Passages / cases about changing an existing trial appointment. */
export function passageLooksLikeTrialReschedule(text: string): boolean {
  return /改约|改期|调期|时间冲突|重新预约|备选时间|取消或需改期|怎么跟进改约|enrollment-p04|workbook-k02/i.test(text)
}

/** Enrollment payment / pricing SOP that FTS often ranks above trial booking. */
export function passageLooksLikeEnrollmentPayment(text: string): boolean {
  return /enrollment-(?:online|offline)/i.test(text)
    || /审核报名|收款码|价格披露|付款备注|支付记录/.test(text)
    || /原价\s*\*{0,2}[\d,，]+/.test(text)
    || /优惠价\s*\*{0,2}[\d,，]+/.test(text)
}

/** Refund / transfer process and amount handling. */
export function passageLooksLikeRefund(text: string): boolean {
  return /funding-refund|case-draft-refund|标准退款|退款材料|退费金额|退费问题|退款截图|退款时限|退款流程|workbook-k0[56]|退费申请/i.test(text)
    || (/(退费|退款)/.test(text) && /金额|材料|到账|申请|核对|截图|时限/.test(text))
}

/** Docs that steal refund ranking without answering amount / process. */
export function passageLooksLikeRefundNoise(text: string): boolean {
  if (passageLooksLikeRefund(text)) return false
  return /teaching-supervision|teaching-review|enrollment-(?:online|offline)|收款码|价格披露|班型与时长|红黄线|优惠价|原价\s*\*{0,2}[\d,，]+/i.test(text)
}

function itemSignal(item: Rankable): string {
  return `${item.citationId ?? ''}\n${item.title ?? ''}\n${item.snippet ?? ''}\n${item.text ?? ''}`
}

function preferBySignal<T extends Rankable>(
  items: readonly T[],
  good: (signal: string) => boolean,
  bad: (signal: string) => boolean,
): T[] {
  if (items.length <= 1) return [...items]
  const preferred = items.filter(item => good(itemSignal(item)))
  const withoutBad = items.filter(item => !bad(itemSignal(item)))
  if (preferred.length) {
    return [...preferred, ...withoutBad.filter(item => !preferred.includes(item))]
  }
  return withoutBad.length ? [...withoutBad] : [...items]
}

/** Prefer booking evidence; drop enrollment-payment noise when a booking hit exists. */
export function preferTrialBookingItems<T extends Rankable>(items: readonly T[]): T[] {
  return preferBySignal(items, passageLooksLikeTrialBooking, passageLooksLikeEnrollmentPayment)
}

export function preferTrialRescheduleItems<T extends Rankable>(items: readonly T[]): T[] {
  return preferBySignal(items, passageLooksLikeTrialReschedule, passageLooksLikeEnrollmentPayment)
}

export function preferRefundItems<T extends Rankable>(items: readonly T[]): T[] {
  return preferBySignal(items, passageLooksLikeRefund, passageLooksLikeRefundNoise)
}

/** Apply the strongest request-shaped preference for retrieve ranking. */
export function preferKnowledgeItems<T extends Rankable>(
  items: readonly T[],
  hint: KnowledgeRankHint,
): T[] {
  const query = hint.query ?? ''
  if (isRefundRequest(query, hint.scenario, hint.task)) {
    return preferRefundItems(items)
  }
  if (isTrialRescheduleRequest(query, hint.scenario, hint.task)) {
    return preferTrialRescheduleItems(items)
  }
  if (isTrialBookingRequest(hint.scenario, hint.task)) {
    return preferTrialBookingItems(items)
  }
  return [...items]
}

export function decodeScope(raw: string): KnowledgeScope {
  try {
    const value = JSON.parse(raw) as KnowledgeScope
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => key !== 'campus' && key !== 'format')) throw new Error()
    const { campus, format } = value
    if (campus !== undefined && (!campus || !['all', 'specific', 'unknown'].includes(campus.kind))) throw new Error()
    if (format !== undefined && !['online', 'offline', 'any', 'unknown'].includes(format)) throw new Error()
    if (campus?.kind === 'specific') {
      if (!Array.isArray(campus.names) || !campus.names.length
        || campus.names.some(name => typeof name !== 'string' || !name.trim())) throw new Error()
      return { campus: { kind: 'specific', names: [...new Set(campus.names.map(name => name.trim()))] }, format }
    }
    return { ...(campus ? { campus: { kind: campus.kind } } : {}), format }
  } catch {
    throw new Error('scope 须包含有效的校区或试听形式。')
  }
}

export function selectScopedMatches<T extends { scope?: KnowledgeScope; kind?: KnowledgeEvidenceKind }>(
  ranked: Iterable<T>,
  conditions: SearchConditions,
): { hits: T[]; missingConditions: KnowledgeCondition[] } {
  const hits: T[] = []
  const missing = new Set<KnowledgeCondition>()
  for (const match of ranked) {
    const campus = match.scope?.campus
    const specificCampus = campus?.kind === 'specific'
    const format = match.scope?.format
    const specificFormat = format === 'online' || format === 'offline'
    if (specificCampus && conditions.campus && !campus.names.includes(conditions.campus)) continue
    if (specificFormat && conditions.format && format !== conditions.format) continue
    const requiresVerifiedScope = match.kind === 'policy' || match.kind === 'judgment'
    if (requiresVerifiedScope && conditions.campus && !specificCampus && campus?.kind !== 'all') continue
    if (requiresVerifiedScope && conditions.format && !specificFormat && format !== 'any') continue

    const needsCampus = specificCampus && !conditions.campus
    const needsFormat = specificFormat && !conditions.format
    if (needsCampus) missing.add('campus')
    if (needsFormat) missing.add('format')
    if (!needsCampus && !needsFormat && hits.length < retrievalLimit) hits.push(match)
    if (hits.length === retrievalLimit && (conditions.campus || missing.has('campus'))
      && (conditions.format || missing.has('format'))) break
  }
  return { hits, missingConditions: [...missing] }
}
