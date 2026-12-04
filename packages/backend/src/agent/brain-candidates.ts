import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'

export const isPrinciple = (card: BrainCard) => card.card_type === 'judgment' || card.card_type === 'framework'
export const isPrecedent = (card: BrainCard) => card.card_type === 'case_summary' || card.card_type === 'policy_rule'

const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase()

export function cardApplies(card: BrainCard, known: Record<string, string | undefined>, analogical = false) {
  const context = new Set<string>(analogical && card.card_type === 'case_summary' ? card.case_context_conditions : [])
  return (card.decisive_conditions ?? []).every(key => context.has(key) || Boolean(known[key]))
    && Object.entries(card.conditions ?? {}).every(([key, expected]) => context.has(key)
      || expected === undefined || expected === null
      || expected === 'any' || expected === 'all' || expected === 'unknown'
      || (typeof expected === 'string' && known[key] !== undefined && norm(known[key]!) === norm(expected))
      || (Array.isArray(expected) && known[key] !== undefined && expected.some(v => norm(String(v)) === norm(known[key]!))))
}

export const isAnalogicalSeed = (card: BrainCard) => card.match_score?.hop === 0
  && ((card.match_score.cosine ?? -1) >= 0.54 || card.match_score.total >= 2.2)

export function isContextPrecedent(card: BrainCard) {
  return card.id.startsWith('CASE-') && card.card_type === 'case_summary'
    && Boolean(card.case_context_conditions?.length)
    && (!card.match_score || (card.match_score.cosine ?? -1) >= 0.54 || card.match_score.total >= 2.2)
}

export function choosePrinciples(brain: BrainQuery, known: Record<string, string | undefined>,
  cards = brain.matched_cards, options?: { preferCases?: boolean }) {
  const applicable = cards.filter(card => card.tags.visibility === 'public'
    && cardApplies(card, known, brain.match_mode === 'analogical'))
  const localPrinciples = applicable.filter(card => card.id.startsWith('LOCAL-') && isPrinciple(card)
    && (brain.match_mode !== 'analogical' || !card.match_score || card.match_score.total >= 2.2 || (card.match_score.cosine ?? -1) >= 0.54))
  if (options?.preferCases && brain.match_mode === 'analogical' && !localPrinciples.length) {
    const cases = applicable.filter(card => card.id.startsWith('CASE-') && card.card_type === 'case_summary'
      && (isAnalogicalSeed(card) || isContextPrecedent(card)))
      .sort((a, b) => Number(a.title.includes('未报名成功')) - Number(b.title.includes('未报名成功')))
    if (cases.length) return cases.slice(0, 8)
  }
  const hasConcreteSeed = brain.match_mode === 'analogical' && !(brain.missing_conditions?.length)
    && applicable.some(card => isPrecedent(card) && (isAnalogicalSeed(card) || isContextPrecedent(card)))
  const principles = applicable.filter(card => isPrinciple(card) && (brain.match_mode !== 'analogical'
    || !card.match_score || card.match_score.total >= 2.2 || (card.match_score.cosine ?? -1) >= 0.54)
    && !(card.id === 'FW-ARCH-05' && ((card.match_score?.hop ?? 0) > 0 || hasConcreteSeed))
    && (!options?.preferCases || (card.match_score?.hop ?? 0) === 0 || !(card.tags.risks?.length))
    && (!options?.preferCases || !(card.tags.risks?.length && (card.match_score?.literal ?? 0) === 0 && (card.match_score?.archetype ?? 0) === 0 && (card.match_score?.cosine ?? 1) < 0.62)))
    .sort((a, b) => Number(b.id.startsWith('LOCAL-')) - Number(a.id.startsWith('LOCAL-')))
  if (principles.length) {
    const direct = principles.filter(card => (card.match_score?.hop ?? 0) === 0)
    return (direct.length ? direct : principles).slice(0, 4)
  }
  return brain.match_mode === 'analogical'
    ? applicable.filter(card => isPrecedent(card) && (isAnalogicalSeed(card) || isContextPrecedent(card)))
      .sort((a, b) => Number(a.title.includes('未报名成功')) - Number(b.title.includes('未报名成功'))).slice(0, 8)
    : []
}

