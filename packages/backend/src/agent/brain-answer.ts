import { randomUUID } from 'node:crypto'
import type { CitationDetail, CitationItem, RunAnswer } from '@leader/shared'
import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import type { AskPipelineInput, AskPipelineOutput } from './ask-pipeline.js'
import type { UnderstandResult } from './understand.js'
import type { KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { buildContextualClarifications } from './ask-clarify.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'
import { composeBrainAnswer } from './brain-response.js'
import { LOCAL_FALLBACK_MODEL_ID } from './model-gateway.js'

export const MAX_BRAIN_CLARIFY_ROUNDS = 5
const conditionLabels: Record<string, string> = { campus: '哪个校区', format: '线上还是线下' }
const safeLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim().slice(0, 320)
const analogicalLine = (text: string) => safeLine(redactAnalogicalSpecifics(text))

function detailToCitation(detail: CitationDetail): CitationItem {
  const { content, highlights: _h, statusLabel: _s, updatedAt: _u, ...rest } = detail
  return { ...rest, ...(rest.snippet !== undefined ? { snippet: rest.snippet } : content ? { snippet: content.slice(0, 480) } : {}) }
}

async function hydrateCitations(
  run: AskPipelineInput, existing: CitationItem[], candidateIds: string[], policy: boolean,
): Promise<CitationItem[]> {
  const byId = new Map(existing.map(item => [item.citationId, item]))
  const viewer = run.viewer.role === 'admin' ? { ...run.viewer, role: 'employee' as const } : run.viewer
  const out: CitationItem[] = []
  const seen = new Set<string>()
  for (const id of candidateIds) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    const cached = byId.get(id)
    if (cached) {
      if (cached.visibility === 'public' && (!policy || cached.kind === 'policy')) out.push(cached)
    } else {
      const res = await run.knowledge.preview(viewer, id).catch(() => ({ status: 'not_found' as const }))
      if (res.status === 'ok' && res.detail.visibility === 'public' && (!policy || res.detail.kind === 'policy')) {
        out.push(detailToCitation(res.detail))
      }
    }
    if (out.length >= 3) break
  }
  return out
}

function choosePrinciples(brain: BrainQuery, known: Record<string, string | undefined>) {
  return brain.matched_cards.filter(card => card.tags.visibility === 'public'
    && (card.card_type === 'judgment' || card.card_type === 'framework')
    && (card.decisive_conditions ?? []).every(key => Boolean(known[key])))
    .sort((a, b) => Number(b.id.startsWith('LOCAL-')) - Number(a.id.startsWith('LOCAL-'))).slice(0, 4)
}

