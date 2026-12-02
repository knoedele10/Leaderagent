import { randomUUID } from 'node:crypto'
import type { AnswerConfidence, ClarificationOption, LeaderReasoningTrace, RiskFlag, RunAnswer } from '@leader/shared'
import type { KnowledgeConditions, KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { MAX_BRAIN_CLARIFY_ROUNDS as MAX_CLARIFY_ROUNDS } from './brain-answer.js'
import type { AskPipelineInput, AskPipelineOutput } from './ask-pipeline.js'
import { buildDeterministicDraft, emitChunkedText, formatStreamableReplyText, normalizeSelectedCitations } from './ask-draft.js'
import { buildContextualClarifications, sanitizeLlmClarifications, type RawClarificationCandidate } from './ask-clarify.js'
import { LOCAL_FALLBACK_MODEL_ID } from './model-gateway.js'
import type { UnderstandResult } from './understand.js'

interface Step1DecisionPayload {
  conclusion?: string
  steps?: string[]
  followUp?: string
  confidence?: AnswerConfidence
  needsClarification?: boolean
  clarifications?: RawClarificationCandidate[]
  selectedCitationIds?: string[]
  riskFlags?: RiskFlag[]
}

const CONFIDENCE_RANK: Record<AnswerConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2,
}

function capConfidence(current: AnswerConfidence, ceiling: AnswerConfidence): AnswerConfidence {
  return CONFIDENCE_RANK[current] <= CONFIDENCE_RANK[ceiling] ? current : ceiling
}

