import { randomUUID } from 'node:crypto'
import type { KnowledgeDecisionTrace, RunAnswer, TracePhase, TurnRole } from '@leader/shared'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgeConditions, KnowledgePort, KnowledgeRetrieveResult, ViewerContext } from '../knowledge-adapter/port.js'
import { replyToSocialTurn } from './ask-conversation.js'
import { emitChunkedText } from './ask-draft.js'
import { answerWithBrain } from './brain-answer.js'
import { executeLegacyAsk } from './ask-legacy.js'
import { lookupBusinessRecord, type BusinessRecordPort } from './business-records.js'
import type { ModelGateway } from './model-gateway.js'
import { advanceAskTurn, decideAskTurn } from './ask-turn.js'
export { MAX_CLARIFY_ROUNDS } from './ask-turn.js'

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

export type AskTurnReply = Pick<AskPipelineOutput, 'answer' | 'finalText'>

export async function executeAskPipeline(input: AskPipelineInput): Promise<AskPipelineOutput> {
  const ensureNotAborted = () => {
    if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  }

  ensureNotAborted()
  await input.onTrace('understanding')
  const turn = decideAskTurn(input)
  const { understanding, route, keepPending, effectiveQuery, recordId, retrievalConditions } = turn
  const run = turn.currentQuestion === input.prompt ? input : { ...input, prompt: turn.currentQuestion }
  const finish = (reply: AskTurnReply): AskPipelineOutput => ({ ...reply,
    ...advanceAskTurn(turn, reply.answer.kind, reply.answer.clarifications) })

  ensureNotAborted()
  await input.onTrace('retrieving')
  if (route === 'social' && understanding.socialIntent) return finish(await replyToSocialTurn(run, understanding.socialIntent))
  if (route === 'contextless') {
    const conclusion = turn.confusion
      ? keepPending ? '刚才那件事还需要一点背景。你想先弄清哪个环节，或者哪句话不太明白？'
        : '可以直接说说你要处理什么事、卡在哪一步，我来帮你核对。'
      : keepPending ? '刚才那件事还差一点信息，你可以接着补充。' : '你想问的是什么事？'
    const answer: RunAnswer = { id: `ans_${randomUUID()}`, kind: 'needs_more_info', conclusion, steps: [],
      confidence: 'low', citations: [], riskFlags: [], pendingLeaderConfirm: false }
    await input.onTrace('gating')
    await input.onTrace('composing')
    await emitChunkedText(conclusion, input.onDelta, input.signal)
    return finish({ answer, finalText: conclusion })
  }
  const retrievalStart = performance.now()
  const realtimeKind = understanding.realtimeKind
  const verifiedRecord = input.businessRecords && realtimeKind && recordId
    ? await lookupBusinessRecord(input.businessRecords, {
        viewer: input.viewer,
        kind: realtimeKind,
        recordId,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : undefined
  let retrieval: KnowledgeRetrieveResult
  if (route !== 'knowledge') {
    retrieval = { citations: [], documents: [], memories: [], matchStatus: 'no_match' }
  } else {
    const purpose = input.brain?.enabled && !understanding.requiresOfficialPolicy && understanding.purpose === 'policy'
      ? 'mixed' : understanding.purpose
    const [evidence, brain] = await Promise.all([
      input.knowledge.retrieve({
        viewer: input.viewer.role === 'admin' ? { ...input.viewer, role: 'employee' } : input.viewer,
        query: effectiveQuery,
        conditions: retrievalConditions,
        purpose,
        ...(understanding.scenario ? { scenario: understanding.scenario } : {}),
        ...(understanding.task ? { task: understanding.task } : {}),
      }),
      input.brain?.enabled ? input.brain.query({
        query: effectiveQuery,
        viewerRole: input.viewer.role === 'leader' ? 'leader' : 'employee',
        signal: input.signal,
        conditions: retrievalConditions,
      }).catch(() => undefined) : undefined,
    ])
    ensureNotAborted()
    const retrievalMs = Math.round((performance.now() - retrievalStart) * 100) / 100
    if (brain?.ok) {
      return finish(await answerWithBrain({ run, brain: brain.value, knowledge: evidence, turn, retrievalMs }))
    }
    retrieval = evidence
  }

  return finish(await executeLegacyAsk({ input: run, turn, retrieval, verifiedRecord, retrievalStart, ensureNotAborted }))
}
