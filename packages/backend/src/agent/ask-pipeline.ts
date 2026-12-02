import type { RunAnswer, TracePhase, TurnRole } from '@leader/shared'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgeConditions, KnowledgePort, KnowledgeRetrieveResult, ViewerContext } from '../knowledge-adapter/port.js'
import { answerWithBrain, MAX_BRAIN_CLARIFY_ROUNDS } from './brain-answer.js'
import { executeLegacyAsk } from './ask-legacy.js'
import type { ModelGateway } from './model-gateway.js'
import { analyzeTurn, isTopicReset } from './understand.js'

export interface AskPipelineInput {
  viewer: ViewerContext
  prompt: string
  historyTurns?: Array<{ role: TurnRole; content: string }>
  previousConditions?: KnowledgeConditions
  previousClarifyRounds?: number
  modelId?: string
  knowledge: KnowledgePort
  gateway: ModelGateway
  brain?: BrainBridge
  signal?: AbortSignal
  onTrace: (phase: TracePhase) => void | Promise<void>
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
    if (input.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
  }

  const topicReset = isTopicReset(input.prompt)
  const activeClarifyRounds = topicReset ? 0 : (input.previousClarifyRounds ?? 0)
  const priorPendingQuestion = topicReset ? undefined : input.previousConditions?.pendingQuestion
  const isResumingClarification = activeClarifyRounds > 0 && Boolean(priorPendingQuestion)

  const effectiveQuery =
    isResumingClarification && priorPendingQuestion && !input.prompt.includes(priorPendingQuestion)
      ? `${priorPendingQuestion}\n补充背景：${input.prompt.trim()}`
      : input.prompt.trim()

  // 1. understanding
  ensureNotAborted()
  await input.onTrace('understanding')
  const mergedUnderstanding = analyzeTurn({
    prompt: effectiveQuery,
    ...(input.previousConditions ? { previousConditions: input.previousConditions } : {}),
  })
  let understanding = mergedUnderstanding
  if (isResumingClarification) {
    const currentTurnUnderstanding = analyzeTurn({ prompt: input.prompt.trim() })
    understanding = {
      ...mergedUnderstanding,
      conditions: {
        ...mergedUnderstanding.conditions,
        ...(currentTurnUnderstanding.conditions.campus
          ? { campus: currentTurnUnderstanding.conditions.campus }
          : {}),
        ...(currentTurnUnderstanding.conditions.format
          ? { format: currentTurnUnderstanding.conditions.format }
          : {}),
      },
    }
  }

  // 2. retrieving
  ensureNotAborted()
  await input.onTrace('retrieving')
  let retrieval: KnowledgeRetrieveResult
  if (understanding.intent === 'social' || understanding.intent === 'realtime_record') {
    retrieval = { citations: [], documents: [], memories: [], matchStatus: 'no_match' }
  } else {
    const conditions = { ...understanding.conditions }
    delete conditions.pendingQuestion
    const purpose = input.brain?.enabled && !understanding.requiresOfficialPolicy && understanding.purpose === 'policy'
      ? 'mixed' : understanding.purpose
    const [evidence, brain] = await Promise.all([
      input.knowledge.retrieve({ viewer: input.viewer.role === 'admin' ? { ...input.viewer, role: 'employee' } : input.viewer,
        query: effectiveQuery, conditions, purpose }),
      input.brain?.enabled ? input.brain.query({ query: effectiveQuery,
        viewerRole: input.viewer.role === 'leader' ? 'leader' : 'employee', signal: input.signal,
        conditions: Object.fromEntries(Object.entries(conditions).filter((pair): pair is [string, string] =>
          typeof pair[1] === 'string')) }).catch(() => undefined) : undefined,
    ])
    ensureNotAborted()
    if (brain?.ok) return answerWithBrain({ run: input, brain: brain.value, knowledge: evidence, understanding,
      query: effectiveQuery, rounds: activeClarifyRounds })
    retrieval = evidence
  }

  return executeLegacyAsk(input, understanding, retrieval, effectiveQuery, activeClarifyRounds, ensureNotAborted)
}
