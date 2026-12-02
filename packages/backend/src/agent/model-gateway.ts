import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import type { ModelCatalogResponse, ModelDescriptor } from '@leader/shared'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export const LOCAL_FALLBACK_MODEL_ID = 'local-leader-twin'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])
const LOCAL_MODELS_CACHE_MS = 10_000

export interface ModelGatewayConfig {
  baseUrl?: string
  apiKey?: string
  modelId: string
  modelLabel: string
  supportsImage: boolean
}

export interface JsonCompletionParams {
  modelId?: string
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
}

export interface TextStreamParams {
  modelId?: string
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
  onDelta: (chunk: string) => void | Promise<void>
}

export interface ModelGateway {
  isRemoteConfigured(): boolean
  getCatalog(): ModelCatalogResponse | Promise<ModelCatalogResponse>
  completeJson<T>(params: JsonCompletionParams): Promise<T | null>
  streamText(params: TextStreamParams): Promise<string | null>
}

function isLocalEndpointUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function readOptionalEnvFile(filePath: string): Record<string, string | undefined> {
  if (!existsSync(filePath)) return {}
  try {
    const content = readFileSync(filePath, 'utf8')
    return parseEnv(content) as Record<string, string | undefined>
  } catch {
    return {}
  }
}

export function loadModelGatewayConfig(overrides?: Partial<ModelGatewayConfig>): ModelGatewayConfig {
  // 单测环境默认跳过宿主机 .env/.data/model.env 自动注入，避免本机调试配置污染隔离单测；显式 overrides 或非测试运行不受影响
  const isNodeTestContext = Boolean(process.env.NODE_TEST_CONTEXT)
  const fileEnv =
    isNodeTestContext && !overrides
      ? {}
      : {
          ...readOptionalEnvFile(resolve(workspaceRoot, '.env')),
          ...readOptionalEnvFile(resolve(workspaceRoot, '.data/model.env')),
        }

  const pick = (key: string): string | undefined => {
    if (isNodeTestContext && !overrides) {
      return process.env[key]?.trim() || undefined
    }
    const fromProcess = process.env[key]?.trim()
    if (fromProcess) return fromProcess
    const fromFile = fileEnv[key]?.trim()
    return fromFile || undefined
  }

  const provider = (pick('WORKBENCH_MODEL_PROVIDER') ?? '').toLowerCase()
  const defaultProviderUrl =
    provider === 'ollama'
      ? 'http://127.0.0.1:11434/v1'
      : provider === 'lmstudio'
        ? 'http://127.0.0.1:1234/v1'
        : provider === 'deepseek'
          ? 'https://api.deepseek.com/v1'
          : provider === 'qwen'
            ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
            : undefined

  const baseUrl = overrides?.baseUrl ?? pick('WORKBENCH_MODEL_URL') ?? defaultProviderUrl
  const apiKey =
    overrides?.apiKey ??
    pick('WORKBENCH_MODEL_API_KEY') ??
    pick('DEEPSEEK_API_KEY') ??
    pick('OPENAI_API_KEY')

  const modelId =
    overrides?.modelId ??
    pick('WORKBENCH_MODEL_ID') ??
    (provider === 'ollama'
      ? 'qwen2.5:7b'
      : provider === 'deepseek'
        ? 'deepseek-chat'
        : LOCAL_FALLBACK_MODEL_ID)

  const keylessLocal = Boolean(baseUrl && (isLocalEndpointUrl(baseUrl) || provider === 'ollama' || provider === 'lmstudio'))
  const remoteConfigured = Boolean(baseUrl && (apiKey || keylessLocal))

  const modelLabel =
    overrides?.modelLabel ??
    pick('WORKBENCH_MODEL_LABEL') ??
    (remoteConfigured
      ? keylessLocal
        ? `本地大模型 (${modelId})`
        : `外部大模型 (${modelId})`
      : '内置规则分身引擎（免密钥联调）')

  const supportsImage =
    overrides?.supportsImage ??
    (pick('WORKBENCH_MODEL_SUPPORTS_IMAGE') === 'true' || /vl|vision|llava|minicpm-v/i.test(modelId))

  return {
    ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
    ...(apiKey ? { apiKey } : {}),
    modelId,
    modelLabel,
    supportsImage,
  }
}

export function stripThinkingBlocks(raw: string): string {
  // 去掉完整的 <think>...</think> 块，以及在流末尾截断时开头未闭合的 <think>... 段
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
  cleaned = cleaned.replace(/^[\s]*<think>[\s\S]*?(?=\{)/i, '')
  return cleaned.trim()
}

export function extractJsonObject<T>(rawContent: string): T | null {
  const trimmed = stripThinkingBlocks(rawContent)
  if (!trimmed) return null

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fencedMatch?.[1]?.trim() || trimmed

  try {
    return JSON.parse(candidate) as T
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T
      } catch {
        return null
      }
    }
    return null
  }
}

