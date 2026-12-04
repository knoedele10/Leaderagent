import type { ClarificationOption } from '@leader/shared'

export const MISSING_CONDITION_QUESTIONS: Record<string, string> = {
  campus: '这次是哪个校区？',
  format: '这次是线上还是线下？',
  refundStage: '这位学员已经开课了吗？',
  refundTask: '你想查退款材料、退款金额，还是这笔的办理进度？',
  courseType: '这位学员报的是哪种课程或班型？',
  learnerGroup: '这位学员属于哪类学员？',
}

function buildMissingConditionOptions(missingConditions: string[]): ClarificationOption[] {
  if (missingConditions.includes('refundTask')) {
    return [
      { id: 'clarify-refund-materials', label: '查看材料', fill: '这笔退款要交什么材料？' },
      { id: 'clarify-refund-amount', label: '核算金额', fill: '这笔退款能退多少？' },
      { id: 'clarify-refund-progress', label: '查看进度', fill: '这笔退款进度到哪一步了？' },
    ]
  }
  if (missingConditions.includes('refundStage')) {
    return [
      { id: 'clarify-refund-started', label: '已经开课', fill: '这位学员已经开课' },
      { id: 'clarify-refund-not-started', label: '还没开课', fill: '这位学员还没开课' },
    ]
  }
  if (missingConditions.includes('format')) {
    return [
      { id: 'clarify-format-offline-sh', label: '上海徐汇校区 · 线下试听', fill: '是上海徐汇校区的线下试听' },
      { id: 'clarify-format-online', label: '线上直播试听', fill: '走线上直播试听' },
    ]
  }
  if (missingConditions.includes('campus')) {
    return [
      { id: 'clarify-campus-xuhui', label: '上海徐汇校区（线下）', fill: '在上海徐汇校区，线下试听' },
      { id: 'clarify-campus-other', label: '其他校区 / 转线上试听', fill: '改成线上直播试听' },
    ]
  }
  return []
}

export function buildContextualClarifications(missingConditions: string[]): ClarificationOption[] {
  if (missingConditions.length) return buildMissingConditionOptions(missingConditions)
  return [
    { id: 'clarify-open-goal', label: '说明具体诉求', fill: '当前具体情况和诉求是：' },
    { id: 'clarify-open-scope', label: '补充适用范围', fill: '涉及的校区、课程或对象是：' },
    { id: 'clarify-open-blocker', label: '说明顾虑或卡点', fill: '目前卡在的环节或需要确认的是：' },
  ]
}

export function sanitizeLlmClarifications(raw: unknown): ClarificationOption[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return []
  const cleaned: ClarificationOption[] = []
  for (const item of raw) {
    if (!item || typeof item.label !== 'string' || typeof item.fill !== 'string') return []
    const label = item.label.trim()
    const fill = item.fill.trim()
    if (!label || !fill || [...label].length > 24 || [...fill].length > 160) return []
    cleaned.push({ id: `clarify-open-model-${cleaned.length + 1}`, label, fill })
  }
  return cleaned
}
