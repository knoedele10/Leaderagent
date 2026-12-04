import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ApiError, ApiErrorEnvelope, ConversationDetail, ErrorCode, RunSnapshot, RunSseEvent, UserRole } from '@leader/shared'
const MAX_BODY_BYTES = 1024 * 1024

export class HttpRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

export function sendApiError(
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const envelope: ApiErrorEnvelope = {
    error: { code, message } satisfies ApiError,
  }
  sendJson(res, status, envelope, extraHeaders)
}

export function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, allowedOrigins: ReadonlySet<string>): boolean {
  res.setHeader('Vary', 'Origin')
  const origin = req.headers.origin
  if (origin === undefined) return true
  const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http'
  let sameOrigin = ''
  try { if (req.headers.host) sameOrigin = new URL(`${scheme}://${req.headers.host}`).origin } catch { /* invalid Host */ }
  if (!origin || (origin !== sameOrigin && !allowedOrigins.has(origin))) return false
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Credentials', 'true')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  return true
}

export function getAllowedOrigins(raw = process.env.WORKBENCH_ALLOWED_ORIGINS ?? ''): Set<string> {
  const allowed = new Set<string>()
  for (const item of raw.trim().split(/[\s,]+/u)) {
    try {
      const url = new URL(item)
      if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.href === `${url.origin}/`) {
        allowed.add(url.origin)
      }
    } catch { /* a malformed or wildcard origin never grants access */ }
  }
  return allowed
}

export async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let finished = false

    req.on('data', (chunk: Buffer) => {
      if (finished) return
      totalBytes += chunk.length
      if (totalBytes > MAX_BODY_BYTES) {
        finished = true
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体体积超过限制。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (finished) return
      finished = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体不能为空。'))
        return
      }
      try {
        resolve(JSON.parse(raw) as T)
      } catch {
        reject(new HttpRouteError(400, 'INVALID_INPUT', '请求体不是合法的 JSON 格式。'))
      }
    })

    req.on('error', (error) => {
      if (finished) return
      finished = true
      reject(error)
    })
  })
}

export function decodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded) {
      throw new HttpRouteError(400, 'INVALID_INPUT', '路径参数不能为空。')
    }
    return decoded
  } catch (error) {
    if (error instanceof HttpRouteError) throw error
    throw new HttpRouteError(400, 'INVALID_INPUT', '路径参数编码非法。')
  }
}

export function writeSseEvent(res: ServerResponse, event: RunSseEvent): void {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`)
}

export function projectRunSnapshotForViewer(snapshot: RunSnapshot, role: UserRole): RunSnapshot {
  const projectedAnswer = snapshot.answer
    ? (() => {
        const { leaderTrace: _ignoredTrace, ...restAnswer } = snapshot.answer
        return { ...restAnswer, citations: restAnswer.citations.filter(c => c.visibility === 'public') }
      })()
    : undefined
  const projected: RunSnapshot = {
    id: snapshot.id,
    conversationId: snapshot.conversationId,
    turnId: snapshot.turnId,
    status: snapshot.status,
    sequence: snapshot.sequence,
    text: snapshot.text,
    trace: role === 'admin' ? snapshot.trace : [],
    ...(role === 'admin' && snapshot.modelId ? { modelId: snapshot.modelId } : {}),
    ...(projectedAnswer ? { answer: projectedAnswer } : {}),
    ...(snapshot.error ? { error: snapshot.error } : {}),
    ...(snapshot.feedback ? { feedback: snapshot.feedback } : {}),
  }
  return projected
}

export function projectConversationForViewer(detail: ConversationDetail, role: UserRole): ConversationDetail {
  return {
    ...detail,
    turns: detail.turns.map((turn) =>
      turn.run
        ? {
            ...turn,
            run: projectRunSnapshotForViewer(turn.run, role),
          }
        : turn,
    ),
  }
}