export function transferredRisks(cards: BrainCard[], options?: { ignoreCaseTranscriptRisks?: boolean }) {
  return cards.flatMap(card => {
    if (options?.ignoreCaseTranscriptRisks
      && ((card.id.startsWith('CASE-') && card.card_type === 'case_summary') || card.id === 'SELF-ARCH-04')) {
      return []
    }
    return isPrinciple(card) || (isPrecedent(card)
      && card.match_score?.hop === 0 && (card.match_score.cosine ?? -1) >= 0.58)
      ? card.tags.risks ?? []
      : []
  })
}

export interface AnalogicalActionOptions {
  query?: string
  stripPricingTerms?: boolean
}

const TEACHER_LINE = /^\s*-\s*\*\*老师\*\*\s*(.+)$/u
const TEACHER_SUBITEM = /^\s+\d+[、.．]\s*(.+)$/u
const TRANSCRIPT_CHATTER = /腾讯会议|微信扫码|手写姓名|一键完成|申请表截图|点击签署|确认以下事项|请清晰回复|预约.*试听课名额|准时上线|一定准时到课|会议号|拍了拍|生日|健康快乐|打电话|加老师的|发给老师哟|你看完了可以|看完了和老师说|恭喜.{0,4}预约试听课|一定按时到场|帮[你您]约.{0,6}试听课|接下来老师带你预约|成功的秘诀在于/u
const PRICING_TERMS = /退费(?!规则处理)|扣除|补偿费|违约|优惠政策|优惠价|原价|成交价|报名缴费|支付渠道|当天截止|帮你申请|[￥¥]\s*\d|\b[5-9]\d{3}\b/u
const VALUE_SIGNALS = /课程体系|全面升级|双语教材|教研|三阶递进|教材|师资|教练|五维闭环|闭环|作业|批改|学习方案|精准匹配|基础情况|体系化|培养|成长|优势|保障|级别|阶段|星一|星二|星三|初学者/gu
const TRIAL_SIGNALS = /试听|预约|体验课|排课|基础情况|时间|级别|阶段|课程体系/gu
const AGREEMENT_SIGNALS = /电子协议|国际认证|安全性|保密性|实名|合同|保障/gu
const LEAVE_SIGNALS = /请假|顺延|急诊|医院|诊断|证明|补课|录制|视频|核销|提前|停课|暂停|复课|恢复上课|有效期/gu
const TEACHER_SIZE_SIGNALS = /体系化|带班老师|差异化|培训|考核|筛选|人数|氛围|照顾|开口|个人魅力|教学模式|教学内容/gu
const QUERY_STOPWORDS = new Set([
  '家长', '价格', '问题', '对方', '主要', '觉得', '具体', '说的', '真的', '什么', '怎么', '如何', '可以', '一下', '补充', '背景',
  '上课', '上线', '线上', '线下', '孩子', '时候', '一般', '咱们', '我们', '反馈', '建议', '调整', '学员', '老师', '应该', '知道', '情况', '处理', '这个', '那个',
])

const NGRAM_SPLIT = /家长|孩子|学员|老师|客户|对方|我们|咱们|时候|一般|怎么|如何|什么|可以|一下|补充|背景|应该|知道|觉得|反馈|建议|调整|情况|处理|主要|具体|说的|真的|问题|这个|那个|线上|线下|上课|上线|[的是在了有和与把被让给向从到对为着过呢吧啊呀吗嘛哦哟哇啦们]/gu

function trimTranscriptLine(text: string): string {
  if (text.length <= 220) return text
  const head = text.slice(0, 220)
  const end = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('；'))
  return end > 60 ? head.slice(0, end + 1) : head
}

