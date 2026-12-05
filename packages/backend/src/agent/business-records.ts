import type { ViewerContext } from '../knowledge-adapter/port.js'
import type { RealtimeQueryKind } from './understand.js'

const REFUND_STATES = {
  submitted: '已提交',
  under_review: '审核中',
  approved: '审批已通过',
  processing: '退款处理中',
  completed: '退款已完成',
  rejected: '审批未通过',
} as const

const PAYMENT_STATES = {
  pending: '待核实付款',
  paid: '已支付',
  failed: '支付失败',
  cancelled: '已取消',
} as const

export type BusinessRecord =
  | { kind: 'refund_status'; state: keyof typeof REFUND_STATES }
  | { kind: 'payment_order'; state: keyof typeof PAYMENT_STATES }
  | { kind: 'schedule_slots'; availableSeats: number }

export type BusinessRecordLookupResult =
  | { status: 'found'; record: BusinessRecord }
  | { status: 'not_found' | 'forbidden' | 'unavailable' }

export interface BusinessRecordInquiry {
  viewer: ViewerContext
  kind: RealtimeQueryKind
  recordId: string
  signal?: AbortSignal
}

export interface BusinessRecordPort {
  /** 供应方必须用 viewer 校验访问权限，仅在有权读取该条记录时返回 found。 */
  lookup(inquiry: BusinessRecordInquiry): Promise<BusinessRecordLookupResult>
}

const RECORD_ID: Record<Exclude<RealtimeQueryKind, 'learner_record'>, RegExp> = {
  refund_status: /退款(?:单号|编号|单编号)[：:\s]*(?:是[：:\s]*)?([A-Za-z0-9][A-Za-z0-9_-]{2,63})(?![A-Za-z0-9_-])/,
  payment_order: /(?:订单|交易|支付|付款)(?:单号|编号|号|流水号)[：:\s]*(?:是[：:\s]*)?([A-Za-z0-9][A-Za-z0-9_-]{2,63})(?![A-Za-z0-9_-])/,
  schedule_slots: /(?:试听)?场次(?:编号|号)[：:\s]*(?:是[：:\s]*)?([A-Za-z0-9][A-Za-z0-9_-]{2,63})(?![A-Za-z0-9_-])/,
}

export function getBusinessRecordId(prompt: string, kind: RealtimeQueryKind): string | undefined {
  if (kind === 'learner_record') return undefined // No authorized student-record connector is configured.
  const ids = new Set(Array.from(prompt.matchAll(new RegExp(RECORD_ID[kind], 'g')), match => match[1]))
  return ids.size === 1 ? ids.values().next().value : undefined
}

export async function lookupBusinessRecord(
  source: BusinessRecordPort,
  inquiry: BusinessRecordInquiry,
): Promise<string | undefined> {
  try {
    const result = await source.lookup(inquiry)
    if (result.status !== 'found' || result.record.kind !== inquiry.kind) return undefined
    const record = result.record
    if (record.kind === 'schedule_slots') {
      return Number.isSafeInteger(record.availableSeats) && record.availableSeats >= 0
        ? '排课记录显示该场次当前剩余 ' + record.availableSeats + ' 个名额。'
        : undefined
    }
    if (record.kind === 'refund_status') {
      return Object.hasOwn(REFUND_STATES, record.state)
        ? '授权退款记录显示为「' + REFUND_STATES[record.state] + '」。'
        : undefined
    }
    return Object.hasOwn(PAYMENT_STATES, record.state)
      ? '授权支付记录显示为「' + PAYMENT_STATES[record.state] + '」。'
      : undefined
  } catch (error) {
    if (inquiry.signal?.aborted) throw error
    return undefined
  }
}
