import type { ClarificationOption } from '@leader/shared'

export const MISSING_CONDITION_QUESTIONS: Record<string, string> = {
  campus: '这次是哪个校区？',
  format: '这次是线上还是线下？',
  refundStage: '这位学员已经开课了吗？',
  refundTask: '你想查退款材料、退款金额，还是这笔的办理进度？',
  courseType: '这位学员报的是哪种课程或班型？',
  learnerGroup: '这位学员属于哪类学员？',
}

type ClarificationScope = { campuses?: string[]; format?: string }

export function effectiveMissingConditions(keys: string[], needsSubject: boolean): string[] {
  return needsSubject ? keys.filter(key => key !== 'campus' && key !== 'format') : keys
}

export function concreteCampuses(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value]
  const names = items.flatMap(item => typeof item === 'string' ? [item.normalize('NFKC').trim()] : [])
  return [...new Set(names.filter(name => /^[\p{L}\p{N}·() -]{2,24}$/u.test(name)
    && !/^(?:all|any|unknown)$/iu.test(name)))]
}

function buildMissingConditionOptions(missingConditions: string[], scope: ClarificationScope): ClarificationOption[] {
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
      { id: 'clarify-format-online', label: '线上', fill: '走线上形式' },
      { id: 'clarify-format-offline', label: '线下', fill: '走线下形式' },
    ]
  }
  if (missingConditions.includes('campus')) {
    const names = concreteCampuses(scope.campuses)
    const options = (names.length <= 2 ? names : []).map((name, index) => ({
      id: `clarify-campus-${index + 1}`, label: name, fill: `在${name}`,
    }))
    options.push({ id: 'clarify-campus-specify', label: options.length ? '其他校区' : '补充具体校区', fill: '所在校区是：' })
    if (scope.format !== 'offline') {
      options.push({ id: 'clarify-campus-online', label: '改为线上（不限校区）', fill: '走线上形式，不涉及具体校区' })
    }
    return options
  }
  return []
}

export function buildContextualClarifications(missingConditions: string[], scope: ClarificationScope = {}): ClarificationOption[] {
  if (missingConditions.length) return buildMissingConditionOptions(missingConditions, scope)
  return [
    { id: 'clarify-open-goal', label: '说明具体诉求', fill: '当前具体情况和诉求是：' },
    { id: 'clarify-open-scope', label: '补充适用范围', fill: '涉及的校区、课程或对象是：' },
    { id: 'clarify-open-blocker', label: '说明顾虑或卡点', fill: '目前卡在的环节或需要确认的是：' },
  ]
}

export function offeredCampusNames(options: ClarificationOption[] | undefined): string[] {
  return concreteCampuses(options?.filter(({ id, label, fill }) => /^clarify-campus-[12]$/u.test(id)
    && fill === `在${label}`).map(({ label }) => label))
}

export function selectedCampus(prompt: string, offered: string | undefined): string | undefined {
  const text = prompt.normalize('NFKC').trim()
  return offered?.split('\n').find(name => text === `在${name}`)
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
