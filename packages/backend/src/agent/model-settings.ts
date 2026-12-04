import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { canUseSavedCloudChat, isLocalEndpointUrl, loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID, type ModelGatewayConfig } from './model-config.js'
import { probeModel, type ModelConnectionTestResult } from './model-probe.js'
import { ModelSettingsValidationError, normalizeModelHost, validateModelBaseUrl } from './model-url-guard.js'
export { ModelSettingsValidationError, validateModelBaseUrl } from './model-url-guard.js'

export type ModelProviderId = 'ollama' | 'lmstudio' | 'deepseek' | 'qwen' | 'openai_compatible' | 'fallback'

export const MODEL_PROVIDERS: Readonly<Record<ModelProviderId, { label: string; url?: string; modelId: string }>> = {
  ollama: { label: 'Ollama 本地', url: 'http://127.0.0.1:11434/v1', modelId: 'qwen2.5:7b' },
  lmstudio: { label: 'LM Studio 本地', url: 'http://127.0.0.1:1234/v1', modelId: 'qwen2.5-7b-instruct' },
  deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' },
  qwen: { label: '通义千问 (DashScope)', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', modelId: 'qwen-plus' },
  openai_compatible: { label: 'OpenAI 兼容自定义', modelId: 'gpt-4o-mini' },
  fallback: { label: '内置规则分身引擎（免密钥）', modelId: LOCAL_FALLBACK_MODEL_ID },
}

export interface PersistedModelSettings {
  provider: ModelProviderId
  baseUrl?: string
  apiKey?: string
  modelId: string
  modelLabel?: string
  supportsImage: boolean
  updatedAt: string
}

export interface AdminModelSettingsView {
  source: 'override' | 'env' | 'fallback'
  provider: ModelProviderId
  baseUrl: string
  modelId: string
  modelLabel: string
  modelLabelIsDefault: boolean
  supportsImage: boolean
  hasApiKey: boolean
  apiKeyMask: string
  remoteConfigured: boolean
  cloudChatEnabled: boolean
  storageScope: 'file' | 'memory'
  updatedAt?: string
}

export interface ModelSettingsInput {
  provider?: string
  baseUrl?: string
  apiKey?: string
  clearApiKey?: boolean
  modelId?: string
  modelLabel?: string
  supportsImage?: boolean
}

export function maskApiKey(key: string | undefined): string {
  const clean = key?.trim()
  if (!clean) return ''
  if (clean.length <= 8) return '****'
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`
}

function inferProvider(baseUrl: string | undefined, modelId: string): ModelProviderId {
  if (!baseUrl || modelId === LOCAL_FALLBACK_MODEL_ID) return 'fallback'
  const url = new URL(baseUrl)
  const host = normalizeModelHost(url.hostname)
  if (host === 'api.deepseek.com') return 'deepseek'
  if (host === 'dashscope.aliyuncs.com') return 'qwen'
  if (isLocalEndpointUrl(baseUrl)) return url.port === '1234' ? 'lmstudio' : 'ollama'
  return 'openai_compatible'
}

function defaultLabelFor(provider: ModelProviderId, baseUrl: string | undefined, modelId: string): string {
  if (provider === 'fallback' || modelId === LOCAL_FALLBACK_MODEL_ID) return '内置规则分身引擎（免密钥联调）'
  if (isLocalEndpointUrl(baseUrl)) return `本地大模型 (${modelId})`
  return `${MODEL_PROVIDERS[provider].label} (${modelId})`
}

function asProvider(value: unknown): ModelProviderId {
  if (typeof value === 'string' && Object.hasOwn(MODEL_PROVIDERS, value)) return value as ModelProviderId
  throw new ModelSettingsValidationError('不支持的模型提供商类型。')
}

const visibleKey = /^[\x21-\x7e]+$/u

function validateSaved(data: unknown): PersistedModelSettings {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid model settings')
  const v = data as Record<string, unknown>
  const provider = asProvider(v.provider)
  if (typeof v.modelId !== 'string' || !v.modelId.trim() || v.modelId.length > 128 || /[\r\n\u0000]/u.test(v.modelId)
    || (v.modelLabel !== undefined && (typeof v.modelLabel !== 'string' || v.modelLabel.length > 64))
    || typeof v.supportsImage !== 'boolean' || typeof v.updatedAt !== 'string' || !Number.isFinite(Date.parse(v.updatedAt))
    || (v.apiKey !== undefined && (typeof v.apiKey !== 'string' || !visibleKey.test(v.apiKey)))
    || (v.baseUrl !== undefined && typeof v.baseUrl !== 'string')) throw new Error('Invalid model settings')
  const baseUrl = typeof v.baseUrl === 'string' ? validateModelBaseUrl(v.baseUrl) : undefined
  if (provider === 'fallback' ? v.modelId !== LOCAL_FALLBACK_MODEL_ID || baseUrl || v.apiKey
    : v.modelId === LOCAL_FALLBACK_MODEL_ID || !baseUrl || (!isLocalEndpointUrl(baseUrl) && !v.apiKey)) throw new Error('Incomplete model settings')
  return { provider, modelId: v.modelId, supportsImage: v.supportsImage, updatedAt: v.updatedAt,
    ...(baseUrl ? { baseUrl } : {}), ...(typeof v.modelLabel === 'string' ? { modelLabel: v.modelLabel } : {}),
    ...(typeof v.apiKey === 'string' ? { apiKey: v.apiKey } : {}) }
}

function writeSettings(filePath: string, value: PersistedModelSettings) {
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temp, filePath)
  } catch (err) {
    try { rmSync(temp, { force: true }) } catch { /* keep the original error */ }
    throw err
  }
}

export interface ModelSettingsStore {
  getGatewayConfig(): ModelGatewayConfig
  getView(): AdminModelSettingsView
  save(input: ModelSettingsInput): AdminModelSettingsView
  reset(): AdminModelSettingsView
  testConnection(input?: ModelSettingsInput): Promise<ModelConnectionTestResult>
}

export function createModelSettingsStore(options: { dbPath?: string } = {}): ModelSettingsStore {
  const filePath = options.dbPath && options.dbPath !== ':memory:'
    ? join(dirname(resolve(options.dbPath)), 'model-config.json') : undefined

  const readSaved = (): PersistedModelSettings | undefined => {
    if (!filePath || !existsSync(filePath)) return undefined
    try {
      return validateSaved(JSON.parse(readFileSync(filePath, 'utf8')))
    } catch {
      console.warn('忽略无效的 model-config.json，使用环境或内置配置。')
      return undefined
    }
  }
  let override: PersistedModelSettings | undefined = readSaved()

  const activeConfig = (): { cfg: ModelGatewayConfig; source: 'override' | 'env' | 'fallback'; provider: ModelProviderId; updatedAt?: string } => {
    if (override) {
      const label = override.modelLabel?.trim() || defaultLabelFor(override.provider, override.baseUrl, override.modelId)
      return {
        source: 'override', provider: override.provider, updatedAt: override.updatedAt,
        cfg: { ...(override.baseUrl ? { baseUrl: override.baseUrl } : {}), ...(override.apiKey ? { apiKey: override.apiKey } : {}),
          modelId: override.modelId, modelLabel: label, supportsImage: override.supportsImage, savedByAdmin: true },
      }
    }
    const envCfg = loadModelGatewayConfig()
    const provider = inferProvider(envCfg.baseUrl, envCfg.modelId)
    return { source: envCfg.baseUrl && envCfg.modelId !== LOCAL_FALLBACK_MODEL_ID ? 'env' : 'fallback', provider, cfg: envCfg }
  }

  const resolveInput = (input: ModelSettingsInput, current = activeConfig(),
    keySource: Pick<ModelGatewayConfig, 'baseUrl' | 'apiKey'> | undefined = override): PersistedModelSettings => {
    const provider = input.provider !== undefined ? asProvider(input.provider) : current.provider
    if (provider === 'fallback') {
      return { provider, modelId: LOCAL_FALLBACK_MODEL_ID, modelLabel: '内置规则分身引擎（免密钥联调）',
        supportsImage: false, updatedAt: new Date().toISOString() }
    }
    const sameProvider = provider === current.provider
    const rawUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl
      : (sameProvider ? current.cfg.baseUrl : undefined) ?? MODEL_PROVIDERS[provider].url ?? ''
    if (!rawUrl) throw new ModelSettingsValidationError('请填写 API Base URL。')
    const baseUrl = validateModelBaseUrl(rawUrl)
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if ((rawKey && !visibleKey.test(rawKey)) || (input.apiKey && /[\r\n\u0000]/u.test(input.apiKey))) {
      throw new ModelSettingsValidationError('API Key 含有非法字符。')
    }
    const sameEndpoint = keySource?.baseUrl && (() => {
      try { return validateModelBaseUrl(keySource.baseUrl) === baseUrl } catch { return false }
    })()
    const reusableKey = sameEndpoint ? keySource?.apiKey : undefined
    const keepMasked = rawKey !== '' && Boolean(reusableKey && rawKey === maskApiKey(reusableKey))
    const apiKey = input.clearApiKey ? undefined : rawKey && !keepMasked ? rawKey : reusableKey
    if (!isLocalEndpointUrl(baseUrl) && !apiKey) {
      throw new ModelSettingsValidationError('远程模型接口需要提供 API Key（本机地址免密钥）。')
    }
    const modelId = (typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim()
      : sameProvider ? current.cfg.modelId : MODEL_PROVIDERS[provider].modelId).slice(0, 128)
    if (modelId === LOCAL_FALLBACK_MODEL_ID) throw new ModelSettingsValidationError('内置规则模型只能用于内置规则引擎。')
    if (/[\r\n\u0000]/u.test(modelId)) throw new ModelSettingsValidationError('Model ID 格式非法。')
    const rawLabel = typeof input.modelLabel === 'string' ? input.modelLabel.trim().slice(0, 64)
      : sameProvider ? override?.modelLabel ?? '' : ''
    const supportsImage = typeof input.supportsImage === 'boolean' ? input.supportsImage
      : sameProvider && modelId === current.cfg.modelId ? current.cfg.supportsImage : /vl|vision|llava|minicpm-v/i.test(modelId)
    return {
      provider, baseUrl, ...(apiKey ? { apiKey } : {}), modelId,
      ...(rawLabel ? { modelLabel: rawLabel } : {}), supportsImage, updatedAt: new Date().toISOString(),
    }
  }

  const toView = (): AdminModelSettingsView => {
    const { cfg, source, provider, updatedAt } = activeConfig()
    const local = isLocalEndpointUrl(cfg.baseUrl)
    return {
      source, provider, baseUrl: cfg.baseUrl ?? '', modelId: cfg.modelId, modelLabel: cfg.modelLabel,
      modelLabelIsDefault: source === 'override' ? !override?.modelLabel || provider === 'fallback'
        : /^(?:内置规则分身引擎|本地大模型 \(|外部大模型 \()/u.test(cfg.modelLabel),
      supportsImage: cfg.supportsImage, hasApiKey: Boolean(cfg.apiKey), apiKeyMask: maskApiKey(cfg.apiKey),
      remoteConfigured: Boolean(cfg.baseUrl && (cfg.apiKey || local) && cfg.modelId !== LOCAL_FALLBACK_MODEL_ID),
      cloudChatEnabled: canUseSavedCloudChat(cfg),
      storageScope: filePath ? 'file' : 'memory', ...(updatedAt ? { updatedAt } : {}),
    }
  }

  return {
    getGatewayConfig: () => activeConfig().cfg,
    getView: toView,
    save(input) {
      const next = resolveInput(input)
      if (filePath) writeSettings(filePath, next)
      override = next
      return toView()
    },
    reset() {
      if (filePath) rmSync(filePath, { force: true })
      override = undefined
      return toView()
    },
    async testConnection(input) {
      const current = activeConfig()
      const next = input && Object.keys(input).length
        ? resolveInput(input, current, current.cfg)
        : { provider: current.provider, ...current.cfg }
      if (next.provider === 'fallback' || !next.baseUrl) {
        return { ok: true, latencyMs: 0, message: '内置规则分身引擎无需外部 API，已就绪。', models: [] }
      }
      return probeModel({ baseUrl: next.baseUrl, apiKey: next.apiKey, modelId: next.modelId })
    },
  }
}
