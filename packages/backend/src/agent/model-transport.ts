import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'

const httpAgent = new HttpAgent({ keepAlive: false })
const httpsAgent = new HttpsAgent({ keepAlive: false })
interface SendOptions { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }

/** Only configured loopback endpoints use this path. No global proxy dispatcher or redirect handling. */
export function sendModel(url: string, options: SendOptions, directLocal: boolean): Promise<Response> {
  if (!directLocal) return fetch(url, { ...options, redirect: 'error' })
  const endpoint = new URL(url)
  if (endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1'
  const secure = endpoint.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const send = secure ? httpsRequest : httpRequest
    const req = send(endpoint, {
      agent: secure ? httpsAgent : httpAgent, method: options.method, headers: { ...options.headers,
        ...(options.body !== undefined ? { 'Content-Length': Buffer.byteLength(options.body) } : {}) },
      signal: options.signal,
    }, res => {
      const status = res.statusCode ?? 502
      if (status >= 300 && status < 400) {
        res.resume()
        reject(new Error('Model redirect refused'))
      } else if (status === 204 || status === 205) {
        res.resume()
        resolve(new Response(null, { status }))
      } else {
        const stream = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>
        resolve(new Response(stream, { status }))
      }
    })
    req.once('error', reject)
    req.setTimeout(20_000, () => req.destroy(new Error('Local model timed out')))
    req.end(options.body)
  })
}
