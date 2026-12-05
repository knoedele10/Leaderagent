import type { BrainCard } from '../brain-bridge/index.js'
import { intactCaseSentence, isNearDuplicate } from './case-text.js'
import { quantitativeClaims } from './brain-claims.js'
import { hasSlot, passesReplyGate, validCloudField } from './brain-reply-gates.js'
import { redactCloudQuestion } from './cloud-question.js'
import { extractJsonObject } from './model-codec.js'
import { isOffTopicReply, type TurnFocus } from './turn-intents.js'

const blocked = /\b(?:CASE|RULE|FACT|FW|STYLE|SKILL|LOCAL|SELF-ARCH)-[\w-]+|document:|以核实为准|(?:老师|家长|学生)\s*[:：]|亲爱的|咱们这边|呀[。！!？?]?$|哈[。！!？?]?$/iu
const timeNumberClaims = /\p{N}+(?:\.\p{N}+)*|(?:星期|周)[一二三四五六日天]|今天|明天|后天|当天|次日|(?:上|下|本)(?:周|月|学期)|(?:上午|中午|下午|晚上|早上|白天)/gu
const commitmentClaims = /保证|承诺|担保|赠送|免除|包过|保过|考过|必过|免费|全额退|立即到账|自动退款|全款|优惠|打折|减免|赔付|违约金/gu
const outcomeGuarantee = /保证.{0,4}(?:考过|通过|学会|提分|效果|达标|到账|退费|退款)/u
const paymentTerms = /付款|缴费|交费|支付|学费|收款码|支付码|对公|转账/u
const prohibition = /(?:不得|不能|不可(?:以)?|禁止|严禁|不准|不要|切勿|不应|不作|不予|不补课|不核销|不再顺延)([^，,。；;、！？!?]*)/gu
const clause = /[^，,。；;、！？!?]+/gu
const riskyCaseAction = /(?:退款|退费|返现|赠课|赠送|打折|优惠|个人账户|私下转账|代付款|保过|违约金|赔付|免审批)/u
const framing = /^(?:这类情况可以参考以下|以下(?:是|为)(?:公开)?案例|可以参考以下|参考以下公开案例)/u

function claims(value: string): Set<string> {
  const text = value.normalize('NFKC').replace(/\s/gu, '')
  return new Set([
    ...quantitativeClaims(text),
    ...text.match(timeNumberClaims) ?? [],
    ...text.match(commitmentClaims) ?? [],
    ...(outcomeGuarantee.test(text) ? ['__outcome_guarantee__'] : []),
    ...(paymentTerms.test(text) ? ['__payment__'] : []),
  ])
}

function preservesBoundaries(source: string, generated: string) {
  const limits = [...source.matchAll(prohibition)]
  return limits.every(([original, action]) => generated.includes(original)
    || [...generated.matchAll(prohibition)].some(([next, nextAction]) =>
      (action && nextAction?.includes(action)) || next.includes(original)))
}

export function caseSynthesisSteps(cards: BrainCard[], steps: string[]): string[] | undefined {
  if (!cards.length || cards.some(card => !card.id.startsWith('CASE-') || card.card_type !== 'case_summary'
    || card.tags.visibility !== 'public' || !card.kb_citation_ids?.length)) return undefined
  return steps.length && steps.every(step => validCloudField(step) && !hasSlot(step) && !blocked.test(step) && intactCaseSentence(step)
    && !riskyCaseAction.test(step.replace(/(?:按|依照|依据)(?:现行)?退费规则处理/gu, ''))
    && passesReplyGate(step, new Set(quantitativeClaims(step.normalize('NFKC'))))
    && redactCloudQuestion(step) === step.normalize('NFKC').trim()) ? steps : undefined
}

export function acceptSynthesizedCase(raw: string, original: string[],
  focus?: TurnFocus): { conclusion: string; steps: string[] } | undefined {
  if (raw.length > 1800) return undefined
  const result = extractJsonObject<{ conclusion?: unknown; steps?: unknown }>(raw)
  if (!result || Object.keys(result).length !== 2 || !Array.isArray(result.steps)
    || result.steps.length < 1 || result.steps.length > 3) return undefined
  const source = original.join('\n').normalize('NFKC')
  const allowed = claims(source)
  const allowedQuantities = new Set(quantitativeClaims(source))
  const inspect = (entry: unknown, max: number) => {
    if (typeof entry !== 'string') return undefined
    const text = entry.trim()
    return [...text].length >= 6 && [...text].length <= max && validCloudField(text) && intactCaseSentence(text)
      && !hasSlot(text) && !blocked.test(text) && !isOffTopicReply(focus, text) && passesReplyGate(text, allowedQuantities)
      && [...claims(text)].every(claim => allowed.has(claim)) ? text : undefined
  }
  const conclusion = inspect(result.conclusion, 100)
  if (!conclusion || framing.test(conclusion) || /[。！？!?].+/u.test(conclusion)) return undefined
  const steps: string[] = []
  for (const entry of result.steps) {
    const step = inspect(entry, 220)
    if (!step) return undefined
    if (steps.some(prior => isNearDuplicate(prior, step))) continue
    steps.push(step)
  }
  const generated = [conclusion, ...steps].join('。').normalize('NFKC')
  // Existing mandatory conditions are kept verbatim when the model cannot safely paraphrase them.
  const required = (source.replaceAll('\n', '。').match(clause) ?? [])
    .filter(part => /只有|仅限|除非|必须|前提是|方可|以[^，。；]{0,25}书面[^，。；]{0,20}为准/u.test(part)
      || /^(?:若未|如未|如果未)/u.test(part.trim()))
  return required.every(part => generated.includes(part.trim().replace(/^(?:如果|若|如)(?=未)/u, '')))
    && preservesBoundaries(source.replaceAll('\n', '。'), generated)
    ? { conclusion, steps } : undefined
}