async function selectPrinciples(input: AskPipelineInput, brain: BrainQuery, cards: BrainCard[], question: string) {
  if (!input.gateway.canUseLocalModel?.() || input.modelId === LOCAL_FALLBACK_MODEL_ID || !input.brain) return cards
  const role = input.viewer.role === 'leader' ? 'leader' : 'employee'
  const artifacts = await input.brain.artifacts(role, brain.matched_skills.map(skill => skill.id))
  if (!artifacts.ok) return cards
  try {
    const proposal = await input.gateway.completeJson<{ order?: number[] }>({
      modelId: input.modelId, signal: input.signal,
      systemPrompt: '按情境从公开候选选择适用判断，仅返回 JSON {"order":[0,1]}，不得输出自由文本或其他 ID。',
      userPrompt: JSON.stringify({ question, guidance: artifacts.value.prompt.slice(0, 12000),
        skills: artifacts.value.skills.map(skill => skill.slice(0, 2400)),
        candidates: cards.map((c, index) => ({ index, statement: c.statement })) }),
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
  query: string; rounds: number;
}): Promise<AskPipelineOutput> {
  const { brain, run, knowledge, understanding, query, rounds } = input
  await run.onTrace('gating')
  const policy = understanding.requiresOfficialPolicy
  const official = knowledge.citations.filter(c => c.visibility === 'public' && c.kind === 'policy')
  const publicCitations = knowledge.citations.filter(c => c.visibility === 'public' && (!policy || c.kind === 'policy'))
  const matchingCitations = await hydrateCitations(run, publicCitations, brain.kb_citation_ids, policy)
  const conflict = Boolean(knowledge.conflictDetected) || brain.guardrail_alerts.some(edge => edge.edge_type === 'CONFLICTS')
  const flags = [...new Set([...understanding.riskFlags, ...brain.detected_risks])]
  const highRisk = conflict || flags.length > 0
  const principles = choosePrinciples(brain, understanding.conditions)
  const directCitations = publicCitations.length ? publicCitations
    : (!policy && brain.match_mode === 'direct' ? matchingCitations : [])
  const analogical = !policy && (brain.match_mode === 'analogical' || (brain.match_mode === 'direct'
    && !directCitations.length && principles.some(card => card.id.startsWith('LOCAL-'))))
  const evidence = knowledge.evidence?.policy
  const caseEvidence = knowledge.evidence?.case
  const allowAnalogy = analogical && principles.length > 0 && !highRisk
  const scopedMissing = evidence?.status === 'missing_conditions' ? evidence.missingConditions : []
  const caseMissing = caseEvidence?.status === 'missing_conditions' ? caseEvidence.missingConditions : []
  const missing = [...new Set([...(knowledge.missingConditions ?? []).filter(key => !allowAnalogy || !scopedMissing.includes(key)),
    ...brain.missing_conditions ?? [], ...(!allowAnalogy ? scopedMissing : []), ...(!policy ? caseMissing : [])])]
  const hasBrainEvidence = directCitations.length > 0 || allowAnalogy
    || brain.provisional_references.some(ref => ref.visibility === 'public')
  const underspecified = understanding.isUnderspecified && !hasBrainEvidence
  const provisional = !policy && !highRisk && !underspecified && !missing.length
    && !directCitations.length && !allowAnalogy
    ? [...new Set(brain.provisional_references.filter(ref => ref.visibility === 'public')
      .map(ref => analogicalLine(ref.statement)).filter(Boolean))].slice(0, 2) : []
  const needClarify = !conflict && (missing.length > 0 || underspecified
    || (!policy && !highRisk && !directCitations.length && !allowAnalogy && !provisional.length))
  const clarifying = needClarify && rounds < MAX_BRAIN_CLARIFY_ROUNDS
  const answer: RunAnswer = { id: `ans_${randomUUID()}`, conclusion: '', steps: [], confidence: 'low',
    citations: [], pendingLeaderConfirm: false, riskFlags: flags }
  if (needClarify) {
    if (clarifying) {
      const labels = missing.map(key => conditionLabels[key] ?? key).join('、')
      answer.conclusion = '目前的信息还不足以确定适用办法，先别急着拍板。'
      answer.followUp = labels ? `能补充一下：${labels}？` : '能说清楚当前情况和你需要决定的具体事项吗？'
      const options = buildContextualClarifications({ prompt: query, missingConditions: missing })
      answer.clarifications = options.length ? options
        : [{ id: 'brain-context', label: '补充适用条件', fill: '需要补充的适用条件是：' }]
      answer.pendingLeaderConfirm = highRisk
    } else {
      answer.conclusion = '现有信息还不足以给出确定口径，先把已核实的情况交给主管或领导确认。'
      answer.pendingLeaderConfirm = true
    }
  } else if (highRisk || (policy && !official.length)) {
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
  } else if (analogical && principles.length) {
    answer.conclusion = '没有可以直接套用的原案，可以参考类似情况的处理方式。'
    const chosen = await selectPrinciples(run, brain, principles, query)
    answer.steps = [...new Set(chosen.map(card => analogicalLine(card.statement)).filter(Boolean))].slice(0, 3)
    answer.confidence = 'medium'
    answer.citations = matchingCitations.slice(0, 3)
  } else {
    const evidenceItems: CitationItem[] = (policy ? official : directCitations).slice(0, 3)
    answer.conclusion = '先按以下已核验的依据处理，再确认是否有特殊情况。'
    answer.steps = evidenceItems.map(c => safeLine(c.snippet || c.title))
    answer.citations = evidenceItems
    answer.confidence = evidenceItems.some(c => c.kind === 'policy') ? 'high' : 'medium'
  }
  const nextConditions = { ...understanding.conditions }
  if (clarifying) nextConditions.pendingQuestion = query.slice(-1200)
  else delete nextConditions.pendingQuestion
  await run.onTrace('composing')
  const finalText = await composeBrainAnswer(run, brain, answer, query)
  return { answer, finalText, nextConditions, nextClarifyRounds: clarifying ? rounds + 1 : 0 }
}
