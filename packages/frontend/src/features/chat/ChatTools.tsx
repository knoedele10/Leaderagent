import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type FormEvent, type ReactElement, type ReactNode,
} from 'react'
import type { CitationItem, RunAnswer } from '@leader/shared'
import { ApiRequestError, workbenchApi, workbenchToolsApi } from '../../api/client'
import { Modal, useToast } from '../../app/ui'

type ToolKind =
  | { kind: 'knowledge' }
  | { kind: 'memories' }
  | { kind: 'action-draft'; answerId: string }
  | { kind: 'candidate'; answer: RunAnswer }

interface ToolsApi {
  openKnowledge: () => void
  openMemories: () => void
  openActionDraft: (answerId: string) => void
  openCandidate: (answer: RunAnswer) => void
}

const ToolsContext = createContext<ToolsApi | null>(null)

const TOOL_TITLES: Record<ToolKind['kind'], string> = {
  knowledge: '知识库检索',
  memories: '我的记忆',
  'action-draft': '行动草稿',
  candidate: '沉淀为候选经验',
}

export function ToolsProvider({ children }: { children: ReactNode }): ReactElement {
  const [tool, setTool] = useState<ToolKind | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)

  const close = useCallback(() => {
    setTool(null)
    setStatus('')
    setError('')
    setVersion((current) => current + 1)
  }, [])

  const begin = useCallback((next: ToolKind) => {
    setTool(next)
    setStatus('')
    setError('')
    setVersion((current) => current + 1)
  }, [])

  const api = useMemo<ToolsApi>(() => ({
    openKnowledge: () => begin({ kind: 'knowledge' }),
    openMemories: () => begin({ kind: 'memories' }),
    openActionDraft: (answerId: string) => begin({ kind: 'action-draft', answerId }),
    openCandidate: (answer: RunAnswer) => begin({ kind: 'candidate', answer }),
  }), [begin])

  return (
    <ToolsContext.Provider value={api}>
      {children}
      <Modal
        open={tool !== null}
        title={tool ? TOOL_TITLES[tool.kind] : ''}
        hint={tool?.kind === 'knowledge' ? '搜索公司制度、业务事实与历史案例，可直接打开原文。'
          : tool?.kind === 'memories' ? '只展示当前账号保存的记忆。'
            : tool?.kind === 'action-draft' ? '核对内容后可复制，跟进人与完成时间由你填写。'
              : '提交前请去掉姓名、电话等个人信息。'}
        wide
        onClose={close}
      >
        {tool?.kind === 'knowledge' ? (
          <KnowledgePanel version={version} onStatus={setStatus} onError={setError} />
        ) : null}
        {tool?.kind === 'memories' ? (
          <MemoriesPanel version={version} onStatus={setStatus} onError={setError} />
        ) : null}
        {tool?.kind === 'action-draft' ? (
          <ActionDraftPanel tool={tool} version={version} onStatus={setStatus} onError={setError} />
        ) : null}
        {tool?.kind === 'candidate' ? (
          <CandidatePanel tool={tool} version={version} onStatus={setStatus} onError={setError} onDone={close} />
        ) : null}
        {status ? <p className="hint" role="status">{status}</p> : null}
        {error ? <p className="field-error" role="alert">{error}</p> : null}
      </Modal>
    </ToolsContext.Provider>
  )
}

export function useTools(): ToolsApi {
  const value = useContext(ToolsContext)
  if (!value) throw new Error('useTools 必须在 ToolsProvider 内使用')
  return value
}

function fail(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError && error.status < 500 ? error.message : fallback
}

/* ---------------- 知识库检索 ---------------- */

