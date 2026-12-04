import { randomUUID } from 'node:crypto'
import type { RunAnswer } from '@leader/shared'
import { emitChunkedText } from './ask-draft.js'
import type { AskPipelineInput, AskPipelineOutput } from './ask-pipeline.js'
import { cloudSocialReply, traceComposition } from './cloud-presentation.js'
import type { SocialIntent } from './understand.js'

export async function replyToSocialTurn(input: AskPipelineInput, intent: SocialIntent): Promise<AskPipelineOutput> {
  await input.onTrace('gating')
  input.signal?.throwIfAborted()
  const { conclusion, reason } = await cloudSocialReply(input, intent)
  await traceComposition(input, reason)
  const answer: RunAnswer = { id: `ans_${randomUUID()}`, kind: 'conversation', conclusion, steps: [],
    confidence: 'high', citations: [], riskFlags: [], pendingLeaderConfirm: false }
  await emitChunkedText(conclusion, input.onDelta, input.signal)
  return { answer, finalText: conclusion, nextConditions: { ...input.previousConditions },
    nextClarifyRounds: input.previousClarifyRounds ?? 0 }
}
