import { randomUUID } from 'node:crypto'
import type { LeaderReasoningTrace, RiskFlag, RunAnswer } from '@leader/shared'
import type { KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { MAX_CLARIFY_ROUNDS, type AskTurnDecision } from './ask-turn.js'
import type { AskPipelineInput, AskTurnReply } from './ask-pipeline.js'
import {
  buildDeterministicDraft, buildTrialReplyDraft, eligibleCitations, emitChunkedText, formatStreamableReplyText,
  pickFallbackCitations,
} from './ask-draft.js'
import { buildContextualClarifications } from './ask-clarify.js'
import { caseCitationSteps } from './brain-candidates.js'
import { caseOverlap, caseTerms, minimumCaseOverlap } from './case-relevance.js'
import { traceComposition } from './cloud-presentation.js'
import { answerEvidence } from './evidence-text.js'
import { LOCAL_FALLBACK_MODEL_ID } from './model-gateway.js'
import { generateGroundedModelReply, type PublicReplyReference } from './model-reply.js'
import { generateOpenClarification } from './open-clarification.js'
import { isRelevantLive } from './live-relevance.js'
import { fitsTurnFocus } from './turn-intents.js'
import { TALK_TRACK_REQUEST } from './understand.js'
import { buildClarifyDialogue, evaluateDetailClarify } from './detail-clarify.js'
import { collectAdminReferences, formatCitationReference } from './reference-format.js'

export async function executeLegacyAsk(params: {
  input: AskPipelineInput
  turn: AskTurnDecision
  retrieval: KnowledgeRetrieveResult
  verifiedRecord?: string
  retrievalStart: number
  ensureNotAborted: () => void
}): Promise<AskTurnReply> {
  const { input, turn, retrieval, verifiedRecord, retrievalStart, ensureNotAborted } = params
  const { understanding, effectiveQuery, activeClarifyRounds } = turn
  const subjectKnown = Boolean(understanding.scenario || understanding.focus)
  const terms = caseTerms(effectiveQuery)
  const publicCitations = eligibleCitations(retrieval, understanding.purpose)
    .filter(item => fitsTurnFocus(understanding.focus, `${item.title}\n${item.snippet ?? ''}`))
    .filter(item => !(item.kind === 'fact' && /(?:聊天|对话).{0,8}转录/u.test(item.title)))
    .filter(item => item.kind === 'policy' || (item.kind === 'fact' && understanding.purpose === 'fact') || !subjectKnown
      || isRelevantLive(effectiveQuery, { scenario: understanding.scenario, focus: understanding.focus }, item))
    .filter(item => item.kind === 'policy' || subjectKnown || terms.size < 2
      || caseOverlap(terms, `${item.title}\n${item.snippet ?? ''}`) >= minimumCaseOverlap(terms))
    .flatMap(item => {
      const steps = caseCitationSteps(item, { query: effectiveQuery, focus: understanding.focus, stripPricingTerms: true })
      return steps === undefined ? [item] : steps.length ? [{ ...item, snippet: steps.join('\n') }] : []
    })
  const leaderTrace: LeaderReasoningTrace | undefined =
    input.viewer.role === 'leader' && retrieval.leaderTrace
      ? { privateItems: retrieval.leaderTrace.privateItems, blockedItems: retrieval.leaderTrace.blockedItems }
      : undefined

  ensureNotAborted()
  const selectedBucket = retrieval.evidence?.[understanding.purpose === 'mixed' ? 'policy' : understanding.purpose]
  const usesKnowledge = understanding.intent !== 'realtime_record'
  const unmatchedSubject = usesKnowledge && !subjectKnown && terms.size >= 2 && !understanding.isUnderspecified
    && !publicCitations.length
  const rawMissingConditions: string[] = []
  const conflict = Boolean(retrieval.conflictDetected) || selectedBucket?.status === 'conflict'
  const policyNoMatch = selectedBucket?.status === 'no_match'
  const noPolicyCommitmentBlock = (understanding.purpose === 'policy' || understanding.purpose === 'mixed')
    && policyNoMatch && understanding.riskFlags.includes('external_commitment')

  await input.onTrace('gating', usesKnowledge ? {
    candidateCount: publicCitations.length,
    documentCount: retrieval.documents?.length,
    memoryCount: retrieval.memories?.length,
    scenario: understanding.scenario,
    task: understanding.task,
    purpose: understanding.purpose,
    conditionKeys: Object.keys(understanding.conditions).filter(key => key !== 'task' && key !== 'scenario'),
    missingConditions: rawMissingConditions,
    conflict,
    exclusions: retrieval.diagnostics?.exclusions,
    retrievalMs: Math.round((performance.now() - retrievalStart) * 100) / 100,
    citations: publicCitations.map(({ citationId, version }) => ({ citationId, ...(version ? { version } : {}) })),
  } : undefined)

  const riskFlagSet = new Set<RiskFlag>(understanding.riskFlags)
  if (noPolicyCommitmentBlock) riskFlagSet.add('external_commitment')

  const refinedSupport = turn.refined && publicCitations.length > 0
  const verifyUnmatched = unmatchedSubject
  const canUseModel = Boolean(input.gateway.completeCloudText && input.modelId !== LOCAL_FALLBACK_MODEL_ID
    && (!input.gateway.canUseLocalModel?.() || input.gateway.isRemoteConfigured()))
  const fallbackCitations = pickFallbackCitations(publicCitations, understanding.purpose)
  const evalClarify = evaluateDetailClarify({
    prompt: turn.currentQuestion, understanding, rounds: activeClarifyRounds, canUseModel, continuing: turn.continuing,
    hasPendingQuestion: Boolean(turn.prior?.pendingQuestion), refined: refinedSupport,
    underspecified: understanding.isUnderspecified && !refinedSupport, conflict, highRisk: riskFlagSet.size > 0,
    specificUnmatched: verifyUnmatched, hasDirectAnswer: fallbackCitations.length > 0, allowAnalogy: false,
    provisionalCount: 0, historyTurns: input.historyTurns,
  })
  let shouldClarify = usesKnowledge && !noPolicyCommitmentBlock && evalClarify.needClarify
  let inClarificationStage = shouldClarify && evalClarify.clarifying
  const preferTalkTrack = understanding.purpose === 'case' || understanding.scenario === 'family_communication'
    || TALK_TRACK_REQUEST.test(input.prompt)

  const dialogue = inClarificationStage ? buildClarifyDialogue(input.historyTurns, activeClarifyRounds) : []
  const open = inClarificationStage
    ? await generateOpenClarification(input, {
        query: dialogue.length ? effectiveQuery : turn.currentQuestion,
        ...(dialogue.length ? { dialogue, latestAnswer: turn.currentQuestion, round: activeClarifyRounds + 1, allowReadyDecision: evalClarify.allowReadyDecision } : {}),
      })
    : undefined
  if (open?.value?.ready) {
    shouldClarify = false
    inClarificationStage = false
  }
  const clarifyCapped = shouldClarify && !inClarificationStage

  let kind: NonNullable<RunAnswer['kind']>
  if (understanding.intent === 'realtime_record') kind = verifiedRecord ? 'answered' : 'needs_verification'
  else if (conflict || noPolicyCommitmentBlock || verifyUnmatched) kind = 'needs_verification'
  else if (inClarificationStage) kind = 'needs_more_info'
  else if (clarifyCapped || fallbackCitations.length === 0) kind = 'insufficient'
  else kind = 'answered'

  const finalRiskFlags = [...riskFlagSet]
  if (kind !== 'answered' && !inClarificationStage) {
    const candidateCitations = understanding.intent === 'realtime_record' ? []
      : fallbackCitations.length ? fallbackCitations
      : retrieval.citations.flatMap(item => {
        if (item.visibility !== 'public' || item.kind === 'judgment' || !item.snippet?.trim()
          || (item.kind === 'fact' && /(?:聊天|对话).{0,8}转录/u.test(item.title))) return []
        const usable = answerEvidence(item)
        return usable?.snippet ? [usable] : []
      }).slice(0, 3)
    const publicRefs: PublicReplyReference[] = candidateCitations.map(c => {
      const structured = formatCitationReference(c)
      return { title: c.title, content: c.snippet ?? c.title, ...(structured ? { structured } : {}) }
    })
    const traceRefs = collectAdminReferences({ citations: candidateCitations })
    const notes = [
      ...(understanding.intent === 'realtime_record' ? ['当前未接入实时订单/排班/学籍流水系统，无法直接查询个人或实时余量数据'] : []),
      ...(conflict ? ['检索到的公开资料存在不同口径，请提醒核对现行版本'] : []),
      ...(understanding.intent !== 'realtime_record' && !publicRefs.length ? ['知识库未检索到直接匹配的公开资料'] : []),
    ]
    const reply = await generateGroundedModelReply(input, {
      query: input.prompt,
      references: publicRefs,
      notes,
      ...(input.answerStyle ? { answerStyle: input.answerStyle } : {}),
      ...(preferTalkTrack ? { preferTalkTrack: true } : {}),
    })
    if (reply.value) {
      const answer: RunAnswer = {
        id: `ans_${randomUUID()}`,
        kind: 'answered',
        conclusion: reply.value,
        steps: [],
        confidence: publicRefs.length && !conflict && understanding.intent !== 'realtime_record' ? 'medium' : 'low',
        riskFlags: finalRiskFlags,
        pendingLeaderConfirm: false,
        citations: candidateCitations.map(c => {
          if (c.kind !== 'case') return c
          const { snippet: _original, ...reference } = c
          return reference
        }),
        ...(leaderTrace ? { leaderTrace } : {}),
      }
      await traceComposition(input, undefined, undefined, { matchMode: 'none', references: traceRefs })
      await emitChunkedText(reply.value, input.onDelta, input.signal)
      return { answer, finalText: reply.value }
    }
  }

  const { conclusion, steps, followUp, confidence } = buildDeterministicDraft({
    understanding, missingConditions: rawMissingConditions, citations: fallbackCitations,
    kind, verifiedRecord, clarifyCapped, conflict, noPolicyCommitmentBlock,
  })
  const finalCitations = kind === 'answered' ? fallbackCitations : []

  // Clarifications are already fetched above when inClarificationStage is active.
  const clarifications = inClarificationStage
    ? open?.value?.clarifications ?? buildContextualClarifications([]) : []
  const finalFollowUp = open?.value?.followUp ?? followUp
  const pendingLeaderConfirm = !verifiedRecord && (finalRiskFlags.length > 0 || kind === 'needs_verification'
    || (kind === 'insufficient' && (clarifyCapped || activeClarifyRounds >= MAX_CLARIFY_ROUNDS)))
  const replyDraft = buildTrialReplyDraft({
    understanding, kind, citations: finalCitations, effectiveQuery, pendingLeaderConfirm,
  })
  const answer: RunAnswer = {
    id: `ans_${randomUUID()}`,
    kind,
    conclusion: inClarificationStage ? (open?.value?.followUp ?? '能具体说说当前遇到的情况或你想确认的问题吗？') : conclusion,
    steps: open?.value ? [] : steps,
    ...(finalFollowUp ? { followUp: finalFollowUp } : {}),
    ...(replyDraft ? { replyDraft } : {}),
    ...(clarifications.length > 0 ? { clarifications } : {}),
    confidence,
    riskFlags: finalRiskFlags,
    pendingLeaderConfirm,
    citations: finalCitations,
    ...(leaderTrace ? { leaderTrace } : {}),
  }

  ensureNotAborted()
  const traceRefs = collectAdminReferences({ citations: finalCitations })
  await traceComposition(input, open?.reason, undefined, traceRefs.length ? { matchMode: 'none', references: traceRefs } : undefined)

  const finalText = formatStreamableReplyText(answer, input.answerStyle)
  await emitChunkedText(finalText, input.onDelta, input.signal)

  return { answer, finalText }
}