function queryNgrams(query: string): string[] {
  const grams = new Set<string>()
  for (const run of query.replace(NGRAM_SPLIT, ' ').match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let i = 0; i <= run.length - 2; i++) {
      const gram = run.slice(i, i + 2)
      if (!QUERY_STOPWORDS.has(gram)) grams.add(gram)
    }
  }
  return [...grams]
}

function cleanTranscriptBody(raw: string): string {
  return raw.replace(/【学校】\s*出版社/gu, '合作出版社')
    .replace(/【(?:姓名|联系人|图片或表情|表情|引用|学校)】/gu, '').replace(/[*_]/gu, '')
    .replace(/[\r\n\s]+/gu, ' ').replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
    .replace(/\s+(?=[，,。.、；;：:！？!?】])/gu, '').replace(/(?<=[，,。.、；;：:！？!?【])\s+/gu, '')
    .trim().replace(/^(?:一?报名前请重点确认以下事项[（(]基于协议原文[）)][:：.]*|(?:\d+\s*(?:[、·]|\.(?!\d))\s*)+|[，,。.、:：\s·\-]+)+/u, '')
}

function normForDedup(text: string): string {
  return text.replace(/^[（(][^）)]*[）)]\s*/u, '')
    .replace(/\.0|@|[\s，,。.、；;：:！？!?·\-（）()【】]/gu, '')
    .replaceAll('以核实为准', '')
}

function isNearDuplicate(a: string, b: string): boolean {
  const na = normForDedup(a)
  const nb = normForDedup(b)
  if (!na || !nb) return na === nb
  if (na === nb) return true
  if (Math.min(na.length, nb.length) >= 14 && na.slice(0, 14) === nb.slice(0, 14)) return true
  const bigrams = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)))
  const ba = bigrams(na)
  const bb = bigrams(nb)
  let shared = 0
  for (const g of ba) if (bb.has(g)) shared++
  const union = ba.size + bb.size - shared
  return union > 0 && shared / union >= 0.65
}

