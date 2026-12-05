import { quantitativeClaims, redactAnalogicalSpecifics } from './brain-claims.js'
import type { TurnFocus } from './turn-intents.js'

export interface AnalogicalActionOptions {
  query?: string
  scenario?: string
  stripPricingTerms?: boolean
  focus?: TurnFocus
  format?: string
}

export const teacherLine = /^\s*(?:(?:-\s*)?\*\*老师\*\*|老师[:：])\s*(.+)$/u
export const teacherSubitem = /^\s+\d+[、.．]\s*(.+)$/u
const speakerLine = /(?:^|\n)[ \t]*(?:(?:-\s*)?\*\*(?:老师|学生|家长)\*\*|(?:老师|学生|家长)[:：])/u
export const hasTranscript = (text: string | undefined) => Boolean(text && speakerLine.test(text))
const chatOpening = /^(?:(?:然后咱们也(?=可以)|对了|嗯+|哦+|亲爱的|老师(?:跟你|也)讲一下|第三个呢|OK)[，,。！!：:\s]*)+/iu
const chatTail = /(?:哦|哟|哈|呀|对吧|好吧|可以接受吗|[~～]+)([。！？!?]*)$/u
export const chatNoise = /以上是打招呼|你撤回了一条消息|我是教务老师|有什么需要帮忙的吗|随时(?:来)?找老师|老师一直都在/u
export const pureQuestion = /(?:[？?]\s*$|(?:可以吗|好不好|方便吗|吗|呢|吗呀)[。！!]*$)/u
const boundary = /不得|不能|不可|禁止|严禁|不补课|不作核销|不再顺延|仅|只有|如果|除非|若|必须|应当/u
const trialFormAudit = /申请表.{0,26}语音审核|语音审核.{0,26}申请表/u
const brokenStructure = /(?:至|从|于|为|及|或|(?<![达收查找看提做拿领接遇签报学知送听办回])到)\s*(?:[,，。；;、！？!?]|$)/u
const calendar = /(?:\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\d{4}\s*年)|(?:\d{1,2}|正|腊|[一二三四五六七八九十]{1,3})\s*月(?:\s*(?:初|中旬|下旬|上旬|底|末|[\d一二三四五六七八九十]{1,3}\s*[日号])|(?!\s*(?:内|期|的时长)))/u

export function intactCaseSentence(text: string): boolean {
  const normalized = text.normalize('NFKC').trim()
  return !brokenStructure.test(normalized) && !calendar.test(normalized)
}

export function cleanTranscriptBody(raw: string): string {
  return raw.replace(/【学校】\s*出版社/gu, '合作出版社')
    .replace(/【(?:姓名|联系人|图片或表情|表情|引用|学校)】/gu, '').replace(/[*_]/gu, '')
    .replace(/[\r\n\s]+/gu, ' ').replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
    .replace(/\s+(?=[，,。.、；;：:！？!?】])/gu, '').replace(/(?<=[，,。.、；;：:！？!?【])\s+/gu, '')
    .trim().replace(/^(?:一?报名前请重点确认以下事项[（(]基于协议原文[）)][:：.]*|(?:\d+\s*(?:[、·]|\.(?!\d))\s*)+|[，,。.、:：\s·\-]+)+/u, '')
    .replace(chatOpening, '').replace(chatTail, '$1').trim()
}

export function caseAction(line: string) {
  if (!intactCaseSentence(line)) return ''
  const text = redactAnalogicalSpecifics(line)
    .replace(/之日(?:起|算起)\s*（以核实为准）\s*内/gu, '后的适用期限内')
    .replace(/（以核实为准）/gu, '').replace(/^(?:咱们|我们这边)(?:这边|机构)?/u, '')
    .replace(/^(?:那|接下来)?老师(?:帮[你您]|给[你您]|把)?/u, '')
    .replace(/(?:你|您|你们)看一下[，,]?/gu, '').replace(chatTail, '$1').trim()
  return intactCaseSentence(text) && text.length <= 220 ? text : ''
}

/** Separate topics within a message while retaining a condition or exception after a semicolon. */
export function caseFragments(text: string): string[] {
  const sentences = text.match(/[^。！？!?]+[。！？!?]?/gu) ?? []
  return sentences.flatMap(sentence => sentence.length <= 220
    ? sentence.split(/(?<=[；;])(?=\s*(?:若未|如未|如果未|除非))/u)
    : sentence.split(/(?<=[；;])/u))
}

function normForDedup(text: string): string {
  return text.replace(/^[（(][^）)]*[）)]\s*/u, '')
    .replace(/\.0|@|[\s，,。.、；;：:！？!?·\-（）()【】]/gu, '')
    .replaceAll('以核实为准', '')
}

export function isNearDuplicate(a: string, b: string): boolean {
  const na = normForDedup(a)
  const nb = normForDedup(b)
  if (!na || !nb) return na === nb
  const quantities = (line: string) => [...quantitativeClaims(line), ...(line.normalize('NFKC').match(/\p{N}+/gu) ?? [])].join('|')
  if (quantities(a) !== quantities(b)) return false
  if (na === nb) return true
  if (boundary.test(a) || boundary.test(b)) return false
  if (trialFormAudit.test(a) && trialFormAudit.test(b)) return true
  const bigrams = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)))
  const ba = bigrams(na)
  const bb = bigrams(nb)
  let shared = 0
  for (const g of ba) if (bb.has(g)) shared++
  const union = ba.size + bb.size - shared
  const smaller = Math.min(ba.size, bb.size)
  return union > 0 && (shared / union >= 0.65 || (smaller >= 5 && shared / smaller >= 0.62))
}
