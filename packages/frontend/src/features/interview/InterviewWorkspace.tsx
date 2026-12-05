import {
  useCallback, useEffect, useMemo, useRef, useState,
  type FormEvent, type KeyboardEvent, type ReactElement,
} from 'react'
import type {
  ConfirmInterviewSummaryResponse, ConversationDetail, ConversationSummary, InterviewDirection, InterviewTakeawayItem,
} from '@leader/shared'
import { ApiRequestError, interviewApi, subscribeRunEvents, workbenchApi } from '../../api/client'
import { useToast } from '../../app/ui'
import { TakeawayCard, INTERVIEW_DIRECTIONS, INTERVIEW_STATUS_LABEL, buildArchivedSummary } from './TakeawayCard'

interface InterviewWorkspaceProps {
  onExpire: (message?: string) => void
}

export function InterviewWorkspace({ onExpire }: InterviewWorkspaceProps): ReactElement {
  const [rounds, setRounds] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<string | undefined>()
  const [conversation, setConversation] = useState<ConversationDetail | undefined>()
  const [direction, setDirection] = useState<InterviewDirection>('business')
  const [topic, setTopic] = useState('')
  const [starting, setStarting] = useState(false)
  const [banner, setBanner] = useState('')
  const [notice, setNotice] = useState('')
  const [takeaways, setTakeaways] = useState<InterviewTakeawayItem[] | null>(null)
  const [summarizing, setSummarizing] = useState(false)
  const [reply, setReply] = useState('')
  const [sending, setSending] = useState(false)
  const [archived, setArchived] = useState<ConfirmInterviewSummaryResponse | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const watchStopRef = useRef<(() => void) | null>(null)
  const toast = useToast()

  const stopWatching = useCallback(() => {
    watchStopRef.current?.()
    watchStopRef.current = null
  }, [])

  useEffect(() => () => stopWatching(), [stopWatching])

  const refreshRounds = useCallback(async () => {
    try {
      const result = await workbenchApi.listConversations()
      setRounds(result.conversations.filter((item) => item.mode === 'interview'))
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) onExpire()
    }
  }, [onExpire])

  useEffect(() => { void refreshRounds() }, [refreshRounds])

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [conversation, takeaways])

  const watchRun = useCallback((conversationId: string, turnId: string, runId: string) => {
    stopWatching()
    let latestSeq = -1
    watchStopRef.current = subscribeRunEvents(runId, (event) => {
      if (event.type === 'trace') return
      setConversation((current) => {
        if (!current || current.id !== conversationId) return current
        return {
          ...current,
          turns: current.turns.map((turn) => {
            if (turn.id !== turnId) return turn
            if (event.type === 'delta') {
              if (event.payload.sequence <= latestSeq) return turn
              latestSeq = event.payload.sequence
              const baseRun = turn.run ?? { id: runId, conversationId, turnId, status: 'running' as const, sequence: 0, text: '', trace: [] }
              return { ...turn, content: baseRun.text + event.payload.text, run: { ...baseRun, sequence: event.payload.sequence, text: baseRun.text + event.payload.text } }
            }
            latestSeq = Math.max(latestSeq, event.payload.sequence)
            return { ...turn, content: event.payload.text, run: event.payload }
          }),
        }
      })
      if (event.type === 'final' || event.type === 'failed') void refreshRounds()
    }, () => {
      void workbenchApi.getRun(runId).then((snap) => {
        setConversation((current) => (!current || current.id !== conversationId ? current : {
          ...current,
          turns: current.turns.map((turn) => (turn.id === turnId ? { ...turn, content: snap.text, run: snap } : turn)),
        }))
      }).catch(() => {})
    })
  }, [refreshRounds, stopWatching])

  async function openRound(id: string): Promise<void> {
    stopWatching()
    setBanner(''); setNotice(''); setTakeaways(null); setArchived(null); setActiveId(id)
    try {
      const detail = await workbenchApi.getConversation(id)
      setConversation(detail)
      if (detail.interview?.status === 'archived') {
        setArchived(buildArchivedSummary(detail.interview, detail.updatedAt))
      } else if (detail.interview?.status === 'awaiting_confirm' && detail.interview.takeaways?.length) {
        setTakeaways(detail.interview.takeaways)
      }
      const runningTurn = detail.turns.find((t) => t.run?.status === 'running')
      if (runningTurn?.run) watchRun(detail.id, runningTurn.id, runningTurn.run.id)
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner('这一轮深聊暂时无法打开。')
    }
  }

  async function startInterview(): Promise<void> {
    if (starting) return
    stopWatching(); setStarting(true); setBanner(''); setNotice(''); setArchived(null)
    try {
      const created = await workbenchApi.createConversation({
        id: crypto.randomUUID(), mode: 'interview', direction, ...(topic.trim() ? { topic: topic.trim() } : {}),
      })
      setConversation(created); setActiveId(created.id); setTopic(''); setTakeaways(null)
      void refreshRounds()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner(error instanceof ApiRequestError ? error.message : '暂时无法发起深聊，请稍后重试。')
    } finally { setStarting(false) }
  }

  async function submitReply(): Promise<void> {
    const content = reply.trim()
    if (!content || !conversation || sending) return
    setSending(true); setBanner('')
    try {
      const { turnId, runId } = await workbenchApi.sendMessage(conversation.id, { requestId: crypto.randomUUID(), content })
      setReply('')
      setConversation((current) => {
        if (!current) return current
        const now = new Date().toISOString()
        return {
          ...current,
          turns: [...current.turns, { id: crypto.randomUUID(), role: 'leader', createdAt: now, content },
            { id: turnId, role: 'interviewer', createdAt: now, content: '',
              run: { id: runId, conversationId: current.id, turnId, status: 'running', sequence: 0, text: '', trace: [] } }],
        }
      })
      watchRun(conversation.id, turnId, runId)
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner(error instanceof ApiRequestError && error.status < 500 ? error.message : '这一条暂时发不出去，内容已保留，请重试。')
    } finally { setSending(false) }
  }

  function handleComposerSubmit(event: FormEvent<HTMLFormElement>): void { event.preventDefault(); void submitReply() }
  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submitReply() }
  }

  async function finishInterview(): Promise<void> {
    if (!conversation || summarizing) return
    setSummarizing(true); setBanner('')
    try {
      const result = await interviewApi.summarize(conversation.id)
      setTakeaways(result.items)
      if (!result.items.length) setNotice('这一轮没有提炼出要点，可以再补充几句经历后重试。')
      void refreshRounds()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner(error instanceof ApiRequestError ? error.message : '提炼暂时无法完成，请稍后重试。')
    } finally { setSummarizing(false) }
  }

  async function confirmArchive(): Promise<void> {
    if (!conversation || !takeaways || summarizing) return
    setSummarizing(true); setBanner('')
    try {
      const result = await interviewApi.confirm(conversation.id, { items: takeaways })
      setArchived(result); setTakeaways(null)
      toast.push('本轮深聊已沉淀到分身卡片。', 'success')
      void refreshRounds()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner(error instanceof ApiRequestError ? error.message : '归档暂时无法完成，已保留当前修改，请重试。')
    } finally { setSummarizing(false) }
  }

  const roundCount = useMemo(() => conversation?.turns.filter((turn) => turn.role === 'leader').length ?? 0, [conversation])
  const hasRunning = useMemo(() => Boolean(conversation?.turns.some((t) => t.run?.status === 'running')), [conversation])
  const isPeople = conversation?.interview?.direction === 'people'

  return (
    <>
      <aside className="list-panel" aria-label="深聊轮次">
        <div className="list-head">
          <h2>深聊轮次</h2>
          <button type="button" className="btn pri sm" onClick={() => {
            stopWatching(); setActiveId(undefined); setConversation(undefined)
            setTakeaways(null); setArchived(null); setBanner(''); setNotice('')
          }}>+ 发起</button>
        </div>
        <div className="list-body">
          {rounds.length === 0
            ? <p className="list-note">还没有深聊轮次。选一个方向，开始第一轮。</p>
            : rounds.map((item) => (
              <button key={item.id} type="button" className="list-item" aria-current={item.id === activeId ? 'true' : undefined}
                onClick={() => { void openRound(item.id) }}>
                <span>{item.roundCode ? `${item.roundCode} · ` : ''}{item.title || '未命名深聊'}</span>
                <span className="sub">
                  {item.interviewStatus ? `${INTERVIEW_STATUS_LABEL[item.interviewStatus] ?? item.interviewStatus} · ` : ''}
                  {item.updatedAt.slice(0, 16).replace('T', ' ')}
                </span>
              </button>
            ))}
        </div>
      </aside>
      <div className="canvas">
        <div className="chat-scroll" ref={scrollRef}>
          {!conversation ? (
            <div className="chat-empty">
              <p className="eyebrow">领导深聊</p>
              <h2>发起一轮深聊采集</h2>
              <p>AI 访谈官会主动追问细节，你口述经历，确认后自动沉淀为分身卡片（不对员工展示深聊原话）。</p>
              <div className="direction-grid">
                {INTERVIEW_DIRECTIONS.map((item) => (
                  <button key={item.id} type="button" className="direction" aria-pressed={direction === item.id} onClick={() => setDirection(item.id)}>
                    <b>{item.label}</b><span>{item.hint}</span>
                  </button>
                ))}
              </div>
              <div className="field" style={{ marginTop: 18, maxWidth: 520 }}>
                <label htmlFor="interview-topic">自由命题（可选）</label>
                <input id="interview-topic" maxLength={120} value={topic} onChange={(e) => setTopic(e.target.value)}
                  placeholder="例如：聊聊家长嫌贵或对比别家时我怎么开口带节奏" />
              </div>
              <button type="button" className="btn pri" style={{ marginTop: 16 }} onClick={() => { void startInterview() }} disabled={starting}>
                {starting ? '正在发起…' : '开始深聊'}
              </button>
              {banner ? <p className="risk-note" style={{ marginTop: 16, maxWidth: 560 }}>{banner}</p> : null}
            </div>
          ) : (
            <>
              {archived ? (
                <div className="empty-state" style={{ marginBottom: 16 }}>
                  <span className="ic" aria-hidden="true">✓</span>
                  <b>本轮已归档（共沉淀 {archived.cardIds?.length ?? (archived.principleCount + archived.caseCount + (archived.styleCount ?? 0) + (archived.entityCount ?? 0))} 张分身卡片）</b>
                  <p>
                    判断原则 {archived.principleCount} 条、经验案例 {archived.caseCount} 个、表达风格 {archived.styleCount ?? 0} 条、
                    人物档案 {archived.entityCount ?? 0} 条、覆盖旧卡 {archived.supersededCount ?? 0} 张，丢弃 {archived.discardedCount} 条。
                  </p>
                </div>
              ) : null}
              {conversation.turns.map((turn) => turn.role === 'leader'
                ? <div key={turn.id} className="exchange"><p className="leader-note">{turn.content}</p></div>
                : (
                  <div key={turn.id} className="exchange">
                    <p className="eyebrow" style={{ marginBottom: 6 }}>访谈助手</p>
                    <p className="interviewer-note">{turn.run?.text || turn.content || '正在组织下一个追问…'}</p>
                    {turn.run?.status === 'failed' ? <p className="risk-note">{turn.run.error?.message || '追问生成失败'}</p> : null}
                  </div>
                ))}
              {takeaways ? (
                <div className="exchange" style={{ marginTop: 18 }}>
                  <p className="eyebrow" style={{ marginBottom: 10 }}>本轮收获确认单（仅入分身卡片）</p>
                  <div className="stack">
                    {takeaways.map((item, index) => (
                      <TakeawayCard key={item.id} item={item} index={index} isPeopleDirection={isPeople}
                        onChange={(next) => setTakeaways((cur) => cur ? cur.map((r) => (r.id === item.id ? next : r)) : cur)} />
                    ))}
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                      <button type="button" className="btn gho" onClick={() => setTakeaways(null)}>继续补充口述</button>
                      <button type="button" className="btn pri" onClick={() => { void confirmArchive() }} disabled={summarizing}>
                        {summarizing ? '归档中…' : '确认归档到分身卡片'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
              {banner ? <p className="risk-note">{banner}</p> : null}
              {notice ? <p className="run-status">{notice}</p> : null}
            </>
          )}
        </div>
        {conversation && !takeaways && !archived ? (
          <>
            <div className="interview-bar">
              <div>
                <b>{conversation.interview?.roundCode ? `${conversation.interview.roundCode} · ` : ''}{conversation.title || '正在深聊'}</b>
                <span className="hint">已口述 {roundCount} 轮</span>
              </div>
              <button type="button" className="btn sec" onClick={() => { void finishInterview() }} disabled={summarizing || hasRunning || roundCount === 0}>
                {summarizing ? '正在提炼…' : '结束并提炼本轮要点'}
              </button>
            </div>
            <form className="composer" onSubmit={handleComposerSubmit}>
              <div className="composer-row">
                <textarea value={reply} rows={3} maxLength={4000} aria-label="回答访谈提问" placeholder="用你自己的话讲这件事…"
                  onChange={(e) => setReply(e.target.value)} onKeyDown={handleComposerKeyDown} />
                <button type="submit" className="btn pri" disabled={sending || hasRunning || !reply.trim()}>
                  {sending ? '发送中…' : '发送'}
                </button>
              </div>
              <div className="composer-foot"><span className="hint">Enter 发送 · Shift+Enter 换行</span></div>
            </form>
          </>
        ) : null}
      </div>
    </>
  )
}
