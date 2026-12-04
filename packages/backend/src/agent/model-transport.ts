import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { isLocalEndpointUrl, normalizeModelHost, resolveModelPeer, validateModelBaseUrl } from './model-url-guard.js'

const httpAgent = new HttpAgent({ keepAlive: false })
const httpsAgent = new HttpsAgent({ keepAlive: false })
export interface SendOptions { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
export type ModelTransport = (url: string, options: SendOptions, directLocal: boolean) => Promise<Response>

export class ModelHttpError extends Error {
  constructor(readonly status: number) { super(`Model request failed with HTTP ${status}`) }
}

export function normalizeChatCompletionsEndpoint(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, '')
  return cleaned.endsWith('/chat/completions') ? cleaned : `${cleaned}/chat/completions`
}

export function normalizeModelsEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')}/models`
}

export function shortReplySettings(url: string) {
  return normalizeModelHost(new URL(url).hostname) === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {}
}

function waitForPeer(url: URL, signal: AbortSignal) {
  return new Promise<Awaited<ReturnType<typeof resolveModelPeer>>>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void resolveModelPeer(url).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Pin the reviewed DNS address for the socket; keep the original HTTPS hostname for TLS and HTTP Host. */
export const sendModel: ModelTransport = async (url, options, directLocal) => {
  const endpoint = new URL(validateModelBaseUrl(url))
  if (directLocal !== isLocalEndpointUrl(endpoint.href)) throw new Error('Model endpoint category changed')
  const signal = options.signal ?? AbortSignal.timeout(20_000)
  const peer = await waitForPeer(endpoint, signal)
  signal.throwIfAborted()
  const secure = endpoint.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const send = secure ? httpsRequest : httpRequest
    const req = send(endpoint, {
      agent: secure ? httpsAgent : httpAgent, method: options.method, headers: { ...options.headers,
        ...(options.body !== undefined ? { 'Content-Length': Buffer.byteLength(options.body) } : {}) },
      family: peer.family, lookup: (_host, _opts, cb) => cb(null, peer.address, peer.family),
      signal,
    }, res => {
      try {
        const status = res.statusCode ?? 0
        if (status < 200 || status > 599) throw new Error('Invalid model response status')
        if (status >= 300 && status < 400) throw new Error('Model redirect refused')
        if (status === 204 || status === 205 || options.method === 'HEAD') {
          res.resume()
          resolve(new Response(null, { status }))
          return
        }
        const stream = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>
        resolve(new Response(stream, { status }))
      } catch (error) {
        reject(error)
        req.destroy()
      }
    })
    req.once('error', reject)
    req.once('upgrade', (_response, socket) => { socket.destroy(); reject(new Error('Model protocol upgrade refused')) })
    req.once('close', () => reject(new Error('Model request closed before responding')))
    req.end(options.body)
  })
}

export async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  const text: string[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('Model response exceeds the size limit')
      text.push(decoder.decode(value, { stream: true }))
    }
    return text.join('') + decoder.decode()
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
