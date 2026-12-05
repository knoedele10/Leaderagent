import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react'
import type { ModelDescriptor } from '@leader/shared'
import { ApiRequestError, adminApi, workbenchApi, type ModelSettingsView } from '../../api/client'
import { AsyncSection, useToast } from '../../app/ui'

const SOURCE_LABEL: Record<string, string> = {
  override: '后台配置生效',
  env: '环境变量生效',
  fallback: '内置规则引擎',
}

export function ModelsPanel({ onExpire }: { onExpire: (message?: string) => void }): ReactElement {
  const [view, setView] = useState<ModelSettingsView | null>(null)
  const [provider, setProvider] = useState('fallback')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState('')
  const [modelLabel, setModelLabel] = useState('')
  const [supportsImage, setSupportsImage] = useState(false)
  const [models, setModels] = useState<ModelDescriptor[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [probe, setProbe] = useState<{ ok: boolean; message: string; models: string[] } | null>(null)
  const toast = useToast()

  const applyView = useCallback((next: ModelSettingsView) => {
    setView(next)
    setProvider(next.provider ?? 'fallback')
    setBaseUrl(next.baseUrl ?? '')
    setModelId(next.modelId ?? '')
    setModelLabel(next.modelLabel ?? '')
    setSupportsImage(Boolean(next.supportsImage))
    setApiKey('')
  }, [])

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const settings = await adminApi.modelSettings()
      applyView(settings)
      const catalog = await workbenchApi.models()
      setModels(catalog.models)
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '模型设置暂时无法读取，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire, applyView])

  useEffect(() => { void load() }, [load])

  function changeProvider(next: string): void {
    setProvider(next)
    setProbe(null)
    const definition = view?.providers?.[next]
    if (next === 'fallback') {
      setBaseUrl('')
      setApiKey('')
      setModelId(view?.providers?.fallback?.modelId ?? '')
      setModelLabel('')
      return
    }
    if (definition) {
      setBaseUrl(definition.url ?? '')
      setModelId(definition.modelId)
    }
  }

  function payload(includeKey: boolean): Record<string, unknown> {
    return {
      provider,
      ...(provider === 'fallback' ? {} : { baseUrl: baseUrl.trim() }),
      modelId: modelId.trim(),
      ...(modelLabel.trim() ? { modelLabel: modelLabel.trim() } : {}),
      supportsImage,
      ...(includeKey && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    }
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (busy) return
    setBusy('save')
    setProbe(null)
    try {
      const saved = await adminApi.saveModelSettings(payload(true))
      applyView(saved)
      toast.push('模型设置已保存。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '保存失败，请稍后重试。', 'error')
    } finally {
      setBusy('')
    }
  }

  async function testConnection(): Promise<void> {
    if (busy) return
    setBusy('test')
    setProbe(null)
    try {
      const result = await adminApi.testModelSettings(payload(true))
      setProbe({ ok: result.ok, message: result.message ?? (result.ok ? '连接正常。' : '连接失败。'), models: result.models ?? [] })
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setProbe({ ok: false, message: err instanceof ApiRequestError && err.status < 500 ? err.message : '探测失败，请稍后重试。', models: [] })
    } finally {
      setBusy('')
    }
  }

  async function clearKey(): Promise<void> {
    if (busy) return
    setBusy('clear')
    try {
      const saved = await adminApi.resetModelSettings()
      applyView(saved)
      toast.push('已清除后台模型配置，回到默认状态。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '清除失败，请稍后重试。', 'error')
    } finally {
      setBusy('')
    }
  }

  const providers = view?.providers ?? {}
  const isFallback = provider === 'fallback'

  return (
    <AsyncSection
      phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
      error={{ message: error, retry: () => { void load() } }}
    >
      <div className="stack">
        <div className="panel">
          <div className="panel-head">
            <h3>当前生效配置</h3>
            <span className="spacer" />
            <span className="hint">{SOURCE_LABEL[view?.source ?? 'fallback'] ?? view?.source}</span>
          </div>
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
            <Metric label="服务商" value={providers[provider]?.label ?? provider} />
            <Metric label="模型 ID" value={view?.modelId ?? '—'} />
            <Metric label="API 密钥" value={view?.hasApiKey ? (view.apiKeyMask || '已配置') : '未配置'} />
            <Metric label="视觉能力" value={view?.supportsImage ? '支持图片' : '纯文本'} />
          </div>
          {view?.updatedAt ? <p className="hint" style={{ marginTop: 10 }}>最后更新：{view.updatedAt.slice(0, 16).replace('T', ' ')}</p> : null}
        </div>

        <form className="panel" onSubmit={(event) => { void save(event) }}>
          <h3>模型与 API 密钥</h3>
          <p className="hint">密钥只写入服务端，页面仅回显掩码，不返回明文。</p>

          <div className="field">
            <label htmlFor="admin-model-provider">服务商</label>
            <select id="admin-model-provider" value={provider} onChange={(event) => changeProvider(event.target.value)}>
              {Object.entries(providers).map(([id, definition]) => (
                <option key={id} value={id}>{definition.label}</option>
              ))}
            </select>
          </div>

          {!isFallback ? (
            <>
              <div className="field">
                <label htmlFor="admin-model-base">接口地址</label>
                <input
                  id="admin-model-base" value={baseUrl} maxLength={300}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder="https://api.example.com/v1"
                />
              </div>
              <div className="field">
                <label htmlFor="admin-model-key">API 密钥</label>
                <input
                  id="admin-model-key" type="password" autoComplete="off"
                  value={apiKey} maxLength={200}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder={view?.hasApiKey ? '已配置（留空表示不修改）' : '填入服务商 API 密钥'}
                />
              </div>
            </>
          ) : (
            <p className="hint">内置规则分身引擎免密钥联调，无需配置地址与密钥。</p>
          )}

          <div className="field">
            <label htmlFor="admin-model-id">模型 ID</label>
            <input
              id="admin-model-id" value={modelId} maxLength={128}
              onChange={(event) => setModelId(event.target.value)}
              placeholder="如 deepseek-chat"
            />
          </div>

          <div className="field">
            <label htmlFor="admin-model-label">显示名称（可选）</label>
            <input
              id="admin-model-label" value={modelLabel} maxLength={80}
              onChange={(event) => setModelLabel(event.target.value)}
              placeholder="留空则用默认名称"
            />
          </div>

          <label className="disposition" style={{ display: 'inline-flex' }}>
            <input type="checkbox" checked={supportsImage} onChange={(event) => setSupportsImage(event.target.checked)} />
            支持图片输入
          </label>

          {probe ? (
            <div className="trace-box">
              <h3>{probe.ok ? '连接正常' : '连接失败'}</h3>
              <p className="source-meta">{probe.message}</p>
              {probe.models.length ? (
                <p className="source-meta">可用模型：{probe.models.slice(0, 12).join('、')}{probe.models.length > 12 ? ' …' : ''}</p>
              ) : null}
            </div>
          ) : null}

          <div className="panel-actions">
            <button type="submit" className="btn pri" disabled={busy !== ''}>
              {busy === 'save' ? '保存中…' : '保存配置'}
            </button>
            <button type="button" className="btn sec" disabled={busy !== ''} onClick={() => { void testConnection() }}>
              {busy === 'test' ? '探测中…' : '测试连接'}
            </button>
            <button type="button" className="btn gho" disabled={busy !== ''} onClick={() => { void clearKey() }}>
              {busy === 'clear' ? '清除中…' : '清除后台配置'}
            </button>
          </div>
        </form>

        <div className="panel">
          <div className="panel-head">
            <h3>可用模型目录</h3>
            <span className="spacer" />
            <span className="hint">只读展示，不暴露密钥与内网地址</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>模型</th><th>标识</th><th>能力</th><th>默认</th></tr>
              </thead>
              <tbody>
                {models.map((model) => (
                  <tr key={model.id}>
                    <td>{model.label}</td>
                    <td className="hint">{model.id}</td>
                    <td>
                      {model.supportsImage
                        ? <span className="tag info">支持图片</span>
                        : <span className="tag neutral">纯文本</span>}
                    </td>
                    <td>{model.id === view?.modelId ? <span className="tag ok">当前</span> : <span className="hint">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </AsyncSection>
  )
}

function Metric({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div>
      <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650 }}>{value}</div>
      <div className="hint">{label}</div>
    </div>
  )
}
