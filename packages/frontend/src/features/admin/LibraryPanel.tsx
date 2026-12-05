import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { ApiRequestError, knowledgeApi, type KnowledgeCatalog } from '../../api/client'
import { AsyncSection } from '../../app/ui'

export function LibraryPanel({ onExpire }: { onExpire: (message?: string) => void }): ReactElement {
  const [catalog, setCatalog] = useState<KnowledgeCatalog | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    setNotice('')
    try {
      setCatalog(await knowledgeApi.catalog())
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      if (err instanceof ApiRequestError && err.status === 503) {
        setNotice(err.message)
        setPhase('ready')
        return
      }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '知识库目录暂时无法读取，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire])

  useEffect(() => { void load() }, [load])

  return (
    <AsyncSection
      phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
      error={{ message: error, retry: () => { void load() } }}
    >
      <div className="stack">
        {notice ? (
          <div className="empty-state">
            <span className="ic" aria-hidden="true">◌</span>
            <b>当前没有正式知识目录</b>
            <p>{notice}接入正式知识库后，这里会列出已发布资料的版本、板块与适用场景。</p>
            <button type="button" className="btn sec" onClick={() => { void load() }}>重新读取</button>
          </div>
        ) : null}

        {!notice && catalog ? (
          <>
            <div className="panel">
              <div className="panel-head">
                <h3>正式资料目录</h3>
                <span className="spacer" />
                <span className="hint">{catalog.documents.length} 份资料</span>
              </div>
              {catalog.documents.length === 0 ? (
                <p className="hint">尚无已审核发布的资料。</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr><th>资料</th><th>版本</th><th>板块</th><th>类别</th></tr>
                    </thead>
                    <tbody>
                      {catalog.documents.map((document) => (
                        <tr key={document.documentId + '@' + document.version}>
                          <td>{document.title}</td>
                          <td className="hint">{document.version}</td>
                          <td className="hint">{document.category ?? '—'}</td>
                          <td><span className="tag neutral">{document.kind ?? '—'}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="panel">
              <div className="panel-head">
                <h3>业务场景与可见条款</h3>
                <span className="spacer" />
                <span className="hint">{catalog.scenarios.length} 个场景</span>
              </div>
              {catalog.scenarios.length === 0 ? (
                <p className="hint">尚无已配置的业务场景。</p>
              ) : (
                <div className="stack">
                  {catalog.scenarios.map((scenario) => (
                    <div key={scenario.citationId} className="trace-item" style={{ padding: '10px 0', borderBottom: '1px solid var(--line)' }}>
                      <b>{scenario.title}</b>
                      <span className="source-meta">{scenario.scenario}{scenario.task ? ' · ' + scenario.task : ''}</span>
                      <span className="source-meta">{scenario.locator}</span>
                      {scenario.requiredConditions.length ? (
                        <div className="evidence-chips">
                          {scenario.requiredConditions.map((condition) => (
                            <span key={condition} className="tag warn">需要 {condition}</span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </AsyncSection>
  )
}