/**
 * 流式 <think>...</think> 过滤状态机，确保 qwen3 / r1 等推理模型的内部思考过程不泄露进最终正文增量。
 */
export function createThinkTagStreamFilter(): {
  push: (chunk: string) => string
  flush: () => string
} {
  let pending = ''
  let insideThink = false
  const OPEN_TAG = '<think>'
  const CLOSE_TAG = '</think>'

  const longestSuffixPrefix = (text: string, tag: string): number => {
    const lower = text.toLowerCase()
    const maxLen = Math.min(lower.length, tag.length - 1)
    for (let len = maxLen; len >= 1; len -= 1) {
      if (lower.endsWith(tag.slice(0, len))) {
        return len
      }
    }
    return 0
  }

  return {
    push(chunk: string): string {
      if (!chunk) return ''
      pending += chunk
      let out = ''

      while (pending.length > 0) {
        const lower = pending.toLowerCase()
        if (insideThink) {
          const closeIdx = lower.indexOf(CLOSE_TAG)
          if (closeIdx !== -1) {
            pending = pending.slice(closeIdx + CLOSE_TAG.length).replace(/^\s+/, '')
            insideThink = false
            continue
          }
          const keepSuffix = longestSuffixPrefix(pending, CLOSE_TAG)
          pending = keepSuffix > 0 ? pending.slice(-keepSuffix) : ''
          break
        } else {
          const openIdx = lower.indexOf(OPEN_TAG)
          if (openIdx !== -1) {
            out += pending.slice(0, openIdx)
            pending = pending.slice(openIdx + OPEN_TAG.length)
            insideThink = true
            continue
          }
          const keepSuffix = longestSuffixPrefix(pending, OPEN_TAG)
          const safeLen = pending.length - keepSuffix
          if (safeLen > 0) {
            out += pending.slice(0, safeLen)
            pending = pending.slice(safeLen)
          }
          break
        }
      }

      return out
    },

    flush(): string {
      if (insideThink) {
        pending = ''
        return ''
      }
      const rest = pending
      pending = ''
      return rest
    },
  }
}

function normalizeChatCompletionsEndpoint(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, '')
  return cleaned.endsWith('/chat/completions') ? cleaned : `${cleaned}/chat/completions`
}

function normalizeModelsEndpoint(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, '')
  if (cleaned.endsWith('/chat/completions')) {
    return `${cleaned.slice(0, -'/chat/completions'.length)}/models`
  }
  return `${cleaned}/models`
}

function isEmbeddingOrRerankModel(modelId: string): boolean {
  return /embed|bge-|rerank/i.test(modelId)
}

function supportsImageModel(modelId: string): boolean {
  return /vl|vision|llava|minicpm-v/i.test(modelId)
}