function extractScoredTranscriptSteps(card: BrainCard, options?: AnalogicalActionOptions): Array<{ line: string; score: number }> {
  if (card.card_type !== 'case_summary' || !card.response || !/(?:^|\n)\s*-\s*\*\*老师\*\*/u.test(card.response)) return []
  const q = options?.query ?? ''
  const ngrams = queryNgrams(q)
  const askAgreement = /协议|实名|人脸|安全|保密/u.test(q)
  const askLeave = /请假|急诊|生病|发烧|医院|顺延|补课|缺席|调期|改期|调课|改到|时间.{0,3}变动|停课|暂停|复课|恢复上课|有效期/u.test(q)
  const askTeacherOrSize = /换老师|带班|试听.*老师|人太多|多少人|人数|顾不过来|大班|二十多人/u.test(q)
  const askTrial = !askTeacherOrSize && !askLeave && /试听|约课|预约|体验课/u.test(q)
  const askValue = !askAgreement && !askLeave
    && (!askTeacherOrSize || /价格|贵|值不值|值得|性价比|便宜/u.test(q))
    && (!q || /价格|贵|值不值|值得|性价比|便宜|课程|教材|班型|阶段|级别|四六级|口语|基础|开口|跟不上|零基础/u.test(q))

  const scored: Array<{ line: string; score: number; index: number }> = []
  let inTeacherBlock = false
  for (const [index, raw] of card.response.split(/\r?\n/u).entries()) {
    const teacher = TEACHER_LINE.exec(raw)
    const subitem = inTeacherBlock && (askLeave || askAgreement) ? TEACHER_SUBITEM.exec(raw) : null
    if (teacher) inTeacherBlock = true
    else if (!subitem) {
      if (/^\s*-\s+/u.test(raw)) inTeacherBlock = false
      continue
    }
    let cleaned = cleanTranscriptBody((teacher ?? subitem)![1]!)
    if (askLeave && /停课与复课/u.test(cleaned)) {
      const m = /(停课与复课[\s\S]*)$/u.exec(cleaned)
      cleaned = (m?.[1] ?? cleaned).trim()
      const cut = cleaned.search(/(?:退费扣费|违约|请清晰回复)/u)
      if (cut > 18) cleaned = cleaned.slice(0, cut).trim()
    }
    if (cleaned.length < 18 || TRANSCRIPT_CHATTER.test(cleaned) || (!askAgreement && /人脸识别/u.test(cleaned))) continue
    if (options?.stripPricingTerms && (PRICING_TERMS.test(cleaned)
      || (!askAgreement && /协议原文|签署合同|先签协议/u.test(cleaned))
      || (!askLeave && /停课|请假规则|履约周期/u.test(cleaned)))) continue
    const redacted = trimTranscriptLine(redactAnalogicalSpecifics(cleaned).replace(/[\r\n]+/gu, ' ').trim()).replace(/[；;]$/u, '。')
    if (redacted.replaceAll('（以核实为准）', '').trim().length < 16) continue
    if ((redacted.match(/（以核实为准）/gu)?.length ?? 0) >= 3) continue
    const domainHits = new Set([
      ...(askValue ? redacted.match(VALUE_SIGNALS) ?? [] : []),
      ...(askTrial ? redacted.match(TRIAL_SIGNALS) ?? [] : []),
      ...(askAgreement ? redacted.match(AGREEMENT_SIGNALS) ?? [] : []),
      ...(askLeave ? redacted.match(LEAVE_SIGNALS) ?? [] : []),
      ...(askTeacherOrSize ? redacted.match(TEACHER_SIZE_SIGNALS) ?? [] : []),
    ]).size * 3
    const qHits = ngrams.filter(gram => redacted.includes(gram)).length * 5
    if (domainHits === 0 && qHits === 0 && (Boolean(q) || /[？?]$/u.test(redacted))) continue
    scored.push({ line: redacted, score: domainHits + qHits + (/[。！？；]$/u.test(redacted) ? 1 : 0), index })
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  const picked: Array<{ line: string; score: number }> = []
  for (const item of scored) {
    if (picked.some(p => isNearDuplicate(p.line, item.line))) continue
    picked.push({ line: item.line, score: item.score })
    if (picked.length >= 3) break
  }
  return picked
}

export function rankCaseDraft(cards: BrainCard[], options?: AnalogicalActionOptions): { steps: string[]; used: BrainCard[] } {
  const pool = cards.flatMap(card => extractScoredTranscriptSteps(card, options).map(item => ({ card, ...item })))
  pool.sort((a, b) => b.score - a.score
    || Number(a.card.title.includes('未报名成功')) - Number(b.card.title.includes('未报名成功')))
  const steps: string[] = []
  const used: BrainCard[] = []
  for (const item of pool) {
    if (steps.some(existing => isNearDuplicate(existing, item.line))) continue
    steps.push(item.line)
    if (!used.includes(item.card)) used.push(item.card)
    if (steps.length >= 3) break
  }
  return { steps, used }
}

export function analogicalActions(card: BrainCard, options?: AnalogicalActionOptions): string[] {
  if (card.card_type === 'case_summary' && card.response && /(?:^|\n)\s*-\s*\*\*老师\*\*/u.test(card.response)) {
    return extractScoredTranscriptSteps(card, options).map(item => item.line)
  }
  const steps = card.steps?.filter(line => line.trim()) ?? []
  const text = card.response && card.response.length > card.statement.length ? card.response : card.statement
  const source = isPrinciple(card) && card.statement.trim() ? [card.statement] : steps.length ? steps : text.split(/[\n。；;]/)
  return [...new Set(source.map(line => redactAnalogicalSpecifics(line).replace(/[\r\n]+/g, ' ').trim().slice(0, 320))
    .filter(line => line.replaceAll('（以核实为准）', '').trim().length > 2
      && !/按截图顺序整理|文字为\s*OCR\s*初稿|文字分辨率不足|对话按原截图顺序连续阅读|原截图左侧标为学生|无法判断消息位置时直接保留正文|部分考试成绩和具体地址等使用占位符|只记录可见文字或类型|同图也出现在/u.test(line)))].slice(0, 3)
}