export async function executeLegacyAsk(input: AskPipelineInput, understanding: UnderstandResult,
  retrieval: KnowledgeRetrieveResult, effectiveQuery: string, activeClarifyRounds: number,
  ensureNotAborted: () => void): Promise<AskPipelineOutput> {
  const publicCitations = retrieval.citations.filter((item) => item.visibility === 'public')
  const leaderTrace: LeaderReasoningTrace | undefined =
    input.viewer.role === 'leader' && retrieval.leaderTrace
      ? {
          privateItems: retrieval.leaderTrace.privateItems,
          blockedItems: retrieval.leaderTrace.blockedItems,
        }
      : undefined

  ensureNotAborted()
  await input.onTrace('gating')

  const rawMissingConditions = retrieval.missingConditions ?? []
  const policyNoMatch = retrieval.evidence?.policy?.status === 'no_match'
  const noPolicyCommitmentBlock =
    Boolean(retrieval.conflictDetected) ||
    (understanding.riskFlags.includes('external_commitment') &&
      policyNoMatch &&
      /赠课|送课|优惠|折扣|特批|减免/.test(effectiveQuery))

  const riskFlagSet = new Set<RiskFlag>(understanding.riskFlags)
  if (noPolicyCommitmentBlock) {
    riskFlagSet.add('external_commitment')
  }

  const useRemoteModel = !input.brain?.enabled && input.gateway.isRemoteConfigured() && input.modelId !== LOCAL_FALLBACK_MODEL_ID

  let step1Decision: Step1DecisionPayload | null = null
  if (useRemoteModel && !noPolicyCommitmentBlock && understanding.intent !== 'social'
    && understanding.intent !== 'realtime_record') {
    const allowedContext = publicCitations
      .map(
        (c) =>
          `- [${c.citationId}] (${c.kind}) ${c.title}: ${c.snippet ?? ''} (${c.locator ?? ''})`,
      )
      .join('\n')
    const historySummary = (input.historyTurns ?? [])
      .slice(-12)
      .map((t) => `${t.role}: ${t.content.slice(0, 200)}`)
      .join('\n')

    const lowConfidenceSignal =
      rawMissingConditions.length > 0 || understanding.isUnderspecified || publicCitations.length === 0

    const step1System = [
      '你是领导数字分身决策规划器（Step 1）。',
      '必须输出严格 JSON：{ "conclusion": string, "steps": string[], "followUp"?: string, "confidence": "high"|"medium"|"low", "needsClarification": boolean, "clarifications"?: Array<{ "label": string, "fill": string }>, "selectedCitationIds": string[], "riskFlags": ("money"|"personnel"|"external_commitment"|"irreversible")[] }。',
      '安全红线：',
      '1. selectedCitationIds 只能从下方「可公开引用候选」中选择真实存在的 ID，严禁编造或填入私密条目 ID。',
      '2. 若存在口径冲突或缺少统一制度，不得替领导对外承诺，confidence 必须为 "low"。',
      '3. 若候选依据为空、问题表述模糊、或缺少关键适用条件（如校区/线上线下/具体业务场景），严禁硬猜瞎编：必须将 needsClarification 设为 true、confidence 设为 "low"（若有通用前置步骤可为 "medium"），在 followUp 明确提出追问问题，并在 clarifications 中给出 2-3 个简短补充选项。',
    ].join('\n')

    const step1User = [
      `当前问题上下文：${effectiveQuery}`,
      `已提取适用条件：${JSON.stringify({ campus: understanding.conditions.campus, format: understanding.conditions.format })}`,
      `是否缺少关键场景/表述模糊：${understanding.isUnderspecified ? '是（必须进入追问环节先核清情况）' : '否'}`,
      `缺失显式条件：${JSON.stringify(rawMissingConditions)}`,
      `把握度预警：${lowConfidenceSignal ? `候选不足或条件缺失，若未满 ${MAX_CLARIFY_ROUNDS} 轮追问优先进入追问核清` : '有候选依据可核对'}`,
      `是否存在案例冲突或制度缺失阻断：${noPolicyCommitmentBlock ? '是（禁止对外承诺）' : '否'}`,
      historySummary ? `近期对话背景：\n${historySummary}` : '',
      `可公开引用候选：\n${allowedContext || '（无匹配公开依据）'}`,
    ]
      .filter(Boolean)
      .join('\n\n')

    step1Decision = await input.gateway.completeJson<Step1DecisionPayload>({
      ...(input.modelId ? { modelId: input.modelId } : {}),
      systemPrompt: step1System,
      userPrompt: step1User,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  const llmConfidence =
    step1Decision?.confidence && step1Decision.confidence in CONFIDENCE_RANK
      ? step1Decision.confidence
      : undefined
  const llmWantsClarify = Boolean(step1Decision?.needsClarification) || llmConfidence === 'low'

  const canEnterClarificationDomain =
    understanding.intent !== 'social' &&
    understanding.intent !== 'realtime_record' &&
    !noPolicyCommitmentBlock

  const rawNeedsClarification =
    canEnterClarificationDomain &&
    (rawMissingConditions.length > 0 ||
      understanding.isUnderspecified ||
      publicCitations.length === 0 ||
      llmWantsClarify)

  const clarifyCapped = rawNeedsClarification && activeClarifyRounds >= MAX_CLARIFY_ROUNDS
  const inClarificationStage = rawNeedsClarification && activeClarifyRounds < MAX_CLARIFY_ROUNDS
  const nextRoundNumber = activeClarifyRounds + 1

  const deterministicDraft = buildDeterministicDraft({
    understanding,
    retrieval,
    publicCitations,
    clarifyCapped,
    noPolicyCommitmentBlock,
    enterClarification: inClarificationStage,
    roundNumber: nextRoundNumber,
  })

  let conclusion = deterministicDraft.conclusion
  let steps = deterministicDraft.steps
  let followUp = deterministicDraft.followUp
  let confidence = deterministicDraft.confidence
  let finalCitations =
    understanding.intent === 'realtime_record' || understanding.intent === 'social' ? [] : publicCitations

  let step1Used = false
  if (step1Decision && typeof step1Decision.conclusion === 'string' && step1Decision.conclusion.trim()) {
    step1Used = true
    const forceDeterministicClarify =
      inClarificationStage &&
      !step1Decision.needsClarification &&
      (publicCitations.length === 0 || understanding.isUnderspecified)

    if (!clarifyCapped && !forceDeterministicClarify) {
      conclusion = step1Decision.conclusion.trim()
      if (Array.isArray(step1Decision.steps) && step1Decision.steps.length > 0) {
        steps = step1Decision.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      }
      if (typeof step1Decision.followUp === 'string' && step1Decision.followUp.trim()) {
        followUp = step1Decision.followUp.trim()
      }
    }
    if (llmConfidence) {
      confidence = llmConfidence
    }
    if (Array.isArray(step1Decision.riskFlags)) {
      for (const flag of step1Decision.riskFlags) {
        if (
          flag === 'money' ||
          flag === 'personnel' ||
          flag === 'external_commitment' ||
          flag === 'irreversible'
        ) {
          riskFlagSet.add(flag)
        }
      }
    }
    finalCitations = normalizeSelectedCitations(step1Decision.selectedCitationIds, publicCitations)
  }

  let clarifications: ClarificationOption[] = []
  let nextClarifyRounds = 0
  const nextConditions: KnowledgeConditions = { ...understanding.conditions }

  if (inClarificationStage) {
    const llmOptions = sanitizeLlmClarifications(step1Decision?.clarifications)
    clarifications =
      llmOptions.length > 0 && rawMissingConditions.length === 0
        ? llmOptions
        : buildContextualClarifications({
            prompt: effectiveQuery,
            missingConditions: rawMissingConditions,
          })

    if (!followUp) {
      followUp = '能具体说说当时是什么情况或哪个校区吗？点下面的常见情形也可以。'
    }

    // 模糊提问或无依据时强制把已选用引用仅保留真正公开发生过的（无匹配时为 []）
    if (understanding.isUnderspecified && publicCitations.length === 0) {
      finalCitations = []
    }

    nextClarifyRounds = nextRoundNumber
    nextConditions.pendingQuestion = effectiveQuery.slice(-1200)
  } else {
    delete nextConditions.pendingQuestion
    nextClarifyRounds = 0
  }

  if (
    noPolicyCommitmentBlock ||
    clarifyCapped ||
    (understanding.intent !== 'social' && (publicCitations.length === 0 || understanding.isUnderspecified))
  ) {
    confidence = 'low'
  } else if (inClarificationStage) {
    confidence = capConfidence(confidence, publicCitations.length > 0 ? 'medium' : 'low')
  }

  const finalRiskFlags = [...riskFlagSet]
  // 处于第 1-5 轮主动追问澄清阶段且无明确高风险/阻断时，先向提问人追问澄清，不提前误报抄送领导
  const pendingLeaderConfirm =
    finalRiskFlags.length > 0 || noPolicyCommitmentBlock || clarifyCapped || (!inClarificationStage && confidence === 'low')

  const answer: RunAnswer = {
    id: `ans_${randomUUID()}`,
    conclusion,
    steps,
    ...(followUp ? { followUp } : {}),
    ...(clarifications.length > 0 ? { clarifications } : {}),
    confidence,
    riskFlags: finalRiskFlags,
    pendingLeaderConfirm,
    citations: finalCitations,
    ...(leaderTrace ? { leaderTrace } : {}),
  }

  ensureNotAborted()
  await input.onTrace('composing')

  let finalText = ''
  if (
    useRemoteModel &&
    understanding.intent !== 'realtime_record' &&
    understanding.intent !== 'social' &&
    step1Used
  ) {
    const streamSystem = [
      '你是领导的数字分身，正在用清晰、自然、真人对话般的口吻直接回复同事提问。',
      '严格基于已锁定结论与步骤展开，禁止编造新承诺、新额度或候选之外的制度条文。',
      '严禁在回复正文中输出“追问环节”、“第几轮追问”、“低把握度”、“Step 1”、“内部原则”等系统过程字眼；需要进一步确认情况时，直接在结尾像真人领导一样自然反问一句即可。',
      inClarificationStage
        ? '当前需要向同事进一步核清背景：先用自然口吻稳妥交代眼下注意边界，然后在结尾自然发问请同事补充关键信息。'
        : '',
      noPolicyCommitmentBlock ? '注意：明确拒绝替领导先行答应赠课或特批优惠。' : '',
    ]
      .filter(Boolean)
      .join('\n')

    const streamUser = [
      `提问：${effectiveQuery}`,
      `已锁定结论：${answer.conclusion}`,
      `分步要求：${answer.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
      answer.followUp ? `追问/补充要求：${answer.followUp}` : '',
      finalCitations.length > 0
        ? `可用依据标题：${finalCitations.map((c) => c.title).join('；')}`
        : '可用依据：暂无直接匹配的已审定规则。',
    ]
      .filter(Boolean)
      .join('\n\n')

    const streamed = await input.gateway.streamText({
      ...(input.modelId ? { modelId: input.modelId } : {}),
      systemPrompt: streamSystem,
      userPrompt: streamUser,
      ...(input.signal ? { signal: input.signal } : {}),
      onDelta: input.onDelta,
    })
    if (streamed && streamed.trim().length > 0) {
      finalText = streamed
    }
  }

  if (!finalText) {
    finalText = formatStreamableReplyText(answer)
    await emitChunkedText(finalText, input.onDelta, input.signal)
  }

  return {
    answer,
    finalText,
    nextConditions,
    nextClarifyRounds,
  }
}
