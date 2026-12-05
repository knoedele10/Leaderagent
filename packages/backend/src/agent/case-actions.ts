import type { CitationItem } from '@leader/shared'
import type { BrainCard } from '../brain-bridge/index.js'
import { caseHasNoLexicalSupport, caseOverlap, caseTerms, minimumCaseOverlap, needsCaseOverlap } from './case-relevance.js'
import {
  caseAction, caseFragments, chatNoise, cleanTranscriptBody, hasTranscript, intactCaseSentence, isNearDuplicate,
  pureQuestion, teacherLine, teacherSubitem, type AnalogicalActionOptions,
} from './case-text.js'
import { cleanEvidenceLine, isEvidenceMetadataTitle } from './evidence-text.js'
import { focusBonus } from './live-relevance.js'
import { fitsTurnFocus } from './turn-intents.js'
import { detectScenario } from './understand.js'

const transcriptChatter = /腾讯会议|微信扫码|手写姓名|一键完成|申请表截图|点击签署|确认以下事项|请清晰回复|预约.*试听课名额|准时上线|一定准时到课|会议号|拍了拍|生日|健康快乐|打电话|加老师的|发给老师哟|你看完了可以|看完了和老师说|恭喜.{0,4}预约试听课|一定按时到场|帮[你您]约.{0,6}试听课|接下来老师带你预约|成功的秘诀在于/u
const priceRiskTerms = /退费(?!规则处理)|扣除|补偿费|违约|优惠政策|优惠价|优惠后|原价|成交价|当天截止|帮你申请|全款|[￥¥]\s*\d|\b[5-9]\d{3}\b/u
const pricingTerms = /退费(?!规则处理)|扣除|补偿费|违约|优惠政策|优惠价|原价|成交价|报名缴费|支付渠道|当天截止|帮你申请|[￥¥]\s*\d|\b[5-9]\d{3}\b/u
const enrollmentTerms = /全款|缴费|交费|付款|优惠|签署?协议|履约周期|退费|退款|赔付/u
const trialBooking = /(?:试听|体验课).{0,12}(?:预约|约课|确认|流程|排课|申请|审核)|(?:预约|约|报名).{0,8}(?:试听|体验课)|语音审核/u
const bookingAction = /试听|体验课|预约|申请表|语音审核/u
const formalSchedule = /(?:正式班|试听之后|试听后).{0,28}(?:周|排课|上课频率|定时间|排几次)/u
const scheduleAction = /排课|上课频率|上课时间|排班|每周|上课时段|班型时间/u
const asksPayment = /缴费|交费|付款|支付|收款|渠道|官方码|对公|转账|续费/u
const paymentAction = /缴费|交费|付款|支付|收款|官方|对公|转账|协议|合同|到账|续费|渠道/u
const paymentSignals = /官方|支付码|收款码|缴费|支付|对公|转账|到账公司|渠道|安全|实名|电子协议|国际认证|CA/gu
const valueSignals = /课程体系|全面升级|双语教材|教研|三阶递进|教材|师资|教练|五维闭环|闭环|作业|批改|学习方案|精准匹配|基础情况|体系化|培养|成长|优势|保障|级别|阶段|星一|星二|星三|初学者/gu
const trialSignals = /试听|预约|体验课|排课|基础情况|时间|级别|阶段|课程体系/gu
const agreementSignals = /电子协议|国际认证|安全性|保密性|实名|合同|保障/gu
const leaveSignals = /请假|顺延|急诊|医院|诊断|证明|补课|录制|视频|核销|提前|停课|暂停|复课|恢复上课|有效期/gu
const teacherSignals = /体系化|带班老师|差异化|培训|考核|筛选|人数|氛围|照顾|开口|个人魅力|教学模式|教学内容/gu
const asksLeave = /请假|急诊|生病|发烧|医院|顺延|补课|缺席|调期|改期|调课|改到|时间.{0,3}变动|停课|暂停|复课|恢复上课|有效期/u
const asksAgreement = /协议|实名|人脸|安全|保密/u

type RatedAction = { line: string; hits: number; score: number }

function projectOverview(line: string, options?: AnalogicalActionOptions): string[] {
  if (!options?.stripPricingTerms) return [line]
  const query = options.query ?? ''
  const paymentOrAgreement = (asksPayment.test(query) || asksAgreement.test(query)) && !/全款|分期/u.test(query)
  const sensitive = /全款|分期/u.test(query) ? /退费(?!规则处理)|扣除|补偿费|违约|帮你申请|[￥¥]\s*\d|\b[5-9]\d{3}\b/u
    : paymentOrAgreement ? priceRiskTerms : /请假|顺延|恢复上课|补课/u.test(query) ? pricingTerms : enrollmentTerms
  let actions = [line]
  if (sensitive.test(line)) {
    actions = line.split(/[；;。]/u).map(part => {
      if (!sensitive.test(part)) return part
      return part.split(/[，,]/u).filter(clause => !sensitive.test(clause)).join('，')
    }).filter(part => part.trim().length >= 6).map(part => /[。！？]$/u.test(part) ? part : `${part}。`)
  }
  return actions.filter(action => scopedEvidence(action, options))
}

