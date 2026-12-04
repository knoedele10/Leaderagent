import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ErrorCode } from '@leader/shared'
import { isRecord, MAX_MATERIAL_BYTES } from '../brain-bridge/index.js'

export const sendOps = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}
export class OpsError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, message: string) { super(message) }
}
export function invalid(message: string): never { throw new OpsError(400, 'INVALID_INPUT', message) }
export function missing(message = '找不到对应记录。'): never { throw new OpsError(404, 'NOT_FOUND', message) }
export function conflict(message: string): never { throw new OpsError(409, 'REQUEST_CONFLICT', message) }
export function offline(): never { throw new OpsError(503, 'INTERNAL_ERROR', '脑库当前不可用，请稍后重试。') }
export function segment(raw: string): string {
  try { return decodeURIComponent(raw) } catch { return invalid('路径参数编码不合法。') }
}
export function boundedText(value: unknown, limit: number, required = false): string {
  if (value === undefined && !required) return ''
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) return invalid('文本字段不合法。')
  return value.trim()
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += data.length
    if (size > max) {
      req.resume()
      throw new OpsError(413, 'INVALID_INPUT', '请求体超过大小限制。')
    }
    chunks.push(data)
  }
  return Buffer.concat(chunks, size)
}
function parseObject(bytes: Buffer): Record<string, unknown> {
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (isRecord(body)) return body
  } catch { /* handled below */ }
  return invalid('请求体不是合法的 JSON 对象。')
}
export async function readOpsJson(req: IncomingMessage) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) return invalid('需要 application/json。')
  return parseObject(await readBody(req, 32 * 1024))
}
export async function readOptionalOpsJson(req: IncomingMessage) {
  const bytes = await readBody(req, 32 * 1024)
  if (!bytes.length) return {}
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return invalid('需要 application/json。')
  return parseObject(bytes)
}
export async function readMaterial(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type'] ?? ''
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase()
  // JSON control escapes can use six wire bytes for one decoded byte; materialText validates decoded content.
  const limit = (media === 'application/json' ? 6 : 1) * MAX_MATERIAL_BYTES + 16 * 1024
  const bytes = await readBody(req, limit)
  if (!bytes.length) return {}
  if (media === 'application/json') return parseObject(bytes)
  if (media !== 'multipart/form-data') return invalid('需要 JSON 或 multipart 文件。')
  try {
    const form = await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': contentType } }).formData()
    const file = form.get('file')
    if (!file || typeof file === 'string') return invalid('缺少 file 文件字段。')
    if (file.size > MAX_MATERIAL_BYTES) return invalid('素材不能超过 1 MiB。')
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
    return { name: form.get('name') ?? file.name, kind: form.get('kind') ?? 'other',
      deferSync: form.get('deferSync') === 'true',
      sourceId: form.get('sourceId') ?? undefined, leaderId: form.get('leaderId') ?? undefined, content }
  } catch (error) {
    if (error instanceof OpsError) throw error
    return invalid('上传的素材必须为有效的 UTF-8 文本。')
  }
}
