import { randomUUID } from 'node:crypto'
import type { RunAnswer } from '@leader/shared'
import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import type { AskPipelineInput, AskPipelineOutput } from './ask-pipeline.js'
import type { UnderstandResult } from './understand.js'
import type { KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { buildContextualClarifications, MISSING_CONDITION_QUESTIONS } from './ask-clarify.js'
import { analogicalActions, cardApplies, choosePrinciples, isPrinciple, transferredRisks } from './brain-candidates.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'
import { analogicalDraft, createEvidenceResolver } from './brain-evidence.js'
import { composeBrainAnswer } from './brain-response.js'
import { buildTrialReplyDraft } from './ask-draft.js'
import { generateOpenClarification } from './open-clarification.js'
import { LOCAL_FALLBACK_MODEL_ID } from './model-gateway.js'

export const MAX_BRAIN_CLARIFY_ROUNDS = 5
const conditionLabels: Record<string, string> = {
  campus: '哪个校区',
  format: '线上还是线下',
  refundStage: '是否已开课',
  refundTask: '查退款材料、金额还是进度',
  courseType: '课程或班型',
  learnerGroup: '学员类型',
}
const safeLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim().slice(0, 320).replace(/【[^】]*$/u, '').trim()
const analogicalLine = (text: string) => safeLine(redactAnalogicalSpecifics(text))
const cleanDirectSnippet = (text: string) => {
  if (!/【(?:聊天记录|联系人|日期|姓名|图片或表情|表情)】|\*\*(?:老师|学生)\*\*/u.test(text)) return text
  return text
    .replace(/(?:^|[\r\n\s]+)-\s*\*?【(?:聊天记录|联系人|日期|图片或表情|表情|表格附件[^】]*)】\*?/gu, ' ')
    .replace(/(?:^|[\r\n\s]+)-\s*\*\d{1,2}:\d{2}(?::\d{2})?\*/gu, ' ')
    .replace(/(?:^|[\r\n\s]+)-\s*\*\*(老师|学生)\*\*\s*/gu, ' $1：')
    .replace(/【(?:姓名|联系人|图片或表情|表情|链接或账号已隐去|已隐去)】/gu, '')
    .replace(/(?:^|\s)-\s+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

async function selectPrinciples(input: AskPipelineInput, brain: BrainQuery, cards: BrainCard[], question: string) {
  if (!input.gateway.canUseLocalModel?.() || input.modelId === LOCAL_FALLBACK_MODEL_ID || !input.brain) return cards
  const artifacts = await input.brain.artifacts('employee', brain.matched_skills.map(skill => skill.id))
  if (!artifacts.ok) return cards
  try {
    const proposal = await input.gateway.completeJson<{ order?: number[] }>({
      modelId: input.modelId, signal: input.signal, localOnly: true,
      systemPrompt: '按情境从公开候选选择适用判断，仅返回 JSON {"order":[0,1]}，不得输出自由文本或其他 ID。',
      userPrompt: JSON.stringify({ question, guidance: artifacts.value.prompt.slice(0, 12000),
        skills: artifacts.value.skills.map(skill => skill.slice(0, 2400)),
        candidates: cards.map((c, index) => ({ index, actions: analogicalActions(c) })) }),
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
  run: AskPipelineInput; brain: BrainQuery; knowledge: KnowledgeRetrieveResult; understanding: UnderstandResult;
  query: string; relatedQuestion?: string; rounds: number; retrievalMs?: number
}): Promise<AskPipelineOutput> {
  const { brain, run, knowledge, understanding, query, relatedQuestion, rounds, retrievalMs } = input
  const policy = understanding.requiresOfficialPolicy
  const resolver = createEvidenceResolver(run, knowledge.citations, understanding.conditions)
  const liveIds = knowledge.citations.filter(c => c.visibility === 'public').slice(0, 16).map(c => c.citationId)
  const liveMatches = await resolver.hydrateCitations(liveIds)
  const historicalAnalogy = !policy && brain.match_mode === 'analogical'
  const applicable = brain.matched_cards.filter(c => c.tags.visibility === 'public'
    && cardApplies(c, understanding.conditions, historicalAnalogy))
  const verifiedCards = await resolver.eligibleCards(applicable, historicalAnalogy ? 'analogy' : 'answer')
  const directIds = new Set(brain.direct_seed_ids ?? [])
  const directSeedCards = verifiedCards.filter(c => directIds.has(c.id))
  const directMatches = await resolver.hydrateCitations(directSeedCards.flatMap(c => c.kb_citation_ids ?? []))
  const official = [...new Map([...directMatches, ...liveMatches].filter(c => c.kind === 'policy')
    .map(c => [c.citationId, c])).values()]
  const conflict = Boolean(knowledge.conflictDetected) || brain.guardrail_alerts.some(edge => edge.edge_type === 'CONFLICTS')
  const usableLive = brain.match_mode === 'analogical'
    ? liveMatches.filter(c => !(c.kind === 'case' && /聊天截图转录/u.test(c.title)))
    : liveMatches
  const directCitations = policy ? official : (directMatches.length ? directMatches : usableLive)
  const directRisksOnlyFromCases = brain.match_mode === 'direct' && directSeedCards.length > 0
    && directSeedCards.every(c => !c.tags?.risks?.length || c.id.startsWith('CASE-') || c.id === 'SELF-ARCH-04')
  const hasLocalFallback = !policy && brain.match_mode === 'direct' && !directCitations.length
    && verifiedCards.some(c => c.id.startsWith('LOCAL-') && isPrinciple(c) && analogicalActions(c).length > 0)
  const caseAllowedPurpose = understanding.purpose === 'case' || understanding.purpose === 'fact'
    || understanding.scenario === 'trial' || understanding.scenario === 'course_service'
    || /请假|急诊|生病|补课|顺延|停课|暂停|复课|恢复上课|改期|调期/u.test(query)
  const useQueryRisks = brain.match_mode === 'analogical' || hasLocalFallback
    || (caseAllowedPurpose && !policy && understanding.riskFlags.length === 0 && directRisksOnlyFromCases)
  const brainRisks = useQueryRisks ? (brain.query_risks ?? brain.detected_risks) : brain.detected_risks
  const cleanNonPolicy = !policy && understanding.riskFlags.length === 0 && brainRisks.length === 0
  const preferCases = cleanNonPolicy && caseAllowedPurpose
  const actionOptions = cleanNonPolicy ? { query, stripPricingTerms: true } : undefined
  const principles = choosePrinciples(brain, understanding.conditions, verifiedCards, { preferCases })
    .filter(card => analogicalActions(card, actionOptions).length)
  const directTranscriptCases = !policy && brain.match_mode === 'direct' && cleanNonPolicy && directSeedCards.length > 0
    && directSeedCards.every(c => c.id.startsWith('CASE-') && c.card_type === 'case_summary')
    && directSeedCards.some(c => Boolean(c.response && /(?:^|\n)\s*-\s*\*\*老师\*\*/u.test(c.response)))
  const analogical = !policy && (brain.match_mode === 'analogical' || directTranscriptCases
    || (brain.match_mode === 'direct' && !directCitations.length && principles.some(card => card.id.startsWith('LOCAL-'))))
  const evidence = knowledge.evidence?.policy
  const caseEvidence = knowledge.evidence?.case
  const analogicalCandidates = directTranscriptCases ? directSeedCards : principles
  const draft = analogicalDraft(analogical ? analogicalCandidates : [], actionOptions)
  const availableAnalogy = draft.steps.length > 0
  const directPolicy = brain.match_mode === 'direct' && directMatches.some(c => c.kind === 'policy')
  const queryHighRisk = conflict || understanding.riskFlags.length > 0 || brainRisks.length > 0
  const underspecified = understanding.isUnderspecified && !directPolicy
    && !(queryHighRisk && understanding.riskFlags.includes('external_commitment'))
  const speculativeTransfer = underspecified && !queryHighRisk && rounds < MAX_BRAIN_CLARIFY_ROUNDS
  const riskOptions = { ignoreCaseTranscriptRisks: cleanNonPolicy }
  const flags = [...new Set([...understanding.riskFlags, ...brainRisks,
    ...(speculativeTransfer ? [] : transferredRisks(draft.used, riskOptions))])]
  const highRisk = conflict || flags.length > 0
  const allowAnalogy = availableAnalogy && !highRisk
  const hasDirectAnswer = !policy && brain.match_mode === 'direct' && directMatches.length > 0
    && !(brain.missing_conditions?.length)
  const hasBrainSupport = availableAnalogy || hasDirectAnswer
  const scopedMissing = evidence?.status === 'missing_conditions' ? evidence.missingConditions : []
  const caseMissing = caseEvidence?.status === 'missing_conditions' ? caseEvidence.missingConditions : []
  const missing = [...new Set([...(hasBrainSupport ? [] : (knowledge.missingConditions ?? [])),
    ...brain.missing_conditions ?? [], ...(!hasBrainSupport ? scopedMissing : []),
    ...(!policy && !hasBrainSupport ? caseMissing : [])])]
  const provisional = !policy && !highRisk && !underspecified && !missing.length
    && !directCitations.length && !allowAnalogy
    ? [...new Set(brain.provisional_references.filter(ref => ref.visibility === 'public')
      .map(ref => analogicalLine(ref.statement)).filter(Boolean))].slice(0, 2) : []
  const needClarify = !conflict && (missing.length > 0 || underspecified
    || (!policy && !highRisk && !directCitations.length && !allowAnalogy && !provisional.length))
  const clarifying = needClarify && rounds < MAX_BRAIN_CLARIFY_ROUNDS

  await run.onTrace('gating', {
    candidateCount: liveMatches.length,
    documentCount: knowledge.documents?.length,
    memoryCount: knowledge.memories?.length,
    scenario: understanding.scenario,
    task: understanding.task,
    purpose: understanding.purpose,
    conditionKeys: Object.keys(understanding.conditions)
      .filter(k => k !== 'task' && k !== 'scenario' && k !== 'pendingQuestion' && k !== 'activeQuestion'),
    missingConditions: missing,
    conflict,
    exclusions: knowledge.diagnostics?.exclusions,
    ...(retrievalMs !== undefined ? { retrievalMs } : {}),
    citations: liveMatches.map(({ citationId, version }) => ({ citationId, ...(version ? { version } : {}) })),
  })

  const guarded = conflict || ((highRisk || policy) && !official.length)
  const kind: NonNullable<RunAnswer['kind']> = needClarify
    ? (clarifying ? 'needs_more_info' : 'needs_verification')
    : guarded ? 'needs_verification'
    : provisional.length ? 'insufficient' : 'answered'
  const answer: RunAnswer = {
    id: `ans_${randomUUID()}`, kind, conclusion: '', steps: [], confidence: 'low',
    citations: [], pendingLeaderConfirm: false, riskFlags: flags,
  }
  const open = clarifying && !missing.length ? await generateOpenClarification(run) : undefined
  let protectSteps = true
  if (needClarify) {
    if (clarifying) {
      const labels = missing.map(key => conditionLabels[key] ?? key).join('、')
      answer.conclusion = open?.value?.followUp ?? '目前的信息还不足以确定适用办法，先别急着拍板。'
      answer.followUp = open?.value?.followUp ?? (missing.length === 1 && MISSING_CONDITION_QUESTIONS[missing[0]!]
        ? MISSING_CONDITION_QUESTIONS[missing[0]!]
        : labels ? `能补充一下：${labels}？` : '能说清楚当前情况和你需要决定的具体事项吗？')
      const options = open?.value?.clarifications ?? buildContextualClarifications(missing)
      answer.clarifications = options.length ? options
        : [{ id: 'brain-context', label: '补充适用条件', fill: '需要补充的适用条件是：' }]
      answer.pendingLeaderConfirm = highRisk
    } else {
      answer.conclusion = '现有信息还不足以给出确定口径，先把已核实的情况交给主管或领导确认。'
      answer.pendingLeaderConfirm = true
    }
  } else if (guarded) {
    answer.conclusion = conflict ? '现有依据口径冲突，先不要对外承诺。'
      : policy && !official.length ? '没有核实到适用的现行制度原文，不能用案例代替正式规定。'
      : '这件事先核实书面依据和审批权限，不要代为承诺。'
    answer.steps = ['把具体诉求、适用范围和已核实事实整理清楚。', '提交负责人核实当前口径，确认后再回复。']
    answer.pendingLeaderConfirm = true
    answer.citations = official.slice(0, 3)
  } else if (provisional.length) {
    answer.conclusion = '目前只有待确认的参考，不能当作正式口径。'
    answer.steps = provisional.map(statement => `待确认参考：${statement}`)
    answer.followUp = '如果要据此执行，先请负责人确认。'
  } else if (allowAnalogy) {
    const safe = analogicalCandidates.filter(card => transferredRisks([card], riskOptions).length === 0)
    const chosen = await selectPrinciples(run, brain, safe, query)
    const selected = analogicalDraft(chosen, actionOptions)
    const usedCase = cleanNonPolicy && selected.used.some(card => card.id.startsWith('CASE-'))
    const valueFocus = /价格|贵|值不值|值得|性价比|便宜|对比|跟同行|别家|基础.{0,4}差|不敢开口|跟不上|零基础/u.test(query)
    answer.conclusion = usedCase
      ? understanding.purpose === 'fact'
        ? '以下是公开案例里对课程阶段和教学安排的参考说明（最新班型与开班细则以现行书面课表为准）。'
        : valueFocus
          ? '这类沟通异议可以先聚焦课程和教学价值，参考以下公开成交案例里的表达思路（具体收费与活动口径以现行书面标准为准）。'
          : '这类情况可以参考以下公开成交案例里的处理和表达思路（涉及正式协议、收费与活动口径仍以现行书面标准为准）。'
      : '没有可以直接套用的原案，可以参考类似情况的处理方式。'
    answer.steps = selected.steps
    answer.confidence = 'medium'
    const references = await resolver.hydrateCitations(selected.sourceIds, 'analogy')
    protectSteps = selected.used.some(card => !isPrinciple(card))
      || references.some(c => c.snippet && selected.steps.some(step => c.snippet?.includes(step)))
    answer.citations = references.slice(0, 3).map(({ snippet: _sourceSpecifics, ...citation }) => citation)
  } else {
    const pool = highRisk ? official : directCitations
    const isOcrNote = (c: { snippet?: string }) => /按截图顺序整理|文字为\s*OCR\s*初稿|文字分辨率不足|原截图左侧标为学生|无法判断消息位置时直接保留正文|同图也出现在/u.test(c.snippet || '')
    const cleanPool = pool.filter(c => !isOcrNote(c))
    const fallbackPool = !highRisk && !cleanPool.length ? liveMatches.filter(c => !isOcrNote(c)) : []
    const evidenceItems = (cleanPool.length ? cleanPool : fallbackPool.length ? fallbackPool : pool).slice(0, 3)
    answer.conclusion = highRisk
      ? '先按以下已核验的现行制度原文执行，涉及费用或对外口径请在操作前复核。'
      : '先按以下已核验的依据处理，再确认是否有特殊情况。'
    answer.steps = evidenceItems.map(c => safeLine(cleanDirectSnippet(c.snippet || c.title)))
    answer.citations = evidenceItems
    answer.confidence = evidenceItems.some(c => c.kind === 'policy') ? 'high' : 'medium'
    answer.pendingLeaderConfirm = highRisk
  }
  const replyDraft = buildTrialReplyDraft({
    understanding, kind: answer.kind, citations: answer.citations,
    effectiveQuery: query, pendingLeaderConfirm: answer.pendingLeaderConfirm,
  })
  if (replyDraft) answer.replyDraft = replyDraft
  const nextConditions = { ...understanding.conditions }
  nextConditions.activeQuestion = ((!understanding.topicReset && relatedQuestion) || run.prompt.trim()).slice(0, 400)
  if (clarifying) nextConditions.pendingQuestion = query.slice(-1200)
  else delete nextConditions.pendingQuestion
  const finalText = await composeBrainAnswer(run, brain, answer, query, allowAnalogy ? 'analogy' : 'evidence', protectSteps, open?.reason)
  return { answer, finalText, nextConditions, nextClarifyRounds: clarifying ? rounds + 1 : 0 }
}
