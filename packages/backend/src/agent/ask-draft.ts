import type { AnswerConfidence, CitationItem, RunAnswer } from '@leader/shared'
import type { KnowledgeRetrieveResult } from '../knowledge-adapter/port.js'
import type { RealtimeQueryKind, UnderstandResult } from './understand.js'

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

export function buildDeterministicDraft(input: {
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
            '预约前置核对（通用）：先收集学员年级、科目诉求、家长近两段可约时段与联系方式。',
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

export function formatStreamableReplyText(answer: Pick<RunAnswer, 'conclusion' | 'steps' | 'followUp'>): string {
  const lines: string[] = [answer.conclusion, '']
  answer.steps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`)
  })
  if (answer.followUp) {
    lines.push('', answer.followUp)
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
