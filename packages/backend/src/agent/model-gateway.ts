import type { ModelCatalogResponse, ModelDescriptor } from '@leader/shared'
import { extractJsonObject, stripThinkingBlocks } from './model-codec.js'
import { readModelStream } from './model-stream.js'
import { ModelHttpError, normalizeChatCompletionsEndpoint, normalizeModelsEndpoint, readResponseTextBounded, sendModel, shortReplySettings, type ModelTransport } from './model-transport.js'
import { canUseSavedCloudChat, isLocalEndpointUrl, loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID, LOCAL_MODELS_CACHE_MS } from './model-config.js'
import type { ModelGateway, ModelGatewayConfig, JsonCompletionParams, TextStreamParams } from './model-config.js'
export { createThinkTagStreamFilter, extractJsonObject, stripThinkingBlocks } from './model-codec.js'
export { loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID } from './model-config.js'
export type { ModelGateway, ModelGatewayConfig, JsonCompletionParams, TextStreamParams } from './model-config.js'

function isEmbeddingOrRerankModel(modelId: string): boolean {
  return /embed|bge-|rerank/i.test(modelId)
}

function supportsImageModel(modelId: string): boolean {
  return /vl|vision|llava|minicpm-v/i.test(modelId)
}

export function createModelGateway(
  overridesOrResolver?: Partial<ModelGatewayConfig> | (() => ModelGatewayConfig),
  transport: ModelTransport = sendModel,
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
    if (isLocalEndpointUrl(config.baseUrl) && requestedModelId && requestedModelId !== LOCAL_FALLBACK_MODEL_ID) return requestedModelId
    // A cloud catalog exposes only the currently configured model, even after a concurrent settings change.
    return config.modelId
  }

  const discoverLocalModels = async (config: ModelGatewayConfig, localEndpoint: boolean): Promise<ModelDescriptor[]> => {
    if (!config.baseUrl || !localEndpoint) return []
    const now = Date.now()
    if (cachedLocalModels && cachedLocalModels.url === config.baseUrl && now - cachedLocalModels.fetchedAt < LOCAL_MODELS_CACHE_MS) {
      return cachedLocalModels.models
    }

    try {
      const res = await transport(normalizeModelsEndpoint(config.baseUrl), {
        method: 'GET', headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
        signal: AbortSignal.timeout(1500),
      }, true)
      if (!res.ok) {
        await res.body?.cancel()
        return cachedLocalModels?.url === config.baseUrl ? cachedLocalModels.models : []
      }
      const payload = JSON.parse(await readResponseTextBounded(res, 256 * 1024)) as { data?: Array<{ id?: string }> }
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

  async function requestJson<T>(params: JsonCompletionParams, target: ReturnType<typeof state>): Promise<T | null> {
    const { config, localEndpoint, remoteConfigured } = target
    if (!remoteConfigured || !config.baseUrl || (params.localOnly && !localEndpoint)) return null

    const targetModel = resolveRequestModel(config, params.modelId)
    const effectiveSystem = /qwen3/i.test(targetModel) ? `${params.systemPrompt}\n/no_think` : params.systemPrompt
    const url = normalizeChatCompletionsEndpoint(config.baseUrl)
    const sendRequest = (useResponseFormat: boolean) => {
      const body = {
        model: targetModel,
        temperature: 0.1,
        stream: false,
        ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
        messages: [{ role: 'system', content: effectiveSystem }, { role: 'user', content: params.userPrompt }],
      }
      return transport(url, { method: 'POST', headers: buildHeaders(config), body: JSON.stringify(body), signal: params.signal }, localEndpoint)
    }

    let response = await sendRequest(true)
    if (response.status === 400) {
      await response.body?.cancel()
      response = await sendRequest(false)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new ModelHttpError(response.status)
    }
    const data = JSON.parse(await readResponseTextBounded(response, 512 * 1024)) as { choices?: Array<{ message?: { content?: unknown } }> } | null
    const content = data?.choices?.[0]?.message?.content
    return typeof content === 'string' ? extractJsonObject<T>(content) : null
  }

  return {
    canUseLocalModel() {
      const { config, localEndpoint, remoteConfigured } = state()
      return localEndpoint && remoteConfigured && /^https?:\/\//i.test(config.baseUrl ?? '')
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
              models.push(item.id === config.modelId ? { ...item, label: config.modelLabel, supportsImage: config.supportsImage } : item)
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

    completeJson<T>(params: JsonCompletionParams): Promise<T | null> {
      return requestJson<T>(params, state())
    },

    async completeCloudText(params) {
      // Authorize and send using the same snapshot: settings hot reload must not redirect a Brain payload.
      const { config } = state()
      if (!config.baseUrl || !canUseSavedCloudChat(config)) return null
      const url = normalizeChatCompletionsEndpoint(config.baseUrl)
      const response = await transport(url, { method: 'POST', headers: buildHeaders(config), signal: params.signal,
        body: JSON.stringify({ model: config.modelId, stream: false, max_tokens: 600, temperature: 0.3, ...shortReplySettings(url),
          messages: [{ role: 'system', content: /qwen3/i.test(config.modelId) ? `${params.systemPrompt}\n/no_think` : params.systemPrompt },
            { role: 'user', content: params.userPrompt }] }),
      }, false)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new ModelHttpError(response.status)
      }
      const data = JSON.parse(await readResponseTextBounded(response, 512 * 1024)) as { choices?: Array<{ message?: { content?: unknown } }> }
      const content = data?.choices?.[0]?.message?.content
      return typeof content === 'string' ? stripThinkingBlocks(content) : ''
    },

    async streamText(params: TextStreamParams): Promise<string | null> {
      const { config, localEndpoint, remoteConfigured } = state()
      if (!remoteConfigured || !config.baseUrl || (params.localOnly && !localEndpoint)) {
        return null
      }

      const targetModel = resolveRequestModel(config, params.modelId)
      const effectiveSystem = /qwen3/i.test(targetModel)
        ? `${params.systemPrompt}\n/no_think`
        : params.systemPrompt

      const response = await transport(normalizeChatCompletionsEndpoint(config.baseUrl), {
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

      return readModelStream(response, params.onDelta)
    },
  }
}
