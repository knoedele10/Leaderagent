import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import type { ModelCatalogResponse } from '@leader/shared'
import { isLocalEndpointUrl, normalizeModelHost, validateModelBaseUrl } from './model-url-guard.js'
export { isLocalEndpointUrl } from './model-url-guard.js'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export const LOCAL_FALLBACK_MODEL_ID = 'local-leader-twin'

export const LOCAL_MODELS_CACHE_MS = 10_000

export interface ModelGatewayConfig {
  baseUrl?: string
  apiKey?: string
  modelId: string
  modelLabel: string
  supportsImage: boolean
  savedByAdmin?: boolean
}

export interface JsonCompletionParams {
  modelId?: string
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
  localOnly?: boolean
}

export interface TextStreamParams {
  modelId?: string
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
  localOnly?: boolean
  onDelta: (chunk: string) => void | Promise<void>
}

export interface ModelGateway {
  isRemoteConfigured(): boolean
  canUseLocalModel?(): boolean
  getCatalog(): ModelCatalogResponse | Promise<ModelCatalogResponse>
  completeJson<T>(params: JsonCompletionParams): Promise<T | null>
  completeCloudText?(params: Omit<JsonCompletionParams, 'modelId' | 'localOnly'>): Promise<string | null>
  streamText(params: TextStreamParams): Promise<string | null>
}

export function canUseSavedCloudChat(config: ModelGatewayConfig): boolean {
  if (!config.savedByAdmin || !config.apiKey?.trim() || !config.modelId.trim() || config.modelId === LOCAL_FALLBACK_MODEL_ID) return false
  try {
    const url = new URL(validateModelBaseUrl(config.baseUrl ?? ''))
    return url.protocol === 'https:' && !isLocalEndpointUrl(url.href)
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

  const rawBaseUrl = overrides?.baseUrl ?? pick('WORKBENCH_MODEL_URL') ?? defaultProviderUrl
  let baseUrl: string | undefined
  try { if (rawBaseUrl) baseUrl = validateModelBaseUrl(rawBaseUrl) } catch { /* invalid settings do not activate a model */ }
  const host = baseUrl ? normalizeModelHost(new URL(baseUrl).hostname) : ''
  const local = isLocalEndpointUrl(baseUrl)
  const vendorKey = local || provider === 'ollama' || provider === 'lmstudio' ? undefined
    : host === 'api.deepseek.com' ? pick('DEEPSEEK_API_KEY')
    : host === 'api.openai.com' ? pick('OPENAI_API_KEY') : undefined
  const apiKey = overrides?.apiKey ?? pick('WORKBENCH_MODEL_API_KEY') ?? vendorKey

  const modelId =
    overrides?.modelId ??
    pick('WORKBENCH_MODEL_ID') ??
    (provider === 'ollama'
      ? 'qwen2.5:7b'
      : provider === 'deepseek'
        ? 'deepseek-chat'
        : LOCAL_FALLBACK_MODEL_ID)

  const keylessLocal = local
  const remoteConfigured = Boolean(baseUrl && (apiKey || keylessLocal) && modelId !== LOCAL_FALLBACK_MODEL_ID)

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
