import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isLocalEndpointUrl, loadModelGatewayConfig, LOCAL_FALLBACK_MODEL_ID, type ModelGatewayConfig } from './model-config.js'
import { sendModel } from './model-transport.js'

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
  supportsImage: boolean
  hasApiKey: boolean
  apiKeyMask: string
  remoteConfigured: boolean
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

export class ModelSettingsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelSettingsValidationError'
  }
}

const BLOCKED_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.azure.com'])

export function maskApiKey(key: string | undefined): string {
  const clean = key?.trim()
  if (!clean) return ''
  if (clean.length <= 8) return '****'
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (BLOCKED_HOSTS.has(h)) return true
  if (h === '100.100.100.200' || h.startsWith('169.254.')) return true
  return /^fe[89ab][0-9a-f]:/i.test(h)
}

export function validateModelBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { throw new ModelSettingsValidationError('API Base URL 格式无效。') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ModelSettingsValidationError('仅支持 http:// 或 https:// 协议的 API 地址。')
  }
  if (parsed.username || parsed.password) {
    throw new ModelSettingsValidationError('API 地址中不能内嵌用户名或密码。')
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new ModelSettingsValidationError('该主机地址存在安全限制，禁止配置为模型接口。')
  }
  return trimmed
}

function inferProvider(baseUrl: string | undefined, modelId: string): ModelProviderId {
  if (!baseUrl || modelId === LOCAL_FALLBACK_MODEL_ID) return 'fallback'
  if (baseUrl.includes('deepseek.com')) return 'deepseek'
  if (baseUrl.includes('dashscope.aliyuncs.com')) return 'qwen'
  if (baseUrl.includes(':1234')) return 'lmstudio'
  if (isLocalEndpointUrl(baseUrl)) return 'ollama'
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

export interface ModelSettingsStore {
  getGatewayConfig(): ModelGatewayConfig
  getView(): AdminModelSettingsView
  save(input: ModelSettingsInput): AdminModelSettingsView
  reset(): AdminModelSettingsView
  testConnection(input?: ModelSettingsInput): Promise<{ ok: boolean; latencyMs: number; message: string; models?: string[] }>
}

export function createModelSettingsStore(options: { dbPath?: string } = {}): ModelSettingsStore {
  const filePath = options.dbPath && options.dbPath !== ':memory:'
    ? join(dirname(resolve(options.dbPath)), 'model-config.json') : undefined

  const readSaved = (): PersistedModelSettings | undefined => {
    if (!filePath || !existsSync(filePath)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedModelSettings>
      if (!parsed || typeof parsed.modelId !== 'string' || !Object.hasOwn(MODEL_PROVIDERS, String(parsed.provider))) return undefined
      return parsed as PersistedModelSettings
    } catch { return undefined }
  }
  let override: PersistedModelSettings | undefined = readSaved()

  const activeConfig = (): { cfg: ModelGatewayConfig; source: 'override' | 'env' | 'fallback'; provider: ModelProviderId; updatedAt?: string } => {
    if (override) {
      const label = override.modelLabel?.trim() || defaultLabelFor(override.provider, override.baseUrl, override.modelId)
      return {
        source: 'override', provider: override.provider, updatedAt: override.updatedAt,
        cfg: { ...(override.baseUrl ? { baseUrl: override.baseUrl } : {}), ...(override.apiKey ? { apiKey: override.apiKey } : {}),
          modelId: override.modelId, modelLabel: label, supportsImage: override.supportsImage },
      }
    }
    const envCfg = loadModelGatewayConfig()
    const provider = inferProvider(envCfg.baseUrl, envCfg.modelId)
    return { source: envCfg.baseUrl && envCfg.modelId !== LOCAL_FALLBACK_MODEL_ID ? 'env' : 'fallback', provider, cfg: envCfg }
  }

  const resolveInput = (input: ModelSettingsInput, current = activeConfig()): PersistedModelSettings => {
    const provider = input.provider !== undefined ? asProvider(input.provider) : current.provider
    if (provider === 'fallback') {
      return { provider, modelId: LOCAL_FALLBACK_MODEL_ID, modelLabel: '内置规则分身引擎（免密钥联调）',
        supportsImage: false, updatedAt: new Date().toISOString() }
    }
    const rawUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim()
      ? input.baseUrl : MODEL_PROVIDERS[provider].url ?? current.cfg.baseUrl ?? ''
    if (!rawUrl) throw new ModelSettingsValidationError('请填写 API Base URL。')
    const baseUrl = validateModelBaseUrl(rawUrl)
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    const sameOrigin = Boolean(override?.baseUrl && (() => {
      try { return new URL(override.baseUrl).origin === new URL(baseUrl).origin } catch { return false }
    })())
    const reusableKey = override?.apiKey && sameOrigin ? override.apiKey : undefined
    const keepMasked = rawKey !== '' && Boolean(reusableKey && rawKey === maskApiKey(reusableKey))
    const apiKey = input.clearApiKey ? undefined : rawKey && !keepMasked ? rawKey : reusableKey
    if (!isLocalEndpointUrl(baseUrl) && !apiKey) {
      throw new ModelSettingsValidationError('远程模型接口需要提供 API Key（本机地址免密钥）。')
    }
    const modelId = (typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim()
      : MODEL_PROVIDERS[provider].modelId).slice(0, 128)
    if (/[\r\n]/.test(modelId)) throw new ModelSettingsValidationError('Model ID 格式非法。')
    const rawLabel = typeof input.modelLabel === 'string' ? input.modelLabel.trim().slice(0, 64) : ''
    const supportsImage = typeof input.supportsImage === 'boolean' ? input.supportsImage : /vl|vision|llava|minicpm-v/i.test(modelId)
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
      supportsImage: cfg.supportsImage, hasApiKey: Boolean(cfg.apiKey), apiKeyMask: maskApiKey(cfg.apiKey),
      remoteConfigured: Boolean(cfg.baseUrl && (cfg.apiKey || local) && cfg.modelId !== LOCAL_FALLBACK_MODEL_ID),
      storageScope: filePath ? 'file' : 'memory', ...(updatedAt ? { updatedAt } : {}),
    }
  }

  return {
    getGatewayConfig: () => activeConfig().cfg,
    getView: toView,
    save(input) {
      const next = resolveInput(input)
      override = next
      if (filePath) { mkdirSync(dirname(filePath), { recursive: true }); writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8') }
      return toView()
    },
    reset() {
      override = undefined
      if (filePath && existsSync(filePath)) rmSync(filePath, { force: true })
      return toView()
    },
    async testConnection(input) {
      const hasDraft = Boolean(input && Object.keys(input).length)
      let next: { provider: ModelProviderId; baseUrl?: string; apiKey?: string; modelId: string }
      if (hasDraft) {
        const prov = input!.provider !== undefined ? asProvider(input!.provider) : activeConfig().provider
        const rawKey = typeof input!.apiKey === 'string' ? input!.apiKey.trim() : ''
        const fallbackKey = !input!.clearApiKey && !rawKey ? activeConfig().cfg.apiKey : undefined
        const resolved = resolveInput({ ...input!, ...(fallbackKey ? { apiKey: fallbackKey } : {}) })
        next = resolved.provider === 'fallback' && prov === 'fallback' ? resolved : resolved
      } else {
        const cur = activeConfig()
        next = { provider: cur.provider, ...cur.cfg }
      }
      if (next.provider === 'fallback' || !next.baseUrl) {
        return { ok: true, latencyMs: 0, message: '内置规则分身引擎无需外部 API，已就绪。', models: [] }
      }
      const start = performance.now(), base = next.baseUrl.replace(/\/chat\/completions$/, '').replace(/\/+$/, '')
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(next.apiKey ? { Authorization: `Bearer ${next.apiKey}` } : {}) }
      const local = isLocalEndpointUrl(base)
      try {
        const res = await sendModel(`${base}/models`, { method: 'GET', headers, signal: AbortSignal.timeout(5000) }, local)
        const latencyMs = Math.round(performance.now() - start)
        if (res.ok) {
          const payload = await res.json().catch(() => ({})) as { data?: Array<{ id?: string }> }
          const models = (payload.data ?? []).map(m => m.id?.trim() ?? '').filter(id => id && !/embed|bge-|rerank/i.test(id)).slice(0, 24)
          return { ok: true, latencyMs, message: `连接成功（HTTP ${res.status}，${latencyMs}ms）`, models }
        }
        if (res.status === 401 || res.status === 403) return { ok: false, latencyMs, message: `认证失败（HTTP ${res.status}），请检查 API Key。` }
        const ping = await sendModel(`${base}/chat/completions`, {
          method: 'POST', headers, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ model: next.modelId, max_tokens: 1, temperature: 0, messages: [{ role: 'user', content: 'ping' }] }),
        }, local)
        const pingMs = Math.round(performance.now() - start)
        return ping.ok
          ? { ok: true, latencyMs: pingMs, message: `连接成功（对话接口 HTTP ${ping.status}，${pingMs}ms）`, models: [next.modelId] }
          : { ok: false, latencyMs: pingMs, message: `接口返回 HTTP ${ping.status}，请核对 Base URL、Key 或 Model ID。` }
      } catch (err) {
        return { ok: false, latencyMs: Math.round(performance.now() - start),
          message: err instanceof Error ? `连接失败：${err.message}` : '连接模型接口超时或网络不可达。' }
      }
    },
  }
}
