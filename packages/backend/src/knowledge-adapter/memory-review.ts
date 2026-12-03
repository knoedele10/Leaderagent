import { KnowledgeWriteError, type KnowledgeScope, type SaveMemoryDraftInput } from '@leader/knowledge'
import type { ErrorCode } from '@leader/shared'
import type { KnowledgePort, ViewerContext } from './port.js'

export type MemoryReviewOperation = 'draft' | 'publish' | 'withdraw'

export class MemoryReviewError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, message: string) {
    super(message)
  }
}

function invalid(message: string): never {
  throw new MemoryReviewError(400, 'INVALID_INPUT', message)
}

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('请求需提供 JSON 对象。')
  return value as Record<string, unknown>
}

function checkedText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    return invalid(`${label}长度须为 1–${max} 个字符。`)
  }
  return value.trim()
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  return value === undefined ? undefined : checkedText(value, label, max)
}

function positiveRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return invalid('版本须为正整数。')
  return value
}

function readScope(value: unknown): KnowledgeScope | undefined {
  if (value === undefined) return undefined
  const rawScope = fields(value)
  const scope: KnowledgeScope = {}
  if (rawScope.format !== undefined) {
    const { format } = rawScope
    if (format !== 'online' && format !== 'offline' && format !== 'any' && format !== 'unknown') {
      return invalid('适用形式无效。')
    }
    scope.format = format
  }
  if (rawScope.campus !== undefined) {
    const campus = fields(rawScope.campus)
    if (campus.kind === 'all' || campus.kind === 'unknown') {
      scope.campus = { kind: campus.kind }
    } else if (campus.kind === 'specific' && Array.isArray(campus.names) && campus.names.length > 0 && campus.names.length <= 20) {
      scope.campus = { kind: 'specific', names: campus.names.map(name => checkedText(name, '校区名称', 120)) }
    } else {
      return invalid('适用校区无效。')
    }
  }
  return scope
}

function draftInput(raw: Record<string, unknown>, actor: ViewerContext, requestId: string): SaveMemoryDraftInput {
  const kind = raw.kind
  const visibility = raw.visibility
  if (kind !== 'principle' && kind !== 'case') return invalid('经验类型须为原则或案例。')
  if (visibility !== 'public' && visibility !== 'private') return invalid('请选择经验可见性。')
  if (!Array.isArray(raw.sourceCitationIds) || raw.sourceCitationIds.length < 1 || raw.sourceCitationIds.length > 20) {
    return invalid('须提供 1–20 条资料引用。')
  }
  const scope = readScope(raw.scope)
  const applicability = optionalText(raw.applicability, '适用条件', 1000)
  const exceptions = optionalText(raw.exceptions, '例外', 1000)
  const memoryId = optionalText(raw.memoryId, '经验 ID', 120)
  const expectedRevision = raw.expectedRevision === undefined ? undefined : positiveRevision(raw.expectedRevision)
  return {
    actor,
    requestId,
    kind,
    title: checkedText(raw.title, '标题', 200),
    conclusion: checkedText(raw.conclusion, '结论', 4000),
    sourceCitationIds: raw.sourceCitationIds.map(id => checkedText(id, '引用 ID', 400)),
    visibility,
    ...(memoryId ? { memoryId } : {}),
    ...(expectedRevision ? { expectedRevision } : {}),
    ...(scope ? { scope } : {}),
    ...(applicability ? { applicability } : {}),
    ...(exceptions ? { exceptions } : {}),
  }
}

/** Invoke existing leader-only mutations with an authenticated actor. Drafting does not publish. */
export async function reviewSharedMemory(
  knowledge: KnowledgePort,
  actor: ViewerContext,
  operation: MemoryReviewOperation,
  body: unknown,
  pathId?: string,
) {
  if (actor.role !== 'leader') throw new MemoryReviewError(403, 'FORBIDDEN', '只有领导可以审核共享经验。')
  if (!knowledge.saveMemoryDraft || !knowledge.publishMemory || !knowledge.withdrawMemory) {
    throw new MemoryReviewError(503, 'INTERNAL_ERROR', '当前运行模式没有可用的共享经验审核功能。')
  }
  const raw = fields(body)
  const requestId = checkedText(raw.requestId, '请求 ID', 120)

  try {
    if (operation === 'draft') return await knowledge.saveMemoryDraft(draftInput(raw, actor, requestId))
    const memoryId = checkedText(pathId, '经验 ID', 120)
    if (operation === 'publish') {
      return await knowledge.publishMemory({ actor, requestId, memoryId, revision: positiveRevision(raw.revision) })
    }
    return await knowledge.withdrawMemory({
      actor, requestId, memoryId,
      expectedRevision: positiveRevision(raw.expectedRevision),
      reason: checkedText(raw.reason, '撤回原因', 1000),
    })
  } catch (error) {
    if (!(error instanceof KnowledgeWriteError)) throw error
    const { code, message } = error
    if (code === 'forbidden') throw new MemoryReviewError(403, 'FORBIDDEN', message)
    if (code === 'not_found') throw new MemoryReviewError(404, 'NOT_FOUND', message)
    if (code === 'conflict') throw new MemoryReviewError(409, 'REQUEST_CONFLICT', message)
    throw new MemoryReviewError(400, 'INVALID_INPUT', message)
  }
}
