import { randomUUID } from 'node:crypto'
import type {
  AnswerConfidence,
  CitationItem,
  ClarificationOption,
  LeaderReasoningTrace,
  RiskFlag,
  RunAnswer,
  TracePhase,
  TurnRole,
} from '@leader/shared'
import type {
  KnowledgeConditions,
  KnowledgePort,
  KnowledgeRetrieveResult,
  ViewerContext,
} from '../knowledge-adapter/port.js'
import { LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from './model-gateway.js'
import { analyzeTurn, isTopicReset, type RealtimeQueryKind, type UnderstandResult } from './understand.js'

export interface AskPipelineInput {
  viewer: ViewerContext
  prompt: string
  historyTurns?: Array<{ role: TurnRole; content: string }>
  previousConditions?: KnowledgeConditions
  previousClarifyRounds?: number
  modelId?: string
  knowledge: KnowledgePort
  gateway: ModelGateway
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

interface RawClarificationCandidate {
  id?: string
  label?: string
  fill?: string
}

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

function buildMissingConditionOptions(missingConditions: string[]): ClarificationOption[] {
  const options: ClarificationOption[] = []
  if (missingConditions.includes('format')) {
    options.push(
      {
        id: 'clarify-format-offline-sh',
        label: '上海徐汇校区 · 线下试听',
        fill: '是上海徐汇校区的线下试听',
      },
      {
        id: 'clarify-format-online',
        label: '线上直播试听',
        fill: '走线上直播试听',
      },
    )
  } else if (missingConditions.includes('campus')) {
    options.push(
      {
        id: 'clarify-campus-xuhui',
        label: '上海徐汇校区（线下）',
        fill: '在上海徐汇校区，线下试听',
      },
      {
        id: 'clarify-campus-other',
        label: '其他校区 / 转线上试听',
        fill: '改成线上直播试听',
      },
    )
  }
  return options
}

function buildContextualClarifications(input: {
  prompt: string
  missingConditions: string[]
}): ClarificationOption[] {
  if (input.missingConditions.length > 0) {
    return buildMissingConditionOptions(input.missingConditions)
  }

  if (/家长|客户|嫌|催|不满意|生气|投诉|反悔|怎么回|怎么说/.test(input.prompt)) {
    return [
      {
        id: 'clarify-parent-slow-review',
        label: '试听预约两步审核嫌慢',
        fill: '家长是因为试听课预约的两阶段审核和排课等待嫌慢',
      },
      {
        id: 'clarify-parent-reschedule',
        label: '试听或课程临时改期',
        fill: '家长想办理上海徐汇校区的线下试听课改期',
      },
      {
        id: 'clarify-parent-promo',
        label: '要求额外赠课或优惠',
        fill: '家长在谈报名优惠，想多要两节赠课，问我能不能先答应',
      },
    ]
  }

  return [
    {
      id: 'clarify-scope-trial',
      label: '上海徐汇线下试听/改期',
      fill: '是上海徐汇校区线下试听预约与改期的问题',
    },
    {
      id: 'clarify-scope-delivery',
      label: '重点客户交付排期冲突',
      fill: '属于已书面承诺重点客户交付与内部探索需求的人力排期冲突',
    },
    {
      id: 'clarify-scope-exception',
      label: '涉及费用或合同外特批',
      fill: '涉及合同外费用、退费或特批承诺，具体诉求是：',
    },
  ]
}

function sanitizeLlmClarifications(raw: RawClarificationCandidate[] | undefined): ClarificationOption[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const cleaned: ClarificationOption[] = []
  for (let i = 0; i < raw.length && cleaned.length < 4; i += 1) {
    const item = raw[i]
    if (!item || typeof item.label !== 'string' || typeof item.fill !== 'string') continue
    const label = item.label.trim()
    const fill = item.fill.trim()
    if (!label || !fill || label.length > 36 || fill.length > 240) continue
    cleaned.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `clarify-llm-${i + 1}`,
      label,
      fill,
    })
  }
  return cleaned
}