function scopedEvidence(line: string, options?: AnalogicalActionOptions) {
  const query = options?.query ?? ''
  if (!options?.stripPricingTerms) return true
  if (formalSchedule.test(query)) return scheduleAction.test(line) && !/预约试听|申请表|语音审核|补课|请假/u.test(line)
  if (!asksLeave.test(query) && trialBooking.test(query) && !/转正式班|正式报名|后.{0,5}(?:报名|成交|转化)/u.test(query)) {
    return bookingAction.test(line)
      && (options.format === 'offline' || !/前台|到场|教室|姓名牌|现场签到/u.test(line))
  }
  if ((options?.scenario === 'payment' || asksPayment.test(query)) && !trialBooking.test(query) && !asksLeave.test(query)) {
    return paymentAction.test(line)
  }
  return true
}

function overviewActions(card: BrainCard, terms: ReadonlySet<string>, options?: AnalogicalActionOptions): RatedAction[] {
  const lines = card.steps?.length ? card.steps : [card.statement]
  return lines.flatMap(line => line.split(/\r?\n/u)).map(line => cleanEvidenceLine(line, true)).filter(Boolean)
    .flatMap(line => projectOverview(line, options)).map(caseAction)
    .filter(line => line.length >= 6 && !pureQuestion.test(line) && fitsTurnFocus(options?.focus, line))
    .map(line => {
      const hits = caseOverlap(terms, line)
      return { line, hits, score: hits * 5 }
    })
}

function responsePassages(response: string, transcript: boolean, query: string, segment: boolean): string[] {
  const passages: string[] = []
  let inTeacherBlock = false
  for (const line of response.split(/\r?\n/u)) {
    const teacher = transcript ? teacherLine.exec(line) : null
    const subitem = inTeacherBlock ? teacherSubitem.exec(line) : null
    if (teacher) inTeacherBlock = true
    else if (hasTranscript(line) || (!segment && /^\s*-\s+/u.test(line))) inTeacherBlock = false
    const raw = transcript ? (teacher ?? subitem)?.[1] ?? (segment && inTeacherBlock ? line : '') : line
    if (!raw) continue
    let cleaned = cleanTranscriptBody(cleanEvidenceLine(raw, true))
    if (asksLeave.test(query) && /停课与复课/u.test(cleaned)) {
      cleaned = cleaned.slice(cleaned.indexOf('停课与复课'))
      const cut = cleaned.search(/(?:退费扣费|违约|请清晰回复)/u)
      if (cut > 18) cleaned = cleaned.slice(0, cut).trim()
    }
    passages.push(...(segment || cleaned.length > 220 ? caseFragments(cleaned) : [cleaned]))
  }
  return passages
}

function detailActions(card: BrainCard, terms: ReadonlySet<string>, transcript: boolean,
  options?: AnalogicalActionOptions): RatedAction[] {
  const q = options?.query ?? ''
  const agreement = asksAgreement.test(q), leave = asksLeave.test(q), payment = asksPayment.test(q)
  const teacher = /换老师|带班|试听.*老师|人太多|多少人|人数|顾不过来|大班|二十多人/u.test(q)
  const trial = !teacher && !leave && /试听|约课|预约|体验课/u.test(q)
  const value = !agreement && !leave && (!teacher || /价格|贵|值不值|值得|性价比|便宜/u.test(q))
    && (!q || /价格|贵|值不值|值得|性价比|便宜|课程|教材|班型|阶段|级别|四六级|口语|基础|开口|跟不上|零基础/u.test(q))
  const signals = [value && valueSignals, trial && trialSignals, agreement && agreementSignals,
    payment && paymentSignals, leave && leaveSignals, teacher && teacherSignals]

  return responsePassages(card.response ?? '', transcript, q, card.case_distilled === true || !transcript).flatMap(cleaned => {
    if (cleaned.length < 8 || chatNoise.test(cleaned) || pureQuestion.test(cleaned)
      || (!agreement && /人脸识别/u.test(cleaned))) return []
    if (/^(?:嗯+|哦+|好的|好呀|哈+|对呀|是的|可以呀)/u.test(cleaned)
      && !/(?:需要|须|规定|如果|流程|材料|提前|不得|必须|应当|可以(?:申请|安排))/u.test(cleaned)) return []
    if (options?.stripPricingTerms && ((payment || agreement ? priceRiskTerms : pricingTerms).test(cleaned)
      || (!agreement && !payment && /协议原文|签署合同|先签协议/u.test(cleaned))
      || (!leave && /停课|请假规则|履约周期/u.test(cleaned)))) return []
    const line = caseAction(cleaned).replace(/[；;]$/u, '。')
    if (line.length < (card.case_distilled || !transcript ? 8 : 14) || !fitsTurnFocus(options?.focus, line)
      || !scopedEvidence(line, options)) return []
    const hits = caseOverlap(terms, line)
    if (transcriptChatter.test(cleaned) && !(card.case_distilled && hits >= 3 && !/会议号|微信扫码|打电话/u.test(cleaned))) return []
    const domain = new Set(signals.flatMap(signal => signal ? line.match(signal) ?? [] : [])).size
    if (q && hits === 0 && domain === 0) return []
    return [{ line, hits, score: hits * 5 + domain * 3 + (/[。！？；]$/u.test(line) ? 1 : 0) + focusBonus(options?.focus, line) }]
  }).sort((a, b) => b.score - a.score)
}

