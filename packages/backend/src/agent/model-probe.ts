import { redactCloudQuestion } from './cloud-question.js'
import { stripThinkingBlocks } from './model-codec.js'
import { isLocalEndpointUrl } from './model-config.js'
import { normalizeChatCompletionsEndpoint, normalizeModelsEndpoint, readResponseTextBounded, sendModel, shortReplySettings } from './model-transport.js'

export interface ModelConnectionTestResult {
  ok: boolean
  latencyMs: number
  message: string
  models?: string[]
  modelsReachable?: boolean
  chatReachable?: boolean
}

export async function probeModel({ baseUrl, apiKey, modelId }: { baseUrl: string; apiKey?: string; modelId: string }): Promise<ModelConnectionTestResult> {
  const start = performance.now()
  const headers = { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) }
  const local = isLocalEndpointUrl(baseUrl)

  async function list(): Promise<string[] | undefined> {
    try {
      const res = await sendModel(normalizeModelsEndpoint(baseUrl), { method: 'GET', headers, signal: AbortSignal.timeout(3000) }, local)
      if (!res.ok) { await res.body?.cancel(); return undefined }
      const payload = JSON.parse(await readResponseTextBounded(res, 256 * 1024)) as { data?: Array<{ id?: unknown }> }
      if (!Array.isArray(payload.data)) return undefined
      return payload.data.flatMap(row => typeof row?.id === 'string' ? [row.id.trim()] : [])
        .filter(id => id && !/embed|bge-|rerank/i.test(id)).slice(0, 24)
    } catch {
      return undefined
    }
  }

  async function chat(): Promise<{ ok: boolean; message: string }> {
    try {
      const url = normalizeChatCompletionsEndpoint(baseUrl)
      const res = await sendModel(url, {
        method: 'POST', headers, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ model: modelId, stream: false, max_tokens: 256, temperature: 0, ...shortReplySettings(url),
          messages: [{ role: 'user', content: /qwen3/i.test(modelId) ? 'Reply with just OK.\n/no_think' : 'Reply with just OK.' }] }),
      }, local)
      if (!res.ok) {
        let detail = ''
        try {
          const data = JSON.parse(await readResponseTextBounded(res, 4096)) as { error?: { message?: unknown } }
          if (typeof data?.error?.message === 'string') {
            const scrubbed = apiKey ? data.error.message.replaceAll(apiKey, '[密钥]') : data.error.message
            detail = redactCloudQuestion(scrubbed).replace(/\s+/gu, ' ').slice(0, 160)
          }
        } catch { /* only a bounded and sanitized upstream summary is shown */ }
        const message = res.status === 401 || res.status === 403
          ? `对话认证失败（HTTP ${res.status}），请核对 API Key 和模型权限。`
          : `当前 Model ID 的对话请求失败（HTTP ${res.status}），请核对 Base URL、Model ID 和服务状态。`
        return { ok: false, message: detail ? `${message} ${detail}` : message }
      }
      const body = JSON.parse(await readResponseTextBounded(res, 256 * 1024)) as { choices?: Array<{ message?: { content?: unknown } }> } | null
      const content = body?.choices?.[0]?.message?.content
      if (typeof content !== 'string' || !stripThinkingBlocks(content)) {
        return { ok: false, message: '对话接口未返回有效的可见回复，请核对当前 Model ID 是否支持对话。' }
      }
      return { ok: true, message: '当前 Model ID 已成功完成一次对话。' }
    } catch {
      return { ok: false, message: '对话接口不可达或超时，请检查服务地址与网络。' }
    }
  }

  const [models, result] = await Promise.all([list(), chat()])
  return { ...result, latencyMs: Math.round(performance.now() - start), models: models ?? [],
    modelsReachable: models !== undefined, chatReachable: result.ok }
}