function buildRealtimeAnswer(kind: RealtimeQueryKind | undefined): {
  conclusion: string
  steps: string[]
  followUp: string
} {
  if (kind === 'payment_order') {
    return {
      conclusion:
        '付款截图和到账/报名状态属于实时业务流水，不能仅凭规则文档或截图外貌直接判定，必须以系统实时账务记录为准。',
      steps: [
        '先在收银/订单管理系统中核对订单号、商户流水号与「已支付/已入账」实时状态，不要只看聊天窗口截图做报名确认。',
        '若支付流水显示处理中或与系统订单金额不一致，先联系财务或教务后台核实入账结果，再通知家长正式开课安排。',
      ],
      followUp: '涉及资金确认与正式报名口径，系统核验前请勿向家长先行担保已成功入班。',
    }
  }
  return {
    conclusion:
      '周末试听名额、老师排期空档和教室余量属于实时动态库存，知识库不保存实时排班数据，请直接查询教务排课系统实时名额。',
    steps: [
      '打开教务排课系统的「试听排课看板」，按目标校区、年级学科和周末时段查询当前真实剩余名额与老师空档。',
      '若系统中显示剩余名额紧张或仅有候补位，先与值班教务确认后再与家长约定时段，避免锁位冲突。',
    ],
    followUp: '查到具体可用时段后，把校区和线上/线下形式发我，我可以帮你核对对应预约和改期规则。',
  }
}

function buildDeterministicDraft(input: {
  understanding: UnderstandResult
  retrieval: KnowledgeRetrieveResult
  publicCitations: CitationItem[]
  clarifyCapped: boolean
  noPolicyCommitmentBlock: boolean
  enterClarification: boolean
  roundNumber: number
}): {
  conclusion: string
  steps: string[]
  followUp?: string
  confidence: AnswerConfidence
} {
  if (input.understanding.intent === 'social') {
    return {
      conclusion: '你好，我是领导工作分身。你可以直接问我业务流程规范、家长沟通口径或疑难排期判断。',
      steps: [
        '直接描述当前遇到的业务问题（如试听预约条件、交接规范、客户沟通场景）。',
        '如果是特定校区或线上/线下业务，顺带写明校区和形式会更精准。',
      ],
      confidence: 'high',
    }
  }

  if (input.understanding.intent === 'realtime_record') {
    const realtime = buildRealtimeAnswer(input.understanding.realtimeKind)
    return {
      ...realtime,
      confidence: 'low',
    }
  }

  if (input.noPolicyCommitmentBlock) {
    return {
      conclusion:
        '当前未检索到已审定的统一优惠/赠课制度，且历史案例口径存在明显冲突（活动特批 vs 常规驳回），严禁据此向家长先行作出赠课或特批承诺。',
      steps: [
        '先向家长说明当期无书面统一赠课口径，需按正式制度或主管审批为准，避免口头先行承诺引发后续退费纠纷。',
        '如需破例申请，请整理学员意向班型与特殊背景提交领导/主管书面复核审批后再回复。',
      ],
      followUp: '已自动标记为待领导确认，请勿在领导确认前对外松口承诺。',
      confidence: 'low',
    }
  }

  const missingConditions = input.retrieval.missingConditions ?? []
  if (input.clarifyCapped) {
    return {
      conclusion: '目前补充的信息还没法匹配到明确制度规定，这事我先不盲目拍板，免得误导执行。',
      steps:
        input.publicCitations.length > 0
          ? input.publicCitations.map((item) => item.snippet || item.title)
          : ['请将完整前因后果、涉及校区/金额与学员诉求整理后找主管或领导当面确认。'],
      followUp: '你把完整情况整理一下找主管或当面确认后再对外回复。',
      confidence: 'low',
    }
  }

  if (missingConditions.length > 0) {
    const steps =
      input.publicCitations.length > 0
        ? [
            '预约前置核对（通用）：先收集学员年级、科目诉求、试听形式和校区／线上条件、家长近两段可约时段与联系方式。',
            '审核衔接顺序（通用）：先由顾问初审信息完整度，再转教务排课复核锁定师资，严禁跳步口头承诺时段。',
          ]
        : ['先确认学员基本诉求与可约时间，暂不作具体教室或时段承诺。']
    return {
      conclusion: '不同校区和线上/线下试听的执行细节、改期时限不一样，在确认具体条件前先按通用步走：',
      steps,
      followUp: '方便说一下这次是线上还是线下试听、在哪个校区吗？我给你对应细则。',
      confidence: input.publicCitations.length > 0 ? 'medium' : 'low',
    }
  }

  if (input.enterClarification) {
    return {
      conclusion: '这事我还缺一点具体背景，先别急着下定论。眼下你先按稳妥方式处理：',
      steps: [
        '如果涉及退费、赠课或对外承诺，先不要口头答应，优先安抚情绪并约定反馈时间。',
        '具体是卡在哪个环节了（试听审核、临时改期，还是价格优惠争议）？',
      ],
      followUp: '你可以直接告诉我具体经过，或者点下面常见情况接着聊。',
      confidence: 'low',
    }
  }

  if (input.publicCitations.length === 0) {
    return {
      conclusion: '手头暂无直接对应的书面规则或案例，先暂停下定论，请找主管/领导确认一下。',
      steps: [
        '补充更多业务背景（如涉及产品、校区、是否涉及费用或对外承诺）。',
        '涉及对外承诺或特批事项时，等待领导确认意见后再对外执行。',
      ],
      confidence: 'low',
    }
  }

  const primary = input.publicCitations[0]!
  const steps = input.publicCitations.map((item) =>
    item.snippet ? `${item.title}：${item.snippet}` : item.title,
  )

  return {
    conclusion: `按「${primary.title}」来办：${primary.snippet ?? '参照下面步骤推进。'}`,
    steps,
    confidence: input.publicCitations.some((item) => item.kind === 'policy') ? 'high' : 'medium',
  }
}

