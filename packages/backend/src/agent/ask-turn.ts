import type { RunAnswer } from '@leader/shared'
import type { KnowledgeConditions } from '../knowledge-adapter/port.js'
import { offeredCampusNames } from './ask-clarify.js'
import { getBusinessRecordId } from './business-records.js'
import { isConfusionPrompt } from './turn-intents.js'
import { analyzeTurnContext, hasPriorTask, resolveTurnContext } from './understand.js'

export const MAX_CLARIFY_ROUNDS = 5
export type AskRoute = 'social' | 'contextless' | 'realtime' | 'knowledge'

const STRUCTURED_KEYS = ['campus', 'format', 'courseType', 'learnerGroup', 'refundStage'] as const

/** One decision is shared by retrieval, both answer paths, and turn replay. */
export function decideAskTurn(input: { prompt: string; previousConditions?: KnowledgeConditions; previousClarifyRounds?: number }) {
  const context = resolveTurnContext(input)
  const understanding = analyzeTurnContext(context)
  const { prompt: currentQuestion, question: relatedQuestion, continuing, explicitReset } = context
  const prior = input.previousConditions
  const previousRounds = input.previousClarifyRounds ?? 0
  const activeClarifyRounds = continuing || (!prior?.pendingQuestion && !prior?.activeQuestion) ? previousRounds : 0
  const confusion = isConfusionPrompt(currentQuestion)
  const keepPending = Boolean(prior?.pendingQuestion && !explicitReset && hasPriorTask(prior))
  const effectiveQuery = confusion ? (keepPending ? prior?.pendingQuestion ?? '' : '')
    : relatedQuestion && !currentQuestion.includes(relatedQuestion)
      ? `${relatedQuestion.slice(0, 480)}\n补充背景：${currentQuestion}` : currentQuestion
  const route: AskRoute = understanding.socialIntent ? 'social' : (confusion || understanding.isContextlessOpening) ? 'contextless'
    : understanding.realtimeKind ? 'realtime' : 'knowledge'
  const recordId = understanding.realtimeKind ? getBusinessRecordId(currentQuestion, understanding.realtimeKind) : undefined
  const refined = continuing && STRUCTURED_KEYS.some(key => Boolean(understanding.conditions[key]) && !prior?.[key])
  const retrievalConditions = Object.fromEntries(Object.entries(understanding.conditions)
    .filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[0] !== 'pendingQuestion' && pair[0] !== 'activeQuestion'))
  return { currentQuestion, relatedQuestion, effectiveQuery, retrievalConditions, activeClarifyRounds, continuing,
    prior, previousRounds, keepPending, confusion, understanding, route, recordId, refined }
}

export type AskTurnDecision = ReturnType<typeof decideAskTurn>

export function advanceAskTurn(turn: AskTurnDecision, kind: RunAnswer['kind'], clarifications?: RunAnswer['clarifications']): {
  nextConditions: KnowledgeConditions; nextClarifyRounds: number
} {
  // An aside must not consume a pending clarification. A private learner lookup never becomes reusable background.
  if ((turn.route === 'social' && hasPriorTask(turn.prior)) || (turn.route === 'contextless' && turn.keepPending)) {
    return { nextConditions: { ...turn.prior }, nextClarifyRounds: turn.previousRounds }
  }
  if (turn.route === 'social' || turn.route === 'contextless' || turn.understanding.realtimeKind === 'learner_record') {
    return { nextConditions: {}, nextClarifyRounds: 0 }
  }
  const conditions = { ...turn.understanding.conditions }
  if (turn.route === 'realtime' && turn.recordId) return { nextConditions: conditions, nextClarifyRounds: 0 }
  conditions.activeQuestion = (turn.relatedQuestion ?? turn.currentQuestion).slice(0, 400)
  if (kind === 'needs_more_info') {
    conditions.pendingQuestion = turn.effectiveQuery.slice(-1200)
    const campuses = offeredCampusNames(clarifications)
    if (campuses.length) conditions.offeredCampuses = campuses.join('\n')
  }
  return { nextConditions: conditions, nextClarifyRounds: kind === 'needs_more_info' ? turn.activeClarifyRounds + 1 : 0 }
}
