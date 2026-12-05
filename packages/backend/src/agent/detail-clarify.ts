import type { TurnRole } from '@leader/shared'
import { MAX_CLARIFY_ROUNDS } from './ask-turn.js'
import { hasSubstantiveHistory, type UnderstandResult } from './understand.js'

export const MAX_DETAIL_CLARIFY_ROUNDS = 3

const DIRECT_TALK_TRACK_CMD = /话术|怎么开头|怎么开口|怎么起头|教我怎么|教我说|比如说|举个例子|给个例子|示范一下|探.{0,3}态度|直接(?:给|说|教|答)|别问了/u
const COMPLIANCE_DIRECT_QUERY = /行不行|行吗|可以吗|能不能|能批吗|能答应吗|合规吗|安全吗|怎么查|步骤是什么|有哪些|是什么|什么原则|如何归档|要交什么/u
const HAS_CONCRETE_DETAIL = /因为|由于|具体(?:说的是|情况是)|比如|说(?:了|的是)|别家|同行|一对一|成班|徐汇|浦东|海淀|滨江|天河|线上|线下|开课前|开课后|已开课|未开课|上了.{0,4}[节次]|住院|生病|离职|老学员|转介绍|周[一二三四五六日天]|周末|语音审核|申请表|听不懂|零基础|时间冲突|私下|个人微信|保过|包过|500|年终奖|五险一金|刚交完费|全额退|不敢(?:报名|试听|下单)/u
const BRIEF_VAGUE_BUSINESS = /怎么办|怎么弄|怎么处理|咋办|咋处理|怎么安抚|怎么回|怎么跟进|不满意|生气|投诉|反悔|不想上了|不学了|要退[费课款]|想退[费课款]|换老师|卡住/u

export interface DetailClarifyInput {
  prompt: string
  understanding: UnderstandResult
  rounds: number
  canUseModel: boolean
  continuing: boolean
  hasPendingQuestion: boolean
  refined: boolean
  underspecified: boolean
  conflict: boolean
  highRisk: boolean
  specificUnmatched: boolean
  hasDirectAnswer: boolean
  allowAnalogy: boolean
  provisionalCount: number
  historyTurns?: Array<{ role: TurnRole; content: string }>
}

export interface DetailClarifyDecision {
  needClarify: boolean
  clarifying: boolean
  allowReadyDecision: boolean
}

export function evaluateDetailClarify(params: DetailClarifyInput): DetailClarifyDecision {
  const trimmed = params.prompt.trim()
  const len = [...trimmed].length
  const explicitDirect = DIRECT_TALK_TRACK_CMD.test(trimmed) || COMPLIANCE_DIRECT_QUERY.test(trimmed)
  const vagueRefund = params.canUseModel
    && params.understanding.scenario === 'refund'
    && !params.understanding.riskFlags.includes('external_commitment')
    && len <= 22
    && /怎么办|怎么处理|怎么回|咋办|咋回/u.test(trimmed)
    && !HAS_CONCRETE_DETAIL.test(trimmed)
  const effectiveHighRisk = params.highRisk && !vagueRefund
  const briefVagueBusiness = params.canUseModel
    && !params.understanding.requiresOfficialPolicy
    && !explicitDirect
    && !HAS_CONCRETE_DETAIL.test(trimmed)
    && len <= 22
    && BRIEF_VAGUE_BUSINESS.test(trimmed)
  const activeFollowUp = params.canUseModel
    && params.rounds >= 1
    && params.rounds < MAX_DETAIL_CLARIFY_ROUNDS
    && params.continuing
    && params.hasPendingQuestion
    && !explicitDirect
    && !params.understanding.requiresOfficialPolicy
    && !(params.refined && len >= 12)
    && !(HAS_CONCRETE_DETAIL.test(trimmed) && len >= 16)
  const stopTaiChi = params.canUseModel && (
    (hasSubstantiveHistory(params.historyTurns) && !params.hasPendingQuestion)
    || explicitDirect
    || params.rounds >= MAX_DETAIL_CLARIFY_ROUNDS
  )
  const briefNoMatch = !params.canUseModel
    && !params.understanding.requiresOfficialPolicy
    && !params.hasDirectAnswer
    && !params.allowAnalogy
    && params.provisionalCount === 0
    && !/[a-z0-9]{2,}|[吗么？?]|哪些|什么|步骤/iu.test(trimmed)
    && len <= 12
  const needClarify = !params.conflict
    && !effectiveHighRisk
    && !params.specificUnmatched
    && !stopTaiChi
    && (params.underspecified || briefNoMatch || briefVagueBusiness || activeFollowUp)
  const maxRounds = params.canUseModel ? MAX_DETAIL_CLARIFY_ROUNDS : MAX_CLARIFY_ROUNDS
  const clarifying = needClarify && params.rounds < maxRounds
  const allowReadyDecision = params.canUseModel && params.rounds >= 1 && params.continuing && params.hasPendingQuestion
  return { needClarify, clarifying, allowReadyDecision }
}

export function buildClarifyDialogue(
  historyTurns: Array<{ role: TurnRole; content: string }> | undefined,
  rounds: number,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (rounds < 1 || !historyTurns?.length) return []
  return historyTurns.slice(-Math.min(rounds * 2, 6)).map(turn => ({
    role: turn.role === 'twin' ? 'assistant' as const : 'user' as const,
    content: turn.content,
  }))
}
