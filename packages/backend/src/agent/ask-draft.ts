import type { CitationItem, RunAnswer } from '@leader/shared'
import type { KnowledgePurpose, KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import { MISSING_CONDITION_QUESTIONS } from './ask-clarify.js'
import type { RealtimeQueryKind, UnderstandResult } from './understand.js'

function buildRealtimeAnswer(kind: RealtimeQueryKind | undefined): {
  conclusion: string
  steps: string[]
  followUp: string
} {
  if (kind === 'refund_status') {
    return {
      conclusion: '退款审批与到账进度需要查这笔退款的实时记录。目前问答还没有读到该笔记录。',
      steps: ['请用订单号或退款单号在有权限的退款或财务工作台核对状态。'],
      followUp: '如果你没有查看权限，请由经办教务或财务核实后再通知家长。',
    }
  }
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

export function eligibleCitations(retrieval: KnowledgeRetrieveResult, purpose: KnowledgePurpose): CitationItem[] {
  if (retrieval.matchStatus === 'no_match') return []
  return retrieval.citations.filter((item) => {
    if (item.visibility !== 'public' || !item.snippet?.trim() || item.kind === 'judgment') return false
    if (purpose !== 'mixed' && item.kind !== purpose) return false
    const state = retrieval.evidence?.[item.kind]?.status
    return state === undefined || state === 'candidates'
  })
}

export function pickFallbackCitations(citations: CitationItem[], purpose: KnowledgePurpose): CitationItem[] {
  if (purpose !== 'mixed') return citations.slice(0, 1)
  const policy = citations.find(item => item.kind === 'policy')
  const example = citations.find(item => item.kind === 'case')
  return [...(policy ? [policy] : []), ...(example ? [example] : [])]
}

export function buildDeterministicDraft(input: {
  understanding: UnderstandResult
  missingConditions: string[]
  citations: CitationItem[]
  kind: NonNullable<RunAnswer['kind']>
  verifiedRecord?: string
  clarifyCapped: boolean
  conflict: boolean
  noPolicyCommitmentBlock: boolean
}): Pick<RunAnswer, 'conclusion' | 'steps' | 'followUp' | 'confidence'> {
  if (input.understanding.intent === 'realtime_record') {
    if (input.verifiedRecord) {
      return { conclusion: input.verifiedRecord, steps: [], confidence: 'high' }
    }
    return { ...buildRealtimeAnswer(input.understanding.realtimeKind), confidence: 'low' }
  }

  if (input.conflict || input.noPolicyCommitmentBlock) {
    return {
      conclusion: input.conflict
        ? '现有资料对这件事的口径有冲突，请先核实，不要直接据此承诺或办理。'
        : '手头没有可用于这项承诺的现行制度，不能先对家长作出承诺。',
      steps: ['请把涉及的资料版本和具体情况交给负责教务或主管核对。'],
      followUp: '确认适用口径后，再按正式规定执行。',
      confidence: 'low',
    }
  }

  if (input.kind === 'needs_more_info') {
    return {
      conclusion: input.missingConditions.length
        ? '还缺会影响适用条款的信息，我先核对这几个条件。'
        : '需要再确认一下正在处理的业务情况，才能找到合适的依据。',
      steps: ['补齐关键信息后，再核对对应原文。'],
      followUp: input.missingConditions.length
        ? [...new Set(input.missingConditions.map(key => MISSING_CONDITION_QUESTIONS[key] ?? '能补充会影响办理的具体情况吗？'))].join(' ')
        : '能说一下具体在办什么事、卡在哪一步吗？',
      confidence: input.citations.length > 0 && input.missingConditions.length > 0 ? 'medium' : 'low',
    }
  }

  if (input.kind === 'insufficient') {
    return {
      conclusion: input.clarifyCapped
        ? '目前提供的信息还无法确认适用的现行依据。'
        : '目前没有找到能支撑这项答复的已审核资料。',
      steps: ['请向该业务的经办教务或资料负责人核实适用规定。'],
      confidence: 'low',
    }
  }

  const primary = input.citations[0]!
  const label = primary.kind === 'policy' ? '可核对的制度' : primary.kind === 'fact' ? '可核对的资料' : '可参考的历史案例'
  return {
    conclusion: `${label}是「${primary.title}」。`,
    steps: input.citations.map(item => `${item.kind === 'case' ? '案例参考' : '原文摘录'}｜${item.snippet}`),
    confidence: primary.kind === 'policy' ? 'high' : 'medium',
  }
}

export function formatStreamableReplyText(
  answer: Pick<RunAnswer, 'conclusion' | 'steps' | 'followUp'>,
  style?: 'brief' | 'steps',
): string {
  const followUp = answer.followUp && answer.followUp !== answer.conclusion ? answer.followUp : undefined
  if (style === 'brief') {
    return [answer.conclusion, ...answer.steps, followUp].filter(Boolean).join('\n')
  }
  const lines: string[] = [answer.conclusion]
  if (answer.steps.length) {
    lines.push('', ...answer.steps.map((step, idx) => `${idx + 1}. ${step}`))
  }
  if (followUp) {
    lines.push('', followUp)
  }
  return lines.join('\n')
}

export async function emitChunkedText(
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

export function normalizeSelectedCitations(
  selectedIds: string[] | undefined,
  allowedPublic: CitationItem[],
): CitationItem[] {
  if (allowedPublic.length === 0 || !Array.isArray(selectedIds)) return []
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
  return verified
}

export function buildTrialReplyDraft(input: {
  understanding: UnderstandResult
  kind: RunAnswer['kind']
  citations: CitationItem[]
  effectiveQuery: string
  pendingLeaderConfirm: boolean
}): string | undefined {
  const { understanding, kind, citations, effectiveQuery, pendingLeaderConfirm } = input
  const wantsTrialReply = understanding.scenario === 'trial' && /怎么回|回复|话术|怎么说|怎么和家长/.test(effectiveQuery)
  if (kind !== 'answered' || understanding.intent === 'realtime_record' || !wantsTrialReply || pendingLeaderConfirm) {
    return undefined
  }
  if (!citations.some(item => item.kind === 'policy' && item.visibility === 'public' && item.title.includes('试听'))) return undefined
  const { campus, format } = understanding.conditions
  const formatLabel = format === 'online' ? '线上' : format === 'offline' ? '线下' : ''
  const details = ['近期可参加的时段']
  if (!format) details.unshift('希望线上还是线下试听')
  if (!campus && format !== 'online') details.unshift('意向校区')
  return `您好，我先帮您核对${formatLabel}试听安排。方便告诉我${details.join('、')}吗？等教务确认后，我再把具体时间和参加方式发给您。`
}