export function createModelGateway(overrides?: Partial<ModelGatewayConfig>): ModelGateway {
  const config = loadModelGatewayConfig(overrides)
  const localEndpoint = isLocalEndpointUrl(config.baseUrl)
  const remoteConfigured = Boolean(config.baseUrl && (config.apiKey || localEndpoint))

  let cachedLocalModels: { fetchedAt: number; models: ModelDescriptor[] } | null = null

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`
    }
    return headers
  }

  const resolveRequestModel = (requestedModelId?: string): string => {
    if (requestedModelId && requestedModelId !== LOCAL_FALLBACK_MODEL_ID) {
      return requestedModelId
    }
    return config.modelId === LOCAL_FALLBACK_MODEL_ID ? 'qwen2.5:7b' : config.modelId
  }

  const discoverLocalModels = async (): Promise<ModelDescriptor[]> => {
    if (!config.baseUrl || !localEndpoint) return []
    const now = Date.now()
    if (cachedLocalModels && now - cachedLocalModels.fetchedAt < LOCAL_MODELS_CACHE_MS) {
      return cachedLocalModels.models
    }

    try {
      const res = await fetch(normalizeModelsEndpoint(config.baseUrl), {
        method: 'GET',
        headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) return cachedLocalModels?.models ?? []

      const payload = (await res.json()) as { data?: Array<{ id?: string }> }
      const discovered: ModelDescriptor[] = []
      const seen = new Set<string>()
      for (const entry of payload.data ?? []) {
        const id = entry.id?.trim()
        if (!id || seen.has(id) || isEmbeddingOrRerankModel(id)) continue
        seen.add(id)
        const isImage = supportsImageModel(id)
        discovered.push({
          id,
          label: isImage ? `本地多模态 (${id})` : `Ollama 本地 (${id})`,
          supportsImage: isImage,
        })
      }

      if (discovered.length > 0) {
        cachedLocalModels = { fetchedAt: now, models: discovered }
      }
      return discovered
    } catch {
      return cachedLocalModels?.models ?? []
    }
  }

  return {
    isRemoteConfigured(): boolean {
      return remoteConfigured
    },

    async getCatalog(): Promise<ModelCatalogResponse> {
      const models: ModelDescriptor[] = []
      const seen = new Set<string>()

      if (remoteConfigured) {
        if (localEndpoint) {
          const discovered = await discoverLocalModels()
          for (const item of discovered) {
            if (!seen.has(item.id)) {
              seen.add(item.id)
              models.push(item)
            }
          }
        }
        if (config.modelId !== LOCAL_FALLBACK_MODEL_ID && !seen.has(config.modelId)) {
          seen.add(config.modelId)
          models.unshift({
            id: config.modelId,
            label: config.modelLabel,
            supportsImage: config.supportsImage,
          })
        }
      }

      models.push({
        id: LOCAL_FALLBACK_MODEL_ID,
        label: '内置规则分身引擎（免密钥联调）',
        supportsImage: false,
      })

      const defaultModelId =
        remoteConfigured && config.modelId !== LOCAL_FALLBACK_MODEL_ID
          ? models.some((m) => m.id === config.modelId)
            ? config.modelId
            : models[0]?.id ?? LOCAL_FALLBACK_MODEL_ID
          : LOCAL_FALLBACK_MODEL_ID

      return {
        models,
        defaultModelId,
      }
    },

    async completeJson<T>(params: JsonCompletionParams): Promise<T | null> {
      if (!remoteConfigured || !config.baseUrl) {
        return null
      }

      const targetModel = resolveRequestModel(params.modelId)
      const effectiveSystem = /qwen3/i.test(targetModel)
        ? `${params.systemPrompt}\n/no_think`
        : params.systemPrompt

      const sendRequest = async (useResponseFormat: boolean) => {
        const bodyObj: Record<string, unknown> = {
          model: targetModel,
          temperature: 0.1,
          stream: false,
          messages: [
            { role: 'system', content: effectiveSystem },
            { role: 'user', content: params.userPrompt },
          ],
        }
        if (useResponseFormat) {
          bodyObj.response_format = { type: 'json_object' }
        }
        return fetch(normalizeChatCompletionsEndpoint(config.baseUrl!), {
          method: 'POST',
          headers: buildHeaders(),
          body: JSON.stringify(bodyObj),
          ...(params.signal ? { signal: params.signal } : {}),
        })
      }

      let response = await sendRequest(true)
      if (response.status === 400) {
        response = await sendRequest(false)
      }

      if (!response.ok) {
        throw new Error(`Model JSON request failed with HTTP ${response.status}`)
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>
      }
      const content = data.choices?.[0]?.message?.content ?? ''
      return extractJsonObject<T>(content)
    },

    async streamText(params: TextStreamParams): Promise<string | null> {
      if (!remoteConfigured || !config.baseUrl) {
        return null
      }

      const targetModel = resolveRequestModel(params.modelId)
      const effectiveSystem = /qwen3/i.test(targetModel)
        ? `${params.systemPrompt}\n/no_think`
        : params.systemPrompt

      const response = await fetch(normalizeChatCompletionsEndpoint(config.baseUrl), {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          model: targetModel,
          temperature: 0.3,
          stream: true,
          messages: [
            { role: 'system', content: effectiveSystem },
            { role: 'user', content: params.userPrompt },
          ],
        }),
        ...(params.signal ? { signal: params.signal } : {}),
      })

      if (!response.ok || !response.body) {
        throw new Error(`Model stream request failed with HTTP ${response.status}`)
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const thinkFilter = createThinkTagStreamFilter()
      let buffer = ''
      let fullText = ''

      const emitFiltered = async (rawPiece: string) => {
        const visible = thinkFilter.push(rawPiece)
        if (visible) {
          fullText += visible
          await params.onDelta(visible)
        }
      }

      const handleDataLine = async (rawLine: string): Promise<'done' | 'continue'> => {
        if (!rawLine.startsWith('data:')) return 'continue'
        const payloadStr = rawLine.slice(5).trim()
        if (payloadStr === '[DONE]') {
          return 'done'
        }
        if (payloadStr) {
          try {
            const parsed = JSON.parse(payloadStr) as {
              choices?: Array<{ delta?: { content?: string } }>
            }
            const piece = parsed.choices?.[0]?.delta?.content
            if (piece) {
              await emitFiltered(piece)
            }
          } catch {
            // ignore malformed keep-alive fragments
          }
        }
        return 'continue'
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        let lineEnd = buffer.indexOf('\n')
        while (lineEnd !== -1) {
          const rawLine = buffer.slice(0, lineEnd).trim()
          buffer = buffer.slice(lineEnd + 1)
          const status = await handleDataLine(rawLine)
          if (status === 'done') {
            const tail = thinkFilter.flush()
            if (tail) {
              fullText += tail
              await params.onDelta(tail)
            }
            return fullText
          }
          lineEnd = buffer.indexOf('\n')
        }
      }

      const trailing = decoder.decode().trim()
      if (trailing) {
        await handleDataLine(trailing)
      }
      const tail = thinkFilter.flush()
      if (tail) {
        fullText += tail
        await params.onDelta(tail)
      }

      return fullText
    },
  }
}
