import type { ClarificationOption } from '@leader/shared'

export interface RawClarificationCandidate {
  id?: string
  label?: string
  fill?: string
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

export function buildContextualClarifications(input: {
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

export function sanitizeLlmClarifications(raw: RawClarificationCandidate[] | undefined): ClarificationOption[] {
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
