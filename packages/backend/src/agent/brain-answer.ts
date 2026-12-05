import { randomUUID } from 'node:crypto'
import type { CitationItem, RunAnswer } from '@leader/shared'
import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import type { AskPipelineInput, AskTurnReply } from './ask-pipeline.js'
import { MAX_CLARIFY_ROUNDS, type AskTurnDecision } from './ask-turn.js'
import type { KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { buildContextualClarifications } from './ask-clarify.js'
import { emitChunkedText } from './ask-draft.js'
import {
  analogicalActions, cardApplies, caseCitationSteps, choosePrinciples, hasTranscript, isContextPrecedent, isPrinciple, transferredRisks,
  type AnalogicalActionOptions,
} from './brain-candidates.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'
import { analogicalDraft, createEvidenceResolver } from './brain-evidence.js'
import { composeBrainAnswer } from './brain-response.js'
import { caseSynthesisSteps } from './case-synthesis.js'
import { caseHasNoLexicalSupport, caseOverlap, caseTerms, minimumCaseOverlap } from './case-relevance.js'
import { traceComposition } from './cloud-presentation.js'
import { redactCloudQuestion } from './cloud-question.js'
import { buildTrialReplyDraft } from './ask-draft.js'
import { buildCaseReferenceItems, caseTalkTrackNotes, tryGroundedModelReply, type PublicReplyReference } from './model-reply.js'
import { generateOpenClarification } from './open-clarification.js'
import { LOCAL_FALLBACK_MODEL_ID } from './model-gateway.js'
import { fitsTurnFocus } from './turn-intents.js'
import { TALK_TRACK_REQUEST } from './understand.js'
import { buildClarifyDialogue, evaluateDetailClarify } from './detail-clarify.js'
import { isRelevantLive } from './live-relevance.js'
import { cleanEvidenceLine } from './evidence-text.js'
import { buildGroundedPublicRefs, collectAdminReferences } from './reference-format.js'

const safeLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim().slice(0, 320).replace(/【[^】]*$/u, '').trim()
const analogicalLine = (text: string) => safeLine(cleanEvidenceLine(redactAnalogicalSpecifics(text), true))

async function selectPrinciples(input: AskPipelineInput, brain: BrainQuery, cards: BrainCard[], options: AnalogicalActionOptions) {
  if (cards.length < 2 || !input.gateway.isRemoteConfigured() || input.modelId === LOCAL_FALLBACK_MODEL_ID || !input.brain) return cards
  const artifacts = await input.brain.artifacts('employee', brain.matched_skills.map(skill => skill.id))
  if (!artifacts.ok) return cards
  try {
    const deadline = AbortSignal.timeout(6000)
    const proposal = await input.gateway.completeJson<{ order?: number[] }>({
      modelId: input.modelId, signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline,
      systemPrompt: '按情境从公开候选选择适用判断，仅返回 JSON {"order":[0,1]}，不得输出自由文本或其他 ID。',
      userPrompt: JSON.stringify({ question: redactCloudQuestion(input.prompt), guidance: artifacts.value.prompt.slice(0, 12000),
        skills: artifacts.value.skills.map(skill => skill.slice(0, 2400)),
        candidates: cards.map((c, index) => ({ index,
          actions: c.card_type === 'case_summary' ? caseSynthesisSteps([c], analogicalActions(c, options)) ?? []
            : analogicalActions(c, options) })) }),
    })
    if (!Array.isArray(proposal?.order)) return cards
    const chosen = [...new Set(proposal.order)].filter(index => Number.isInteger(index))
      .map(index => cards[index]).filter((card): card is BrainCard => Boolean(card))
    return chosen.length ? chosen : cards
  } catch (error) {
    if (input.signal?.aborted) throw error
    return cards
  }
}

export async function answerWithBrain(input: {
  run: AskPipelineInput; brain: BrainQuery; knowledge: KnowledgeRetrieveResult; turn: AskTurnDecision; retrievalMs?: number
}): Promise<AskTurnReply> {
  const { brain, run, knowledge, turn, retrievalMs } = input
  const { understanding, effectiveQuery: query, activeClarifyRounds: rounds } = turn
  const policy = understanding.requiresOfficialPolicy
  const resolver = createEvidenceResolver(run, knowledge.citations, understanding.conditions)
  const inTopic = (c: CitationItem) => fitsTurnFocus(understanding.focus, `${c.title}\n${c.snippet ?? ''}`)
  const liveIds = knowledge.citations.filter(c => c.visibility === 'public').slice(0, 16).map(c => c.citationId)
  const liveMatches = (await resolver.hydrateCitations(liveIds)).filter(inTopic)
  const historicalAnalogy = !policy && brain.match_mode === 'analogical'
  const terms = caseTerms(query)
  const scenario = understanding.scenario
  const visibleCandidates = brain.matched_cards.filter(c => c.tags.visibility === 'public'
    && fitsTurnFocus(understanding.focus, [c.title, c.statement, c.response, ...c.steps ?? []].join('\n')))
  const trialFormat = understanding.scenario === 'trial' ? understanding.conditions.format : undefined
  const applicable = visibleCandidates.filter(c => {
    const format = c.conditions?.format
    const formats = Array.isArray(format) ? format : [format]
    const oppositeOnly = c.card_type === 'case_summary' && formats.length === 1
      && (formats[0] === 'online' || formats[0] === 'offline') && formats[0] !== trialFormat
    return !(trialFormat && oppositeOnly) && !caseHasNoLexicalSupport(c, terms, scenario)
      && cardApplies(c, understanding.conditions, historicalAnalogy, false)
  })
  const verifiedCards = await resolver.eligibleCards(applicable, historicalAnalogy ? 'analogy' : 'answer')
  const directIds = new Set(brain.direct_seed_ids ?? [])
  const directSeedCards = verifiedCards.filter(c => directIds.has(c.id))
  const directMatches = (await resolver.hydrateCitations(directSeedCards.flatMap(c => c.kb_citation_ids ?? []))).filter(inTopic)
  const official = [...new Map([...directMatches, ...liveMatches].filter(c => c.kind === 'policy')
    .map(c => [c.citationId, c])).values()]
  const conflict = Boolean(knowledge.conflictDetected) || brain.guardrail_alerts.some(edge => edge.edge_type === 'CONFLICTS')
  const subjectKnown = Boolean(understanding.scenario || understanding.focus)
  const usableLive = liveMatches.filter(c => !(c.kind !== 'policy' && /(?:聊天|对话).{0,8}转录/u.test(c.title)))
    .filter(c => subjectKnown || terms.size < 2
      || caseOverlap(terms, `${c.title}\n${c.snippet ?? ''}`) >= minimumCaseOverlap(terms))
    .filter(c => c.kind === 'policy' || !subjectKnown
      || isRelevantLive(query, { scenario: understanding.scenario, focus: understanding.focus }, c))
  const matchedCitations = policy ? official : (directMatches.length ? directMatches : usableLive)
  const distilledSources = new Set(visibleCandidates.filter(card => card.card_type === 'case_summary' && card.case_distilled)
    .flatMap(card => card.kb_citation_ids ?? []))
  const caseSteps = new Map(matchedCitations.map(c => [c.citationId,
    (c.kind === 'case' && distilledSources.has(c.citationId)) || (c.kind !== 'policy' && /(?:聊天|对话).{0,8}转录/u.test(c.title)) ? []
      : caseCitationSteps(c, { query, scenario, focus: understanding.focus, stripPricingTerms: true, format: trialFormat })]))
  const directCitations = matchedCitations.filter(c => caseSteps.get(c.citationId)?.length !== 0)
  const directRisksOnlyFromCases = brain.match_mode === 'direct' && directSeedCards.length > 0
    && directSeedCards.every(c => !c.tags?.risks?.length || c.id.startsWith('CASE-') || c.id === 'SELF-ARCH-04')
  const hasLocalFallback = !policy && brain.match_mode === 'direct' && !directCitations.length
    && verifiedCards.some(c => c.id.startsWith('LOCAL-') && (isPrinciple(c) || c.card_type === 'case_summary') && analogicalActions(c).length > 0)
  const caseActionProbe = { query, scenario, focus: understanding.focus, format: trialFormat, stripPricingTerms: true }
  const details = verifiedCards.filter(card => card.card_type === 'case_summary' && (card.match_score?.case_detail ?? 0) > 0
    && analogicalActions(card, caseActionProbe).length)
  const caseAllowedPurpose = understanding.purpose === 'case' || understanding.purpose === 'fact'
    || understanding.scenario === 'trial' || understanding.scenario === 'course_service'
    || details.length > 0 || /请假|急诊|生病|补课|顺延|停课|暂停|复课|恢复上课|改期|调期/u.test(query)
    || (understanding.scenario === 'payment' && verifiedCards.some(card => card.card_type === 'case_summary'
      && analogicalActions(card, caseActionProbe).length > 0))
  const useQueryRisks = Boolean(understanding.focus) || brain.match_mode === 'analogical' || hasLocalFallback
    || (caseAllowedPurpose && !policy && understanding.riskFlags.length === 0 && directRisksOnlyFromCases)
  const brainRisks = useQueryRisks ? (brain.query_risks ?? brain.detected_risks) : brain.detected_risks
  const cleanNonPolicy = !policy && understanding.riskFlags.length === 0 && brainRisks.length === 0
  const preferCases = cleanNonPolicy && caseAllowedPurpose
  const actionOptions = { query, scenario, stripPricingTerms: cleanNonPolicy, focus: understanding.focus, format: trialFormat }
  const principles = choosePrinciples(brain, understanding.conditions, verifiedCards, { preferCases })
    .filter(card => analogicalActions(card, actionOptions).length)
  const directCases = !policy && brain.match_mode === 'direct' && cleanNonPolicy && directSeedCards.length > 0
    && directSeedCards.every(c => c.id.startsWith('CASE-') && c.card_type === 'case_summary')
    && directSeedCards.some(c => hasTranscript(c.response) || c.steps?.some(step => step.trim()))
  const scopedAlternatives = preferCases && brain.match_mode === 'direct' && !official.length
    ? verifiedCards.filter(c => (c.case_distilled || isContextPrecedent(c)) && c.card_type === 'case_summary'
      && analogicalActions(c, actionOptions).length)
    : []
  const analogical = !policy && (brain.match_mode === 'analogical' || directCases
    || (!directCitations.length && scopedAlternatives.length > 0)
    || (brain.match_mode === 'direct' && !directCitations.length && principles.some(card => card.id.startsWith('LOCAL-'))))
  const analogicalCandidates = directCases ? [...new Set([...directSeedCards, ...details, ...scopedAlternatives])]
    : !directCitations.length && scopedAlternatives.length ? scopedAlternatives : principles
  const draft = analogicalDraft(analogical ? analogicalCandidates : [], actionOptions)
  const availableAnalogy = (draft.synthesisSteps?.length ?? draft.steps.length) > 0
  const directPolicy = brain.match_mode === 'direct' && directMatches.some(c => c.kind === 'policy')
  const queryHighRisk = conflict || understanding.riskFlags.length > 0 || brainRisks.length > 0
  const refinedSupport = turn.refined && (liveMatches.length > 0 || directMatches.length > 0 || verifiedCards.length > 0)
  const underspecified = understanding.isUnderspecified && !directPolicy && !refinedSupport
    && !(queryHighRisk && understanding.riskFlags.includes('external_commitment'))
  const speculativeTransfer = underspecified && !queryHighRisk && rounds < MAX_CLARIFY_ROUNDS
  const riskOptions = { ignoreCaseTranscriptRisks: cleanNonPolicy }
  const flags = [...new Set([...understanding.riskFlags, ...brainRisks,
    ...(speculativeTransfer ? [] : transferredRisks(draft.used, riskOptions))])]
  const highRisk = conflict || flags.length > 0
  const allowAnalogy = availableAnalogy && !highRisk
  const hasDirectAnswer = directCitations.length > 0
  const unmatchedSubject = !subjectKnown && terms.size >= 2 && !directCitations.length && !allowAnalogy
    && (!underspecified || (visibleCandidates.some(card => caseHasNoLexicalSupport(card, terms, scenario))
      && [...terms].some(term => /^[a-z]/u.test(term) && /\d/u.test(term))))
  const missing: string[] = []
  const provisional = !policy && !highRisk && !underspecified && !directCitations.length && !allowAnalogy
    ? [...new Set(brain.provisional_references.filter(ref => ref.visibility === 'public')
      .map(ref => analogicalLine(ref.statement)).filter(line => line && fitsTurnFocus(understanding.focus, line)))].slice(0, 2) : []
  const specificUnmatched = unmatchedSubject && !provisional.length
  const canUseModel = Boolean(run.gateway.completeCloudText && run.modelId !== LOCAL_FALLBACK_MODEL_ID
    && (!run.gateway.canUseLocalModel?.() || run.gateway.isRemoteConfigured()))
  const evalClarify = evaluateDetailClarify({ prompt: turn.currentQuestion, understanding, rounds, canUseModel,
    continuing: turn.continuing, hasPendingQuestion: Boolean(turn.prior?.pendingQuestion), refined: turn.refined,
    underspecified, conflict, highRisk, specificUnmatched, hasDirectAnswer, allowAnalogy,
    provisionalCount: provisional.length, historyTurns: run.historyTurns })
  let { needClarify, clarifying } = evalClarify
  const preferTalkTrack = understanding.purpose === 'case' || understanding.scenario === 'family_communication'
    || TALK_TRACK_REQUEST.test(run.prompt)

  await run.onTrace('gating', {
    candidateCount: liveMatches.length, documentCount: knowledge.documents?.length, memoryCount: knowledge.memories?.length,
    scenario: understanding.scenario, task: understanding.task, purpose: understanding.purpose,
    conditionKeys: Object.keys(understanding.conditions)
      .filter(k => k !== 'task' && k !== 'scenario' && k !== 'pendingQuestion' && k !== 'activeQuestion'),
    missingConditions: missing, conflict, exclusions: knowledge.diagnostics?.exclusions,
    ...(retrievalMs !== undefined ? { retrievalMs } : {}),
    citations: liveMatches.map(({ citationId, version }) => ({ citationId, ...(version ? { version } : {}) })),
  })

  const dialogue = clarifying ? buildClarifyDialogue(run.historyTurns, rounds) : []
  const open = clarifying ? await generateOpenClarification(run, { query, conditions: understanding.conditions,
    ...(dialogue.length ? { dialogue, latestAnswer: turn.currentQuestion, round: rounds + 1, allowReadyDecision: evalClarify.allowReadyDecision } : {}) }) : undefined
  if (open?.value?.ready) { clarifying = false; needClarify = false }
  const guarded = conflict || specificUnmatched || ((highRisk || policy) && !official.length)
  const kind: NonNullable<RunAnswer['kind']> = needClarify ? (clarifying ? 'needs_more_info' : 'needs_verification')
    : guarded ? 'needs_verification' : provisional.length ? 'insufficient' : 'answered'
  const answer: RunAnswer = { id: `ans_${randomUUID()}`, kind, conclusion: '', steps: [],
    confidence: 'low', citations: [], pendingLeaderConfirm: false, riskFlags: flags }
  let hasCase = false
  let caseSynthesis: string[] | undefined
  let traceRefs = collectAdminReferences({ citations: directCitations, cards: verifiedCards, stepsByCitation: caseSteps })
  if (clarifying) {
    answer.conclusion = open?.value?.followUp ?? '能具体说说当前遇到的情况或你想确认的问题吗？'
    answer.followUp = answer.conclusion
    answer.clarifications = open?.value?.clarifications ?? buildContextualClarifications([])
    answer.pendingLeaderConfirm = false
  } else if (highRisk || guarded || needClarify || provisional.length || (!allowAnalogy && !hasDirectAnswer)) {
    const refCitations = [...new Map([...official, ...usableLive].filter(c => c.visibility === 'public').map(c => [c.citationId, c])).values()]
    const publicCards = verifiedCards.filter(c => c.tags.visibility === 'public' && c.card_type !== 'style')
    const publicRefs: PublicReplyReference[] = buildGroundedPublicRefs({ citations: refCitations, cards: publicCards, stepsByCitation: caseSteps, provisional })
    traceRefs = collectAdminReferences({ citations: refCitations, cards: publicCards, stepsByCitation: caseSteps })
    const notes = [
      ...(conflict ? ['检索到的公开资料存在不同口径，请提醒核对现行版本'] : []),
      ...(!publicRefs.length ? ['知识库未检索到直接匹配的公开资料']
        : policy && !official.length ? ['未检索到正式书面制度原文，仅供结合公开案例参考'] : []),
      ...(provisional.length ? ['包含待确认参考信息，不能直接作为正式口径'] : []),
    ]
    const grounded = await tryGroundedModelReply({
      run, answer, query: run.prompt, references: publicRefs, citations: refCitations, notes,
      styleGuidance: brain.style_guidance, traceReferences: traceRefs, matchMode: brain.match_mode,
      confidence: publicRefs.length && !conflict && !highRisk ? 'medium' : 'low', preferTalkTrack,
    })
    if (grounded.reply) return grounded.reply
    await traceComposition(run, grounded.reason, undefined,
      { matchMode: brain.match_mode, references: traceRefs, ...(brain.style_guidance?.length ? { styleGuidance: brain.style_guidance } : {}) })
    if (provisional.length) {
      answer.kind = 'insufficient'
      answer.conclusion = '目前只有待确认的参考，不能当作正式口径。'
      answer.steps = provisional.map(statement => `待确认参考：${statement}`)
      answer.followUp = '如果要据此执行，先请负责人确认。'
    } else if (highRisk && official.length && !conflict) {
      answer.kind = 'answered'
      answer.conclusion = '先按以下已核验的现行制度原文执行，涉及费用或对外口径请在操作前复核。'
      answer.steps = official.slice(0, 3).map(c => safeLine(c.snippet || c.title))
      answer.confidence = 'high'
      answer.pendingLeaderConfirm = true
      answer.citations = official.slice(0, 3)
    } else {
      answer.kind = 'needs_verification'
      answer.conclusion = conflict ? '现有依据口径冲突，先不要对外承诺。'
        : policy && !official.length ? '没有核实到适用的现行制度原文，不能用案例代替正式规定。'
        : specificUnmatched || needClarify || (!allowAnalogy && !hasDirectAnswer)
          ? '现有资料没有覆盖这个问题，需要核对相关依据后再答复。'
          : '这件事先核实书面依据和审批权限，不要代为承诺。'
      answer.steps = ['把具体诉求、适用范围和已核实事实整理清楚。', '提交负责人核实当前口径，确认后再回复。']
      answer.pendingLeaderConfirm = highRisk || conflict
      answer.citations = official.slice(0, 3)
    }
    const text = [answer.conclusion, ...answer.steps.map((s, i) => `${i + 1}. ${s}`), answer.followUp].filter(Boolean).join('\n')
    await emitChunkedText(text, run.onDelta, run.signal)
    return { answer, finalText: text }
  } else if (allowAnalogy) {
    const safe = analogicalCandidates.filter(card => transferredRisks([card], riskOptions).length === 0)
    const chosen = await selectPrinciples(run, brain, safe, actionOptions)
    const selected = analogicalDraft(chosen, actionOptions)
    const usedCase = cleanNonPolicy && selected.used.some(card => card.id.startsWith('CASE-'))
    const valueFocus = /价格|贵|值不值|值得|性价比|便宜|对比|跟同行|别家|基础.{0,4}差|不敢开口|跟不上|零基础/u.test(query)
    const references = await resolver.hydrateCitations(selected.sourceIds, 'analogy')
    hasCase = selected.used.some(card => card.card_type === 'case_summary') || references.some(c => c.kind === 'case')
    const caseReady = usedCase && !highRisk && selected.sourceIds.every(id => references.some(c => c.citationId === id && c.kind === 'case'))
    const frameworkTalkTrack = !usedCase && preferTalkTrack && !highRisk && selected.used.some(card => card.id.startsWith('FW-'))
    const localGrounded = !usedCase && !highRisk && selected.used.some(card => card.id.startsWith('LOCAL-INT-'))
    traceRefs = collectAdminReferences({ citations: references, cards: selected.used, cardSteps: selected.synthesisSteps ?? selected.steps })
    if ((caseReady || frameworkTalkTrack || localGrounded) && canUseModel) {
      const grounded = await tryGroundedModelReply({
        run, answer, query: run.prompt, citations: references, confidence: 'medium',
        preferTalkTrack, styleGuidance: brain.style_guidance, traceReferences: traceRefs, matchMode: brain.match_mode,
        ...(caseReady ? { caseSynthesis: 'applied' as const } : {}),
        notes: caseReady ? caseTalkTrackNotes : ['上述公开经验卡片为领导确认口径，请结合问题直接用自然口吻或话术作答'],
        references: buildCaseReferenceItems(selected.used, selected.synthesisSteps ?? selected.steps),
        ...(caseReady ? { rejectedConclusion: '找到了相关案例，但当前生成结果未通过安全校验，请先核对引用原文后再回复。' } : {}),
      })
      if (grounded.reply) return grounded.reply
    }
    answer.conclusion = usedCase
      ? understanding.purpose === 'fact' ? '可以先参考案例里对课程阶段和教学安排的说明。'
        : valueFocus ? '先从课程和教学安排里找出对方最关心的点。' : '可以参考这类案例的处理顺序。'
      : '没有可以直接套用的原案，可以参考类似情况的处理方式。'
    if (usedCase) answer.followUp = understanding.purpose === 'fact' ? '最新班型与开班细则以现行书面课表为准。'
      : valueFocus ? '具体收费与活动口径以现行书面标准为准。' : '正式协议、收费与活动口径以现行书面标准为准。'
    answer.steps = selected.steps
    answer.confidence = 'medium'
    if (caseReady) caseSynthesis = caseSynthesisSteps(selected.used, selected.synthesisSteps ?? selected.steps)
    answer.citations = references.slice(0, 3).map(({ snippet: _sourceSpecifics, ...citation }) => citation)
  } else {
    const evidenceItems = (highRisk ? official : directCitations).slice(0, 3)
    traceRefs = collectAdminReferences({ citations: evidenceItems, stepsByCitation: caseSteps })
    hasCase = evidenceItems.some(c => caseSteps.get(c.citationId) !== undefined)
    answer.conclusion = highRisk
      ? '先按以下已核验的现行制度原文执行，涉及费用或对外口径请在操作前复核。'
      : '先按以下已核验的依据处理，再确认是否有特殊情况。'
    answer.steps = evidenceItems.flatMap(c => caseSteps.get(c.citationId) ?? [safeLine(c.snippet || c.title)]).slice(0, 3)
    answer.citations = evidenceItems.map(c => caseSteps.get(c.citationId) === undefined
      ? c : (({ snippet: _original, ...reference }) => reference)(c))
    answer.confidence = evidenceItems.some(c => c.kind === 'policy') ? 'high' : 'medium'
    answer.pendingLeaderConfirm = highRisk
  }
  const replyDraft = buildTrialReplyDraft({
    understanding, kind: answer.kind, citations: answer.citations,
    effectiveQuery: query, pendingLeaderConfirm: answer.pendingLeaderConfirm,
  })
  if (replyDraft) answer.replyDraft = replyDraft
  const finalText = await composeBrainAnswer(run, brain, answer, query, allowAnalogy ? 'analogy' : 'evidence', {
    hasCase, caseSynthesis, clarificationFallback: open?.reason, focus: understanding.focus,
    traceExtra: { matchMode: brain.match_mode, references: traceRefs, ...(brain.style_guidance?.length ? { styleGuidance: brain.style_guidance } : {}) },
  })
  return { answer, finalText }
}
