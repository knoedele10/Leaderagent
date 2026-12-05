import {
  createContext, useCallback, useContext, useMemo, useRef, useState,
  type ReactElement, type ReactNode,
} from 'react'
import type { AnswerReferenceItem, CitationItem, LeaderReasoningTrace } from '@leader/shared'
import { ApiRequestError, workbenchApi } from '../api/client'

interface InspectorValue {
  open: boolean
  title: string
  openCitation: (citation: CitationItem) => void
  openLeaderTrace: (trace: LeaderReasoningTrace, title?: string) => void
  openAdminReferences: (items: AnswerReferenceItem[], meta?: { matchMode?: string; styleGuidance?: string[] }) => void
  close: () => void
}

const InspectorContext = createContext<InspectorValue | null>(null)

export function InspectorProvider({ children }: { children: ReactNode }): ReactElement {
  const [title, setTitle] = useState('原文与出处')
  const [body, setBody] = useState<ReactNode>(null)
  const [open, setOpen] = useState(false)
  const version = useRef(0)

  const close = useCallback(() => {
    version.current += 1
    setOpen(false)
    setBody(null)
  }, [])

  const openCitation = useCallback((citation: CitationItem) => {
    const current = ++version.current
    setTitle(citation.title)
    setOpen(true)
    setBody(<p className="source-meta">正在加载原文…</p>)
    workbenchApi.previewCitation(citation.citationId)
      .then((detail) => {
        if (current !== version.current) return
        const meta = [detail.source, detail.locator, detail.version ? `版本 ${detail.version}` : undefined,
          detail.statusLabel, detail.updatedAt?.slice(0, 10)].filter(Boolean).join(' · ')
        setBody(
          <>
            <p className="source-meta">{meta || '无附加出处信息'}</p>
            <div className="source-body">{highlight(detail.content, detail.highlights ?? [])}</div>
            {detail.applicability ? (
              <div className="trace-box">
                <h3>适用条件</h3>
                <div className="trace-item"><span>{detail.applicability}</span></div>
              </div>
            ) : null}
            {detail.exceptions ? (
              <div className="trace-box">
                <h3>例外</h3>
                <div className="trace-item"><span>{detail.exceptions}</span></div>
              </div>
            ) : null}
          </>,
        )
      })
      .catch((error: unknown) => {
        if (current !== version.current) return
        const message = error instanceof ApiRequestError
          ? error.status === 403
            ? '当前账号无权查看这份依据。'
            : error.status === 404
              ? '这份资料已撤回或失效。'
              : error.message
          : '原文暂时无法加载，请重新打开。'
        setBody(<p className="source-meta">{message}</p>)
      })
  }, [version])

  const openLeaderTrace = useCallback((trace: LeaderReasoningTrace, heading = '推理透视') => {
    version.current += 1
    setTitle(heading)
    setOpen(true)
    setBody(
      <>
        {trace.privateItems.length ? (
          <div className="trace-box">
            <h3>本次参考的私密评价卡</h3>
            {trace.privateItems.map((item) => (
              <div key={item.citationId} className="trace-item">
                <b>{item.title}</b>
                <span>{item.snippet ?? item.context ?? '（未提供摘要）'}</span>
              </div>
            ))}
          </div>
        ) : null}
        {trace.blockedItems.length ? (
          <div className="trace-box">
            <h3>被条件闸门拦下的依据</h3>
            {trace.blockedItems.map((item) => (
              <div key={item.refId} className="trace-item">
                <b>{item.title}</b>
                <span>{item.reason}</span>
                {item.detail ? <span className="source-meta">{item.detail}</span> : null}
              </div>
            ))}
          </div>
        ) : null}
        {!trace.privateItems.length && !trace.blockedItems.length
          ? <p className="source-meta">本次回答没有引用私密评价卡，也没有被闸门拦下的依据。</p>
          : null}
      </>,
    )
  }, [])

  const openAdminReferences = useCallback((
    items: AnswerReferenceItem[],
    meta?: { matchMode?: string; styleGuidance?: string[] },
  ) => {
    version.current += 1
    setTitle('测试参考内容')
    setOpen(true)
    setBody(
      <>
        {meta?.matchMode ? <p className="source-meta">检索模式：{meta.matchMode}</p> : null}
        {meta?.styleGuidance?.length ? (
          <div className="trace-box">
            <h3>本轮生效表达风格</h3>
            {meta.styleGuidance.map((line, i) => (
              <div key={i} className="trace-item"><span>{line}</span></div>
            ))}
          </div>
        ) : null}
        <div className="trace-box">
          <h3>Agent 实际参考切片（{items.length}）</h3>
          {items.length === 0 ? (
            <p className="source-meta">本轮未命中知识切块或分身参考卡片。</p>
          ) : items.map((item, idx) => (
            <div key={item.id ?? item.citationId ?? idx} className="trace-item">
              <b>{item.title}</b>
              <span>{item.summary}</span>
              {item.points.length ? (
                <ul className="admin-ref-points">
                  {item.points.map((pt, i) => <li key={i}>{pt}</li>)}
                </ul>
              ) : null}
              {item.tags.length ? <span className="source-meta">标签：{item.tags.join(' · ')}</span> : null}
            </div>
          ))}
        </div>
      </>,
    )
  }, [])

  const value = useMemo<InspectorValue>(
    () => ({ open, title, openCitation, openLeaderTrace, openAdminReferences, close }),
    [open, title, openCitation, openLeaderTrace, openAdminReferences, close],
  )

  return (
    <InspectorContext.Provider value={value}>
      {children}
      <aside className="inspector" hidden={!open} aria-label="依据与原文">
        <div className="inspector-head">
          <div>
            <p className="eyebrow">依据</p>
            <h2>{title}</h2>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭依据面板" onClick={close}>✕</button>
        </div>
        <div className="inspector-body">{body}</div>
      </aside>
    </InspectorContext.Provider>
  )
}

export function useInspector(): InspectorValue {
  const value = useContext(InspectorContext)
  if (!value) throw new Error('useInspector 必须在 InspectorProvider 内使用')
  return value
}

function highlight(content: string, highlights: readonly string[]): ReactNode[] {
  const ranges = highlights
    .filter((item) => item.length > 0)
    .map((item) => {
      const start = content.indexOf(item)
      return start < 0 ? null : { start, end: start + item.length }
    })
    .filter((item): item is { start: number; end: number } => item !== null)
    .sort((a, b) => a.start - b.start)

  const nodes: ReactNode[] = []
  let offset = 0
  for (const range of ranges) {
    if (range.start < offset) continue
    nodes.push(content.slice(offset, range.start))
    nodes.push(<mark key={range.start}>{content.slice(range.start, range.end)}</mark>)
    offset = range.end
  }
  nodes.push(content.slice(offset))
  return nodes
}
