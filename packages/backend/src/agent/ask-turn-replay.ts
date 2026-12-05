import type { ConversationTurn } from '@leader/shared'
import { advanceAskTurn, decideAskTurn } from './ask-turn.js'

/** Recreate the online turn decisions without fetching evidence or executing a model. */
export function replayAskTurn(turns: ConversationTurn[], turnId: string) {
  let memory: ReturnType<typeof advanceAskTurn> | undefined
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!
    if (turn.role !== 'asker') continue
    const next = turns[i + 1]
    const run = next?.role === 'twin' ? next.run : undefined
    const target = turn.id === turnId || next?.id === turnId || run?.id === turnId || run?.turnId === turnId
    if (run?.status !== 'completed' || !run.answer) {
      if (target) return null
      continue
    }
    const decision = decideAskTurn({ prompt: turn.content, previousConditions: memory?.nextConditions,
      previousClarifyRounds: memory?.nextClarifyRounds })
    if (target) {
      const retrieved = run.trace.some(step => step.phase === 'gating' && step.knowledge)
      return decision.route === 'knowledge' && retrieved
        ? { query: decision.effectiveQuery, conditions: decision.retrievalConditions } : null
    }
    memory = advanceAskTurn(decision, run.answer.kind, run.answer.clarifications)
  }
  return null
}
