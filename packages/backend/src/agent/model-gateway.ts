import type { ModelCatalogResponse, ModelDescriptor } from '@leader/shared'
import { createThinkTagStreamFilter, extractJsonObject } from './model-codec.js'
import { sendModel } from './model-transport.js'
import { isLocalEndpointUrl, loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID, LOCAL_MODELS_CACHE_MS } from './model-config.js'
import type { ModelGateway, ModelGatewayConfig, JsonCompletionParams, TextStreamParams } from './model-config.js'
export { createThinkTagStreamFilter, extractJsonObject, stripThinkingBlocks } from './model-codec.js'
export { loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID } from './model-config.js'
export type { ModelGateway, ModelGatewayConfig, JsonCompletionParams, TextStreamParams } from './model-config.js'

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

export function createModelGateway(
  overridesOrResolver?: Partial<ModelGatewayConfig> | (() => ModelGatewayConfig),
): ModelGateway {
  const staticConfig = typeof overridesOrResolver === 'function' ? undefined : loadModelGatewayConfig(overridesOrResolver)
  let cachedLocalModels: { url: string; fetchedAt: number; models: ModelDescriptor[] } | null = null

  const state = () => {
    const config = typeof overridesOrResolver === 'function' ? overridesOrResolver() : staticConfig!
    const localEndpoint = isLocalEndpointUrl(config.baseUrl)
    const remoteConfigured = Boolean(config.baseUrl && (config.apiKey || localEndpoint) && config.modelId !== LOCAL_FALLBACK_MODEL_ID)
    return { config, localEndpoint, remoteConfigured }
  }

  const buildHeaders = (config: ModelGatewayConfig): Record<string, string> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`
    }
    return headers
  }

  const resolveRequestModel = (config: ModelGatewayConfig, requestedModelId?: string): string => {
    if (requestedModelId && requestedModelId !== LOCAL_FALLBACK_MODEL_ID) {
      return requestedModelId
    }
    return config.modelId === LOCAL_FALLBACK_MODEL_ID ? 'qwen2.5:7b' : config.modelId
  }

  const discoverLocalModels = async (config: ModelGatewayConfig, localEndpoint: boolean): Promise<ModelDescriptor[]> => {
    if (!config.baseUrl || !localEndpoint) return []
    const now = Date.now()
    if (cachedLocalModels && cachedLocalModels.url === config.baseUrl && now - cachedLocalModels.fetchedAt < LOCAL_MODELS_CACHE_MS) {
      return cachedLocalModels.models
    }

    try {
      const res = await sendModel(normalizeModelsEndpoint(config.baseUrl), {
        method: 'GET', headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
        signal: AbortSignal.timeout(1500),
      }, true)
      if (!res.ok) return cachedLocalModels?.url === config.baseUrl ? cachedLocalModels.models : []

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
        cachedLocalModels = { url: config.baseUrl, fetchedAt: now, models: discovered }
      }
      return discovered
    } catch {
      return cachedLocalModels?.url === config.baseUrl ? cachedLocalModels.models : []
    }
  }

  return {
    canUseLocalModel() {
      const { config, localEndpoint } = state()
      return localEndpoint && /^https?:\/\//i.test(config.baseUrl ?? '')
    },
    isRemoteConfigured(): boolean {
      return state().remoteConfigured
    },

    async getCatalog(): Promise<ModelCatalogResponse> {
      const { config, localEndpoint, remoteConfigured } = state()
      const models: ModelDescriptor[] = []
      const seen = new Set<string>()

      if (remoteConfigured) {
        if (localEndpoint) {
          const discovered = await discoverLocalModels(config, localEndpoint)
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
      const { config, localEndpoint, remoteConfigured } = state()
      if (!remoteConfigured || !config.baseUrl) {
        return null
      }

      const targetModel = resolveRequestModel(config, params.modelId)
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
        return sendModel(normalizeChatCompletionsEndpoint(config.baseUrl!), {
          method: 'POST', headers: buildHeaders(config), body: JSON.stringify(bodyObj), signal: params.signal,
        }, localEndpoint)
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
      const { config, localEndpoint, remoteConfigured } = state()
      if (!remoteConfigured || !config.baseUrl) {
        return null
      }

      const targetModel = resolveRequestModel(config, params.modelId)
      const effectiveSystem = /qwen3/i.test(targetModel)
        ? `${params.systemPrompt}\n/no_think`
        : params.systemPrompt

      const response = await sendModel(normalizeChatCompletionsEndpoint(config.baseUrl), {
        method: 'POST',
        headers: buildHeaders(config),
        body: JSON.stringify({
          model: targetModel,
          temperature: 0.3,
          stream: true,
          messages: [
            { role: 'system', content: effectiveSystem },
            { role: 'user', content: params.userPrompt },
          ],
        }),
        signal: params.signal,
      }, localEndpoint)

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