function caseChoices(card: BrainCard, terms: ReadonlySet<string>, options?: AnalogicalActionOptions) {
  const transcript = hasTranscript(card.response)
  const minimum = needsCaseOverlap(card, terms, options?.scenario) ? minimumCaseOverlap(terms) : 0
  const overview = (!transcript || card.case_distilled ? overviewActions(card, terms, options) : [])
    .filter(action => action.hits >= minimum)
  const details = detailActions(card, terms, transcript, options).filter(action => action.hits >= minimum)
  const bestOverview = Math.max(0, ...overview.map(action => action.hits))
  const better = options?.query ? details.filter(action => action.hits >= bestOverview + 2) : []
  if (better.length) return { items: better, fallback: overview.filter(action => action.hits > 0),
    detail: true, limitedFallback: card.case_distilled === true }
  if (overview.length) return { items: overview, fallback: [], detail: false, limitedFallback: false }
  return { items: details, fallback: [], detail: true, limitedFallback: card.case_distilled === true }
}

export function rankCaseDraft(cards: BrainCard[], options?: AnalogicalActionOptions) {
  const terms = caseTerms(options?.query ?? '')
  const scenario = options && 'scenario' in options ? options.scenario : detectScenario(options?.query ?? '')
  const context = { ...options, scenario }
  const choices = cards.filter(card => card.card_type === 'case_summary' && !isEvidenceMetadataTitle(card.title)
    && !caseHasNoLexicalSupport(card, terms, scenario)).map(card => ({ card, ...caseChoices(card, terms, context) }))
  const pool = choices.flatMap(choice => choice.items.map(item => ({ choice, ...item })))
  if (choices.some(choice => choice.detail) || (choices.length > 1 && pool.some(item => item.hits > 0))) pool.sort((a, b) => b.score - a.score
    || Number(a.choice.card.title.includes('未报名成功')) - Number(b.choice.card.title.includes('未报名成功')))
  const strongestDetail = pool.reduce((best, item) => item.choice.limitedFallback ? Math.max(best, item.hits) : best, 0)
  const detailFloor = Math.ceil(strongestDetail * 0.4)
  const used: BrainCard[] = []
  const steps: string[] = []
  const synthesisSteps: string[] = []
  for (const { choice, hits, line } of pool) {
    if (hits < detailFloor) continue
    if (synthesisSteps.some(prior => isNearDuplicate(prior, line))) continue
    synthesisSteps.push(line)
    if (!used.includes(choice.card)) used.push(choice.card)
    for (const fallback of choice.limitedFallback ? choice.fallback.map(action => action.line) : [line]) {
      if (steps.length < 3 && !steps.some(prior => isNearDuplicate(prior, fallback))) steps.push(fallback)
    }
    if (synthesisSteps.length >= 3) break
  }
  return { steps, used, synthesisSteps }
}

/** The citation identifier and authorized original preview stay on the evidence channel. */
export function caseCitationSteps(item: CitationItem, options: AnalogicalActionOptions): string[] | undefined {
  if (item.kind === 'policy' || (item.kind !== 'case' && !hasTranscript(item.snippet))) return undefined
  const text = item.snippet ?? ''
  if (hasTranscript(text)) return rankCaseDraft([{ id: item.citationId, title: item.title, card_type: 'case_summary',
    statement: '', response: text, tags: { visibility: item.visibility } }], options).steps
  if (/^(?:\s*\*)?[^\n]*\d{1,2}[:：]\d{2}/mu.test(text) || chatNoise.test(text)
    || (text.includes('\n') && /(?:聊天|对话).{0,8}转录/u.test(item.title))) return []
  const lines = text.split(/\n/u).flatMap(line => caseFragments(cleanTranscriptBody(cleanEvidenceLine(line, true))))
  return lines.filter((line, index) => line.length >= 14 && line.length <= 220 && !pureQuestion.test(line) && intactCaseSentence(line)
    && fitsTurnFocus(options.focus, line) && !lines.slice(0, index).some(prior => isNearDuplicate(prior, line))).slice(0, 3)
}
