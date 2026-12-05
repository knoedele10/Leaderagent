import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { MaterialRecord, MaterialStatus } from '@leader/shared'
import { ApiRequestError, adminApi } from '../../api/client'
import { AsyncSection, useToast } from '../../app/ui'

const STATUS_LABEL: Record<MaterialStatus, string> = {
  queued: '排队中',
  processing: '解析蒸馏中',
  ready: '已入库',
  failed: '失败',
}
const STATUS_TONE: Record<MaterialStatus, string> = {
  queued: 'neutral',
  processing: 'info',
  ready: 'ok',
  failed: 'dan',
}
const KIND_LABEL: Record<string, string> = {
  auto: '自动识别',
  policy: '公司制度',
  meeting: '会议纪要',
  chat_log: '聊天记录',
  kb_rules: '知识库规则',
  other: '其他',
}

type BatchState = 'pending' | 'uploading' | 'done' | 'failed'

interface BatchItem {
  id: string
  name: string
  state: BatchState
  message?: string
}

export function MaterialsPanel({ onExpire }: { onExpire: (message?: string) => void }): ReactElement {
  const [materials, setMaterials] = useState<MaterialRecord[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [kind, setKind] = useState('auto')
  const [sourceId, setSourceId] = useState('')
  const [batch, setBatch] = useState<BatchItem[]>([])
  const [files, setFiles] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const [busyId, setBusyId] = useState('')
  const toast = useToast()

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const result = await adminApi.listMaterials()
      setMaterials(result.materials)
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '素材列表暂时无法加载，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire])

  useEffect(() => { void load() }, [load])

  function pick(list: FileList | null): void {
    if (!list) return
    const picked = Array.from(list)
    setFiles(picked)
    setBatch(picked.map((file, index) => ({
      id: file.name + '#' + index,
      name: file.name,
      state: 'pending' as BatchState,
    })))
  }

  async function uploadAll(): Promise<void> {
    if (uploading || batch.length === 0) return
    setUploading(true)
    const results: BatchItem[] = []
    for (const [index, item] of batch.entries()) {
      setBatch((current) => current.map((row) => (row.id === item.id ? { ...row, state: 'uploading' } : row)))
      const picked = files[index]
      if (!picked) {
        const message = '文件已失效，请重新选择。'
        results.push({ ...item, state: 'failed', message })
        setBatch((current) => current.map((row) => (row.id === item.id ? { ...row, state: 'failed', message } : row)))
        continue
      }
      try {
        const content = await picked.text()
        await adminApi.uploadMaterial({
          name: picked.name,
          kind,
          content,
          ...(sourceId.trim() ? { sourceId: sourceId.trim() } : {}),
        })
        results.push({ ...item, state: 'done' })
        setBatch((current) => current.map((row) => (row.id === item.id ? { ...row, state: 'done' } : row)))
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
        const message = err instanceof ApiRequestError && err.status < 500 ? err.message : '投递失败，请重试。'
        results.push({ ...item, state: 'failed', message })
        setBatch((current) => current.map((row) => (row.id === item.id ? { ...row, state: 'failed', message } : row)))
      }
    }
    setUploading(false)
    const failed = results.filter((item) => item.state === 'failed').length
    const done = results.filter((item) => item.state === 'done').length
    if (failed === 0) toast.push(`已投入 ${done} 份素材。`, 'success')
    else toast.push(`投入完成：成功 ${done} 份，失败 ${failed} 份。`, 'error')
    void load()
  }

  async function retry(record: MaterialRecord): Promise<void> {
    setBusyId(record.id)
    try {
      await adminApi.retryMaterial(record.id)
      toast.push('已重新提交处理。', 'success')
      void load()
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '重试失败，请稍后再试。', 'error')
    } finally {
      setBusyId('')
    }
  }

  async function remove(record: MaterialRecord): Promise<void> {
    setBusyId(record.id)
    try {
      await adminApi.deleteMaterial(record.id)
      toast.push('素材已删除。', 'success')
      void load()
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '删除失败，请稍后再试。', 'error')
    } finally {
      setBusyId('')
    }
  }

  return (
    <>
      <div className="panel" style={{ marginBottom: 14 }}>
        <h3>批量投入原始素材</h3>
        <p className="hint">一次可选多份 .md、.markdown、.txt、.json 素材，单份不超过 1 MiB。上传前请先脱敏。</p>
        <div style={{ display: 'flex', gap: 9, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field">
            <label htmlFor="admin-material-kind">素材类型</label>
            <select id="admin-material-kind" value={kind} onChange={(event) => setKind(event.target.value)}>
              {Object.entries(KIND_LABEL).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>
          <div className="field" style={{ flex: '1 1 220px' }}>
            <label htmlFor="admin-material-file">选择文件（可多选）</label>
            <input
              id="admin-material-file" type="file" multiple
              accept=".md,.markdown,.txt,.json"
              onChange={(event) => pick(event.target.files)}
            />
          </div>
          <div className="field" style={{ flex: '1 1 180px' }}>
            <label htmlFor="admin-material-source">来源 ID（可选）</label>
            <input
              id="admin-material-source" value={sourceId} maxLength={100}
              onChange={(event) => setSourceId(event.target.value)}
              placeholder="例如 KB-POL-001"
            />
          </div>
          <button
            type="button" className="btn pri"
            disabled={uploading || batch.length === 0}
            onClick={() => { void uploadAll() }}
          >{uploading ? '投入中…' : `投入 ${batch.length || ''} 份素材`}</button>
        </div>

        {batch.length ? (
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table>
              <thead>
                <tr><th>文件</th><th>状态</th><th>说明</th></tr>
              </thead>
              <tbody>
                {batch.map((item) => (
                  <tr key={item.id}>
                    <td>{item.name}</td>
                    <td>
                      <span className={'tag ' + (item.state === 'done' ? 'ok' : item.state === 'failed' ? 'dan' : item.state === 'uploading' ? 'info' : 'neutral')}>
                        {item.state === 'done' ? '已投入' : item.state === 'failed' ? '失败' : item.state === 'uploading' ? '投入中' : '待投入'}
                      </span>
                    </td>
                    <td className="hint">{item.message ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <AsyncSection
        phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
        error={{ message: error, retry: () => { void load() } }}
      >
        {materials.length === 0 ? (
          <div className="empty-state">
            <span className="ic" aria-hidden="true">◌</span>
            <b>还没有投递过素材</b>
            <p>公司制度、会议纪要与脱敏聊天记录都会在这里排队入库。</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>文件</th>
                  <th>类型</th>
                  <th>状态</th>
                  <th>投递时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {materials.map((record) => (
                  <tr key={record.id}>
                    <td>
                      <div>{record.name}</div>
                      {record.error ? <div className="hint" style={{ color: 'var(--danger)' }}>{record.error}</div> : null}
                    </td>
                    <td><span className="tag neutral">{record.kind}</span></td>
                    <td>
                      <span className={'tag ' + STATUS_TONE[record.status]}>{STATUS_LABEL[record.status]}</span>
                    </td>
                    <td className="hint">{record.createdAt.slice(0, 16).replace('T', ' ')}</td>
                    <td>
                      <div className="row-actions">
                        {record.status !== 'ready' ? (
                          <button
                            type="button" className="btn sec sm" disabled={busyId === record.id}
                            onClick={() => { void retry(record) }}
                          >重试</button>
                        ) : null}
                        <button
                          type="button" className="btn dan sm" disabled={busyId === record.id}
                          onClick={() => { void remove(record) }}
                        >删除</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AsyncSection>
    </>
  )
}
