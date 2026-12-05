import {
  useCallback, useEffect, useMemo, useRef, useState,
  type FormEvent, type ReactElement,
} from 'react'
import type {
  AuthUser, ConversationDetail, ConversationSummary, ModelCatalogResponse,
  RunSnapshot, SendMessageRequest,
} from '@leader/shared'
import { ApiRequestError, subscribeRunEvents, workbenchApi } from '../../api/client'
import { Modal, useToast } from '../../app/ui'
import { AnswerCard } from './AnswerCard'

const EXAMPLES = [
  '家长想约线上试听，能直接排吗？我怎么回？',
  '预约试听前要核对什么？',
  '学员已经约上试听了吗？',
  '教务内部审核说明可以看吗？',
]

const storageKey = (userId: string) => 'leaderagent.last-chat.' + userId

interface ChatWorkspaceProps {
  user: AuthUser
  onExpire: (message?: string) => void
}

export function ChatWorkspace({ user, onExpire }: ChatWorkspaceProps): ReactElement {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<string | undefined>()
  const [conversation, setConversation] = useState<ConversationDetail | undefined>()
  const [loading, setLoading] = useState(false)
  const [sending, setSending] = useState(false)
  const [draft, setDraft] = useState('')
  const [banner, setBanner] = useState('')
  const [jumpVisible, setJumpVisible] = useState(false)
  const [catalog, setCatalog] = useState<ModelCatalogResponse | null>(null)
  const [modelId, setModelId] = useState('')
  const [feedbackTarget, setFeedbackTarget] = useState<RunSnapshot | null>(null)
  const [feedbackText, setFeedbackText] = useState('')
  const [feedbackError, setFeedbackError] = useState('')
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ConversationSummary | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const drafts = useRef(new Map<string, string>())
  const pendingRequests = useRef(new Map<string, SendMessageRequest>())
  const watchers = useRef(new Map<string, () => void>())
  const scrollRef = useRef<HTMLDivElement>(null)
  const nearBottom = useRef(true)
  const viewVersion = useRef(0)
  const toast = useToast()

  const stopAllWatchers = useCallback(() => {
    for (const stop of watchers.current.values()) stop()
    watchers.current.clear()
  }, [])

  useEffect(() => () => stopAllWatchers(), [stopAllWatchers])

  const refreshHistory = useCallback(async () => {
    try {
      const result = await workbenchApi.listConversations()
      setConversations(result.conversations.filter((item) => item.mode === 'ask'))
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) onExpire()
    }
  }, [onExpire])

  useEffect(() => {
    void refreshHistory()
    workbenchApi.models()
      .then((result) => {
        setCatalog(result)
        setModelId(result.defaultModelId)
      })
      .catch(() => { setCatalog(null) })
  }, [refreshHistory])

  const openChat = useCallback(async (id?: string) => {
    const version = ++viewVersion.current
    stopAllWatchers()
    setBanner('')
    setActiveId(id)
    setConversation(undefined)
    setFeedbackTarget(null)
    nearBottom.current = true
    setJumpVisible(false)
    if (!id) {
      setDraft('')
      return
    }
    setLoading(true)
    try {
      const detail = await workbenchApi.getConversation(id)
      if (version !== viewVersion.current) return
      setConversation(detail)
      setDraft(drafts.current.get(id) ?? '')
      try { window.localStorage.setItem(storageKey(user.id), id) } catch { /* 存储不可用时历史列表仍然可用 */ }
      for (const turn of detail.turns) {
        if (turn.run?.status === 'running') watchRun(turn.id, turn.run.id, detail.id)
      }
    } catch (error) {
      if (version !== viewVersion.current) return
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner('会话暂时无法加载，请重新打开。')
    } finally {
      if (version === viewVersion.current) setLoading(false)
    }
  }, [onExpire, stopAllWatchers, user.id])

  const applySnapshot = useCallback((turnId: string, snapshot: RunSnapshot) => {
    setConversation((current) => {
      if (!current) return current
      return {
        ...current,
        turns: current.turns.map((turn) => turn.id === turnId
          ? { ...turn, run: snapshot, content: snapshot.text }
          : turn),
      }
    })
  }, [])

  const watchRun = useCallback((turnId: string, runId: string, conversationId: string) => {
    watchers.current.get(turnId)?.()
    let run: RunSnapshot = { id: runId, conversationId, turnId, status: 'running', sequence: 0, text: '', trace: [] }
    let stopped = false
    let unsubscribe: (() => void) | undefined
    let timer = 0

    const stop = (): void => {
      stopped = true
      unsubscribe?.()
      window.clearTimeout(timer)
      watchers.current.delete(turnId)
    }

    const show = (snapshot: RunSnapshot): void => {
      run = snapshot
      applySnapshot(turnId, snapshot)
      if (snapshot.status !== 'running') stop()
    }

    const connect = (): void => {
      unsubscribe = subscribeRunEvents(run.id, (event) => {
        if (stopped) return
        if (event.type === 'delta') {
          if (event.payload.sequence <= run.sequence) return
          show({ ...run, sequence: event.payload.sequence, text: run.text + event.payload.text })
        } else if (event.type !== 'trace') {
          show(event.payload)
        }
      }, () => {
        if (stopped) return
        unsubscribe?.()
        timer = window.setTimeout(() => { void reconnect() }, 700)
      })
    }

    const reconnect = async (): Promise<void> => {
      try {
        const latest = await workbenchApi.getRun(run.id)
        if (stopped) return
        show(latest)
        if (!stopped) connect()
      } catch (error) {
        if (stopped) return
        if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
        if (error instanceof ApiRequestError && error.status === 404) { stop(); return }
        timer = window.setTimeout(() => { void reconnect() }, 1500)
      }
    }

    watchers.current.set(turnId, stop)
    connect()
  }, [applySnapshot, onExpire])

  // 恢复上次打开的会话
  useEffect(() => {
    let preferred: string | null = null
    try { preferred = window.localStorage.getItem(storageKey(user.id)) } catch { /* 忽略存储异常 */ }
    if (!preferred) return
    workbenchApi.listConversations()
      .then((result) => {
        if (result.conversations.some((item) => item.id === preferred)) void openChat(preferred)
      })
      .catch(() => { /* 历史不可用时保持空白工作台 */ })
  }, [openChat, user.id])

  // 跟随最新消息
  useEffect(() => {
    const node = scrollRef.current
    if (!node || !nearBottom.current) return
    node.scrollTop = node.scrollHeight
  }, [conversation])

  function onScroll(): void {
    const node = scrollRef.current
    if (!node) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    nearBottom.current = distance < 90
    setJumpVisible(!nearBottom.current && node.scrollHeight > node.clientHeight + 40)
  }

  function jumpToLatest(): void {
    const node = scrollRef.current
    if (!node) return
    nearBottom.current = true
    setJumpVisible(false)
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
  }

  function setDraftValue(value: string): void {
    setDraft(value)
    if (activeId) drafts.current.set(activeId, value)
    else drafts.current.set('', value)
  }

  async function sendQuestion(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const content = draft.trim()
    if (!content || sending) return
    setSending(true)
    setBanner('')
    try {
      let target = conversation
      if (!target) {
        const created = await workbenchApi.createConversation({ id: crypto.randomUUID(), mode: 'ask' })
        target = created
        setConversation(created)
        setActiveId(created.id)
      }
      const conversationId = target.id
      const pending = pendingRequests.current.get(conversationId)
      const request: SendMessageRequest = pending?.content === content
        ? pending
        : { requestId: crypto.randomUUID(), content, ...(modelId ? { modelId } : {}) }
      pendingRequests.current.set(conversationId, request)
      const { turnId, runId } = await workbenchApi.sendMessage(conversationId, request)
      pendingRequests.current.delete(conversationId)
      setDraft('')
      drafts.current.delete(conversationId)
      nearBottom.current = true
      setConversation((current) => {
        if (!current) return current
        if (current.turns.some((turn) => turn.id === turnId)) return current
        const now = new Date().toISOString()
        const snapshot: RunSnapshot = { id: runId, conversationId, turnId, status: 'running', sequence: 0, text: '', trace: [] }
        return {
          ...current,
          turns: [
            ...current.turns,
            { id: request.requestId, role: 'asker', createdAt: now, content },
            { id: turnId, role: 'twin', createdAt: now, content: '', run: snapshot },
          ],
        }
      })
      watchRun(turnId, runId, conversationId)
      void refreshHistory()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      if (error instanceof ApiRequestError && error.status === 409) {
        setBanner('这一轮还在生成中，请稍候再发。')
      } else {
        setBanner('问题暂时无法发送，内容已保留，请重试。')
      }
    } finally {
      setSending(false)
    }
  }

  async function retryRun(failed: RunSnapshot): Promise<void> {
    if (sending) return
    setSending(true)
    setBanner('')
    try {
      const { turnId, runId } = await workbenchApi.retryRun(failed.id)
      applySnapshot(turnId, { id: runId, conversationId: failed.conversationId, turnId, status: 'running', sequence: 0, text: '', trace: [] })
      watchRun(turnId, runId, failed.conversationId)
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setBanner('暂时无法重试，请稍后再试。')
    } finally {
      setSending(false)
    }
  }

  async function submitFeedback(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const target = feedbackTarget
    const answerId = target?.answer?.id
    const reason = feedbackText.trim()
    if (!target || !answerId || reason.length < 2 || feedbackBusy) return
    setFeedbackBusy(true)
    setFeedbackError('')
    try {
      await workbenchApi.submitFeedback(answerId, { reason })
      setFeedbackTarget(null)
      setFeedbackText('')
      toast.push('反馈已提交，领导会在复盘中心看到。', 'success')
      void refreshHistory()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      setFeedbackError(error instanceof ApiRequestError && error.status < 500
        ? error.message
        : '反馈暂时无法提交，你的内容已保留，可以重试。')
    } finally {
      setFeedbackBusy(false)
    }
  }

  async function confirmDeleteConversation(): Promise<void> {
    const target = deleteTarget
    if (!target || deleteBusy) return
    setDeleteBusy(true)
    setBanner('')
    try {
      await workbenchApi.deleteConversation(target.id)
      setConversations((current) => current.filter((item) => item.id !== target.id))
      drafts.current.delete(target.id)
      pendingRequests.current.delete(target.id)
      if (target.id === activeId) {
        stopAllWatchers()
        setActiveId(undefined)
        setConversation(undefined)
        setDraft('')
        setJumpVisible(false)
        try { window.localStorage.removeItem(storageKey(user.id)) } catch { /* 忽略存储异常 */ }
      }
      setDeleteTarget(null)
      toast.push('会话已删除。', 'success')
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) { onExpire(); return }
      toast.push(
        error instanceof ApiRequestError && error.status === 409
          ? '该会话正在生成答复，请等待完成后再删除。'
          : '会话删除失败，请稍后重试。',
        'error',
      )
    } finally {
      setDeleteBusy(false)
    }
  }

  const running = useMemo(
    () => conversation?.turns.some((turn) => turn.run?.status === 'running') ?? false,
    [conversation],
  )
  const canSend = Boolean(draft.trim()) && !sending && !loading && !running
  const showWelcome = !conversation || conversation.turns.length === 0

  return (
    <>
      <aside className="list-panel" aria-label="历史会话">
        <div className="list-head">
          <h2>历史会话</h2>
          <button type="button" className="btn pri sm" onClick={() => { void openChat() }}>+ 新建</button>
        </div>
        <div className="list-body">
          {conversations.length === 0
            ? <p className="list-note">还没有会话。先提一个问题吧。</p>
            : conversations.map((item) => (
              <div key={item.id} className="list-row" data-active={item.id === activeId ? 'true' : undefined}>
                <button
                  type="button"
                  className="list-item"
                  aria-current={item.id === activeId ? 'true' : undefined}
                  onClick={() => { void openChat(item.id) }}
                >
                  <span>{item.title || '未命名会话'}</span>
                  <span className="sub">{item.updatedAt.slice(0, 16).replace('T', ' ')}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn list-del"
                  title="删除会话"
                  aria-label={`删除会话：${item.title || '未命名会话'}`}
                  onClick={() => setDeleteTarget(item)}
                >✕</button>
              </div>
            ))}
        </div>
      </aside>

      <div className="canvas">
        <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
          {showWelcome ? (
            <div className="chat-empty">
              <p className="eyebrow">员工工作台</p>
              <h2>向分身提问</h2>
              <p>从一个教务问题开始，回答会附上可查看的依据。</p>
              <div className="example-grid">
                {EXAMPLES.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="example"
                    onClick={() => { setDraftValue(text); focusComposer() }}
                  >
                    <span className="mark" aria-hidden="true">↗</span>
                    {text}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {conversation?.turns.map((turn) => {
            if (turn.role === 'asker') {
              return <div key={turn.id} className="exchange"><p className="q-bubble">{turn.content}</p></div>
            }
            if (turn.role !== 'twin') return null
            return (
              <div key={turn.id} className="exchange">
                <AnswerCard
                  turn={turn}
                  isLeader={user.role === 'leader'}
                  isAdmin={user.role === 'admin'}
                  onRetry={(run) => { void retryRun(run) }}
                  onFeedback={(run) => { setFeedbackTarget(run); setFeedbackText(run.feedback?.reason ?? ''); setFeedbackError('') }}
                  onClarify={(fill) => { setDraftValue(fill); focusComposer() }}
                />
              </div>
            )
          })}

          {loading ? <p className="run-status">正在加载会话…</p> : null}
        </div>

        {jumpVisible ? (
          <button type="button" className="jump-latest" onClick={jumpToLatest}>回到最新</button>
        ) : null}

        {banner ? <p className="chat-status" role="status">{banner}</p> : null}

        <form className="composer" onSubmit={(event) => { void sendQuestion(event) }}>
          <div className="composer-row">
            <textarea
              value={draft}
              maxLength={4000}
              rows={1}
              aria-label="输入问题"
              placeholder="输入你的问题…"
              onChange={(event) => setDraftValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
                event.preventDefault()
                if (canSend) event.currentTarget.form?.requestSubmit()
              }}
            />
            <button type="submit" className="btn pri" disabled={!canSend}>{sending ? '发送中…' : '发送'}</button>
          </div>
          <div className="composer-foot">
            <span className="hint">Enter 发送 · Shift+Enter 换行</span>
            {catalog && catalog.models.length > 1 ? (
              <label className="model-pick">
                <span>模型</span>
                <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
                  {catalog.models.map((model) => (
                    <option key={model.id} value={model.id}>{model.label}</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        </form>
      </div>

      <Modal
        open={feedbackTarget !== null}
        title="反馈有误，请领导复核"
        hint="说明哪里不对，这条反馈会进入领导的复盘队列。"
        onClose={() => setFeedbackTarget(null)}
      >
        <form onSubmit={(event) => { void submitFeedback(event) }}>
          <div className="field">
            <label htmlFor="chat-feedback-reason">反馈原因</label>
            <textarea
              id="chat-feedback-reason" rows={4} minLength={2} maxLength={1000} required
              value={feedbackText} onChange={(event) => setFeedbackText(event.target.value)}
            />
            {feedbackError ? <p className="field-error" role="alert">{feedbackError}</p> : null}
          </div>
          <div className="modal-actions">
            <button type="button" className="btn gho" onClick={() => setFeedbackTarget(null)}>取消</button>
            <button type="submit" className="btn pri" disabled={feedbackBusy || feedbackText.trim().length < 2}>
              {feedbackBusy ? '提交中…' : '提交反馈'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        title="删除会话"
        hint="删除后将清除该会话内的全部问答记录，无法恢复。"
        onClose={() => { if (!deleteBusy) setDeleteTarget(null) }}
      >
        <p className="hint" style={{ fontSize: 'var(--fs-base)', color: 'var(--ink)' }}>
          确定要删除「{deleteTarget?.title || '未命名会话'}」吗？
        </p>
        <div className="modal-actions">
          <button type="button" className="btn gho" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>取消</button>
          <button type="button" className="btn dan" disabled={deleteBusy} onClick={() => { void confirmDeleteConversation() }}>
            {deleteBusy ? '删除中…' : '确认删除'}
          </button>
        </div>
      </Modal>
    </>
  )
}

function focusComposer(): void {
  window.requestAnimationFrame(() => {
    const node = document.querySelector<HTMLTextAreaElement>('.composer textarea')
    node?.focus()
  })
}