function KnowledgePanel({ version, onStatus, onError }: {
  version: number
  onStatus: (message: string) => void
  onError: (message: string) => void
}): ReactElement {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<CitationItem[]>([])
  const [busy, setBusy] = useState(false)
  const latest = useRef(0)

  async function search(): Promise<void> {
    const value = query.trim()
    if (!value || busy) return
    setBusy(true)
    onError('')
    onStatus('正在搜索…')
    const stamp = ++latest.current
    void version
    try {
      const found = await workbenchToolsApi.searchKnowledge(value)
      if (stamp !== latest.current) return
      setItems(found.items)
      onStatus(found.items.length ? '' : '暂无匹配资料，换个关键词再试。')
    } catch (error) {
      onStatus('')
      onError(fail(error, '搜索暂时失败，请重试。'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <form className="tool-form" onSubmit={(event) => { event.preventDefault(); void search() }}>
        <div className="field">
          <label htmlFor="tool-knowledge-query">搜索制度或案例</label>
          <input
            id="tool-knowledge-query" value={query} maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="例如：预约试听前要核实什么"
          />
        </div>
        <button type="submit" className="btn pri" disabled={busy || !query.trim()}>
          {busy ? '搜索中…' : '搜索'}
        </button>
      </form>
      <div className="tool-results">
        {items.map((item) => <KnowledgeRow key={item.citationId} item={item} />)}
      </div>
    </>
  )
}

function KnowledgeRow({ item }: { item: CitationItem }): ReactElement {
  const [excerpt, setExcerpt] = useState('')
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  async function open(): Promise<void> {
    if (loading) return
    setLoading(true)
    setFailed(false)
    setExcerpt('正在加载原文…')
    try {
      const detail = await workbenchApi.previewCitation(item.citationId)
      setExcerpt(detail.content)
    } catch (error) {
      setFailed(true)
      setExcerpt(fail(error, '原文暂时无法加载，请重试。'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <article>
      <b>{item.title}</b>
      {item.locator ? <span className="source-meta">{item.locator}</span> : null}
      <button type="button" className="btn sec sm" onClick={() => { void open() }} disabled={loading}>
        {loading ? '加载中…' : '查看原文'}
      </button>
      {excerpt ? (
        <p style={failed ? { color: 'var(--danger)' } : undefined}>{excerpt}</p>
      ) : null}
    </article>
  )
}

/* ---------------- 我的记忆 ---------------- */

function MemoriesPanel({ version, onStatus, onError }: {
  version: number
  onStatus: (message: string) => void
  onError: (message: string) => void
}): ReactElement {
  const [items, setItems] = useState<Array<{ id: string; content: string; createdAt: string }>>([])
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    let cancelled = false
    workbenchToolsApi.listMemories()
      .then((result) => {
        if (cancelled) return
        setItems(result.items)
        onStatus(result.items.length ? '' : '还没有保存记忆。')
      })
      .catch((error: unknown) => {
        if (cancelled) return
        onError(fail(error, '记忆暂时无法加载，请重新打开。'))
      })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [version, onStatus, onError])

  async function remove(id: string): Promise<void> {
    try {
      await workbenchToolsApi.deleteMemory(id)
      setItems((current) => current.filter((item) => item.id !== id))
      onStatus('记忆已删除。')
    } catch (error) {
      onError(fail(error, '删除失败，请重试。'))
    }
  }

  if (busy) return <div className="skel-stack"><div className="skel" style={{ width: '70%' }} /></div>

  return (
    <div className="tool-results">
      {items.length === 0 ? <p className="hint">还没有保存记忆。在答复下方点「记住这点」即可存下。</p> : null}
      {items.map((item) => (
        <article key={item.id}>
          <p>{item.content}</p>
          <div style={{ display: 'flex', gap: 7 }}>
            <button type="button" className="btn dan sm" onClick={() => { void remove(item.id) }}>删除</button>
          </div>
        </article>
      ))}
    </div>
  )
}

/* ---------------- 行动草稿 ---------------- */

function ActionDraftPanel({ tool, version, onStatus, onError }: {
  tool: Extract<ToolKind, { kind: 'action-draft' }>
  version: number
  onStatus: (message: string) => void
  onError: (message: string) => void
}): ReactElement {
  const [draft, setDraft] = useState('')

  useEffect(() => {
    let cancelled = false
    onStatus('正在生成行动草稿…')
    workbenchToolsApi.getActionDraft(tool.answerId)
      .then((result) => {
        if (cancelled) return
        setDraft(result.draft)
        onStatus('')
      })
      .catch((error: unknown) => {
        if (cancelled) return
        onStatus('')
        onError(fail(error, '行动草稿暂时无法生成，请重新打开。'))
      })
    return () => { cancelled = true }
  }, [tool.answerId, version, onStatus, onError])

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(draft)
      onStatus('行动草稿已复制。')
    } catch {
      onError('可选中草稿后手动复制。')
    }
  }

  return (
    <>
      <div className="source-body">{draft || '（正在生成…）'}</div>
      <button type="button" className="btn sec" onClick={() => { void copy() }} disabled={!draft}>复制行动草稿</button>
    </>
  )
}

/* ---------------- 候选经验 ---------------- */

function CandidatePanel({ tool, version, onError, onDone }: {
  tool: Extract<ToolKind, { kind: 'candidate' }>
  version: number
  onStatus: (message: string) => void
  onError: (message: string) => void
  onDone: () => void
}): ReactElement {
  const [summary, setSummary] = useState('')
  const [saved, setSaved] = useState<{ summary: string; status: string } | null>(null)
  const [busy, setBusy] = useState(true)
  const toast = useToast()
  const citations = tool.answer.citations.filter((item) => item.visibility === 'public')

  useEffect(() => {
    let cancelled = false
    workbenchToolsApi.listCandidates()
      .then((result) => {
        if (cancelled) return
        const existing = result.items.find((item) => item.source.answerId === tool.answer.id)
        if (existing) setSaved({ summary: existing.summary, status: existing.status })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        onError(fail(error, '候选经验暂时无法查询，请重新打开。'))
      })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [tool.answer.id, version, onError])

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const value = summary.trim()
    if (value.length < 2 || busy) return
    setBusy(true)
    onError('')
    try {
      const item = await workbenchToolsApi.submitCandidate(tool.answer.id, { summary: value })
      setSaved({ summary: item.summary, status: item.status })
      toast.push('候选经验已提交，等待审核。', 'success')
      onDone()
    } catch (error) {
      onError(fail(error, '候选经验暂时无法提交，内容已保留，请重试。'))
    } finally {
      setBusy(false)
    }
  }

  if (busy) return <div className="skel-stack"><div className="skel" style={{ width: '80%' }} /></div>

  if (saved) {
    return (
      <div className="tool-results">
        <span className="tag ok">已保存 · 待审核</span>
        <p>{saved.summary}</p>
        {citations.length ? <p className="source-meta">依据：{citations.map((item) => item.title).join('、')}</p> : null}
      </div>
    )
  }

  return (
    <>
      {citations.length ? (
        <p className="source-meta">依据：{citations.map((item) => item.title).join('、')}</p>
      ) : null}
      <form className="tool-form" onSubmit={(event) => { void submit(event) }}>
        <div className="field">
          <label htmlFor="tool-candidate-summary">填写脱敏经验摘要</label>
          <textarea
            id="tool-candidate-summary" rows={4} maxLength={1000}
            value={summary} onChange={(event) => setSummary(event.target.value)}
            placeholder="去掉姓名、电话等个人信息后再提交"
          />
        </div>
        <button type="submit" className="btn pri" disabled={busy || summary.trim().length < 2}>提交候选</button>
      </form>
    </>
  )
}
