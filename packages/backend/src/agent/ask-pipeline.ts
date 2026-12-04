import { randomUUID } from 'node:crypto'
import type { KnowledgeDecisionTrace, RunAnswer, TracePhase, TurnRole } from '@leader/shared'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgeConditions, KnowledgePort, KnowledgeRetrieveResult, ViewerContext } from '../knowledge-adapter/port.js'
import { replyToSocialTurn } from './ask-conversation.js'
import { emitChunkedText } from './ask-draft.js'
import { answerWithBrain, MAX_BRAIN_CLARIFY_ROUNDS } from './brain-answer.js'
import { executeLegacyAsk } from './ask-legacy.js'
import { getBusinessRecordId, lookupBusinessRecord, type BusinessRecordPort } from './business-records.js'
import type { ModelGateway } from './model-gateway.js'
import { analyzeTurn, isSameTaskFollowUp, isTopicReset } from './understand.js'

export interface AskPipelineInput {
  viewer: ViewerContext
  prompt: string
  historyTurns?: Array<{ role: TurnRole; content: string }>
  previousConditions?: KnowledgeConditions
  previousClarifyRounds?: number
  modelId?: string
  answerStyle?: 'brief' | 'steps'
  knowledge: KnowledgePort
  businessRecords?: BusinessRecordPort
  gateway: ModelGateway
  brain?: BrainBridge
  signal?: AbortSignal
  onTrace: (phase: TracePhase, knowledge?: KnowledgeDecisionTrace) => void | Promise<void>
  onDelta: (chunk: string) => void | Promise<void>
}

export interface AskPipelineOutput {
  answer: RunAnswer
  finalText: string
  nextConditions: KnowledgeConditions
  nextClarifyRounds: number
}

export const MAX_CLARIFY_ROUNDS = MAX_BRAIN_CLARIFY_ROUNDS

export async function executeAskPipeline(input: AskPipelineInput): Promise<AskPipelineOutput> {
  const ensureNotAborted = () => {
    if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  }

  const currentQuestion = input.prompt.trim()
  const prior = input.previousConditions
  const continuing = isSameTaskFollowUp(currentQuestion, prior)
  const carriedRounds = continuing || (!prior?.pendingQuestion && !prior?.activeQuestion)
  const activeClarifyRounds = carriedRounds ? (input.previousClarifyRounds ?? 0) : 0
  const relatedQuestion = continuing ? (prior?.pendingQuestion ?? prior?.activeQuestion) : undefined
  const effectiveQuery = relatedQuestion && !currentQuestion.includes(relatedQuestion)
    ? `${relatedQuestion.slice(0, 240)}\n补充背景：${currentQuestion}`
    : currentQuestion

  ensureNotAborted()
  await input.onTrace('understanding')
  const understanding = analyzeTurn({ prompt: currentQuestion, previousConditions: prior })

  ensureNotAborted()
  await input.onTrace('retrieving')
  if (understanding.socialIntent) return replyToSocialTurn(input, understanding.socialIntent)
  if (understanding.isContextlessOpening) {
    const keepPending = Boolean(prior?.pendingQuestion && !isTopicReset(currentQuestion))
    const conclusion = keepPending ? '刚才那件事还差一点信息，你可以接着补充。' : '你想问的是什么事？'
    const answer: RunAnswer = { id: `ans_${randomUUID()}`, kind: 'needs_more_info', conclusion, steps: [],
      confidence: 'low', citations: [], riskFlags: [], pendingLeaderConfirm: false }
    await input.onTrace('gating')
    await input.onTrace('composing')
    await emitChunkedText(conclusion, input.onDelta, input.signal)
    // An aside doesn't consume or clear a pending clarification, unless the user explicitly changes topic.
    return { answer, finalText: conclusion, nextConditions: keepPending ? { ...prior } : {},
      nextClarifyRounds: keepPending ? input.previousClarifyRounds ?? 0 : 0 }
  }
  const retrievalStart = performance.now()
  const realtimeKind = understanding.realtimeKind
  const recordId = realtimeKind && getBusinessRecordId(currentQuestion, realtimeKind)
  const verifiedRecord = input.businessRecords && realtimeKind && recordId
    ? await lookupBusinessRecord(input.businessRecords, {
        viewer: input.viewer,
        kind: realtimeKind,
        recordId,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : undefined
  const needsRefundTask = understanding.scenario === 'refund' && understanding.purpose === 'policy'
    && !understanding.task
    && /^(?:(?:家长|学员).{0,4})?(?:退款|退费)[，,\s]*(?:怎么办|怎么处理|怎么弄)?[？?。]*$/.test(currentQuestion)

  let retrieval: KnowledgeRetrieveResult
  if (needsRefundTask || understanding.intent === 'realtime_record') {
    retrieval = { citations: [], documents: [], memories: [], matchStatus: 'no_match' }
  } else {
    const conditions = { ...understanding.conditions }
    delete conditions.pendingQuestion
    delete conditions.activeQuestion
    const purpose = input.brain?.enabled && !understanding.requiresOfficialPolicy && understanding.purpose === 'policy'
      ? 'mixed' : understanding.purpose
    const [evidence, brain] = await Promise.all([
      input.knowledge.retrieve({
        viewer: input.viewer.role === 'admin' ? { ...input.viewer, role: 'employee' } : input.viewer,
        query: effectiveQuery,
        conditions,
        purpose,
        ...(understanding.scenario ? { scenario: understanding.scenario } : {}),
        ...(understanding.task ? { task: understanding.task } : {}),
      }),
      input.brain?.enabled ? input.brain.query({
        query: effectiveQuery,
        viewerRole: input.viewer.role === 'leader' ? 'leader' : 'employee',
        signal: input.signal,
        conditions: Object.fromEntries(Object.entries(conditions)
          .filter((pair): pair is [string, string] => typeof pair[1] === 'string')),
      }).catch(() => undefined) : undefined,
    ])
    ensureNotAborted()
    const retrievalMs = Math.round((performance.now() - retrievalStart) * 100) / 100
    if (brain?.ok) {
      return answerWithBrain({
        run: input, brain: brain.value, knowledge: evidence, understanding,
        query: effectiveQuery, relatedQuestion, rounds: activeClarifyRounds, retrievalMs,
      })
    }
    retrieval = evidence
  }

  return executeLegacyAsk({
    input, understanding, retrieval, effectiveQuery, currentQuestion, relatedQuestion,
    activeClarifyRounds, needsRefundTask, verifiedRecord, recordId, retrievalStart, ensureNotAborted,
  })
}