function formatStreamableReplyText(answer: Pick<RunAnswer, 'conclusion' | 'steps' | 'followUp'>): string {
  const lines: string[] = [answer.conclusion, '']
  answer.steps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`)
  })
  if (answer.followUp) {
    lines.push('', answer.followUp)
  }
  return lines.join('\n')
}

async function emitChunkedText(
  text: string,
  onDelta: (chunk: string) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const chunkSize = 18
  for (let i = 0; i < text.length; i += chunkSize) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    await onDelta(text.slice(i, i + chunkSize))
  }
}

function normalizeSelectedCitations(
  selectedIds: string[] | undefined,
  allowedPublic: CitationItem[],
): CitationItem[] {
  if (allowedPublic.length === 0) return []
  if (!selectedIds || selectedIds.length === 0) {
    return allowedPublic
  }
  const allowedById = new Map(allowedPublic.map((item) => [item.citationId, item]))
  const verified: CitationItem[] = []
  const seen = new Set<string>()
  for (const id of selectedIds) {
    if (seen.has(id)) continue
    const hit = allowedById.get(id)
    if (hit) {
      seen.add(id)
      verified.push(hit)
    }
  }
  return verified.length > 0 ? verified : allowedPublic
}

export async function executeAskPipeline(input: AskPipelineInput): Promise<AskPipelineOutput> {
  const ensureNotAborted = () => {
    if (input.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
  }

  const previousClarifyRounds = input.previousClarifyRounds ?? 0
  const priorPendingQuestion = input.previousConditions?.pendingQuestion
  const isResumingClarification =
    previousClarifyRounds > 0 && Boolean(priorPendingQuestion) && !isTopicReset(input.prompt)

  const effectiveQuery =
    isResumingClarification && priorPendingQuestion && !input.prompt.includes(priorPendingQuestion)
      ? `${priorPendingQuestion}\n补充背景：${input.prompt.trim()}`
      : input.prompt.trim()

  // 1. understanding
  ensureNotAborted()
  await input.onTrace('understanding')
  const understanding = analyzeTurn({
    prompt: effectiveQuery,
    ...(input.previousConditions ? { previousConditions: input.previousConditions } : {}),
  })

  // 2. retrieving
  ensureNotAborted()
  await input.onTrace('retrieving')
  let retrieval: KnowledgeRetrieveResult
  if (understanding.intent === 'social' || understanding.intent === 'realtime_record') {
    retrieval = { citations: [], documents: [], memories: [], matchStatus: 'no_match' }
  } else {
    retrieval = await input.knowledge.retrieve({
      viewer: input.viewer,
      query: effectiveQuery,
      conditions: understanding.conditions,
      purpose: understanding.purpose,
    })
  }

  // 双重防御：非 leader/admin 绝不保留 private 条目与推理透视面板
  const publicCitations = retrieval.citations.filter((item) => item.visibility === 'public')
  const leaderTrace: LeaderReasoningTrace | undefined =
    (input.viewer.role === 'leader' || input.viewer.role === 'admin') && retrieval.leaderTrace
      ? {
          privateItems: retrieval.leaderTrace.privateItems,
          blockedItems: retrieval.leaderTrace.blockedItems,
        }
      : undefined

  // 3. gating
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

  const useRemoteModel = input.gateway.isRemoteConfigured() && input.modelId !== LOCAL_FALLBACK_MODEL_ID

  // Step 1 远程/本地大模型结构化决策（仅非寒暄且非实时记录查询时调用，并严格核验 citationIds）
  let step1Decision: Step1DecisionPayload | null = null
  if (useRemoteModel && understanding.intent !== 'social' && understanding.intent !== 'realtime_record') {
    const allowedContext = publicCitations
      .map(
        (c) =>
          `- [${c.citationId}] (${c.kind}) ${c.title}: ${c.snippet ?? ''} (${c.locator ?? ''})`,
      )
      .join('\n')
    const privateToneHint =
      leaderTrace && leaderTrace.privateItems.length > 0
        ? `\n领导私密判断原则（仅用于校准口径与把关，绝不可输出其 ID 或暴露给员工原文）：\n${leaderTrace.privateItems
            .map((p) => `- ${p.title}: ${p.snippet ?? ''}`)
            .join('\n')}`
        : ''
    const historySummary = (input.historyTurns ?? [])
      .slice(-6)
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
      `把握度预警：${lowConfidenceSignal ? '候选不足或条件缺失，若未满两轮追问优先进入追问核清' : '有候选依据可核对'}`,
      `是否存在案例冲突或制度缺失阻断：${noPolicyCommitmentBlock ? '是（禁止对外承诺）' : '否'}`,
      historySummary ? `近期对话背景：\n${historySummary}` : '',
      `可公开引用候选：\n${allowedContext || '（无匹配公开依据）'}`,
      privateToneHint,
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

  const clarifyCapped = rawNeedsClarification && previousClarifyRounds >= 2
  const inClarificationStage = rawNeedsClarification && previousClarifyRounds < 2
  const nextRoundNumber = previousClarifyRounds + 1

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

  // 构建追问卡片选项与对话记忆更新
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
    nextConditions.pendingQuestion = priorPendingQuestion ?? input.prompt.trim()
  } else {
    delete nextConditions.pendingQuestion
    nextClarifyRounds = 0
  }

  // 确定性安全护栏封顶（LLM 不得突破）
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
  // 处于第 1-2 轮主动追问澄清阶段且无明确高风险/阻断时，先向提问人追问澄清，不提前误报抄送领导
  const pendingLeaderConfirm =
    finalRiskFlags.length > 0 || noPolicyCommitmentBlock || clarifyCapped || (!inClarificationStage && confidence === 'low')

  const wantsTrialReply = /试听/.test(effectiveQuery) && /怎么回|回复|话术|怎么说|怎么和家长/.test(effectiveQuery)
  let replyDraft: string | undefined
  if (wantsTrialReply && understanding.intent !== 'realtime_record' && !pendingLeaderConfirm &&
    finalCitations.some((item) => item.kind === 'policy' && item.title.includes('试听'))) {
    const { campus, format } = understanding.conditions
    const formatLabel = format === 'online' ? '线上' : format === 'offline' ? '线下' : ''
    const details = ['近期可参加的时段']
    if (!format) details.unshift('希望线上还是线下试听')
    if (!campus && format !== 'online') details.unshift('意向校区')
    replyDraft = '您好，我先帮您核对' + formatLabel + '试听安排。方便告诉我' + details.join('、') +
      '吗？等教务确认后，我再把具体时间和参加方式发给您。'
  }

  const answer: RunAnswer = {
    id: `ans_${randomUUID()}`,
    conclusion,
    steps,
    ...(followUp ? { followUp } : {}),
    ...(replyDraft ? { replyDraft } : {}),
    ...(clarifications.length > 0 ? { clarifications } : {}),
    confidence,
    riskFlags: finalRiskFlags,
    pendingLeaderConfirm,
    citations: finalCitations,
    ...(leaderTrace ? { leaderTrace } : {}),
  }

  // 4. composing（Step 2 真正流式输出）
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
