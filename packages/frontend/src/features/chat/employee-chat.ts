import type { AuthUser, ConversationDetail, ConversationSummary, ConversationTurn, RunSnapshot, SendMessageRequest } from '@leader/shared'
import { ApiRequestError, subscribeRunEvents, workbenchApi } from '../../api/client.js'
import { actionButton, element, requiredElement } from '../../components/workbench-dom.js'
import { bindAnswerDetails, feedbackLabel } from './answer-details.js'
import {
  clarificationConflictsKnownFormat,
  groupCitationsByDocument,
  knownFormatFromTurns,
} from './chat-helpers.js'
import { bindEmployeeTools } from './employee-tools.js'
import { bindModelPicker } from './model-picker.js'

type AnswerPanel = {
  status: HTMLElement
  text: HTMLElement
  draft: HTMLElement
  draftText: HTMLElement
  clarifications: HTMLElement
  sources: HTMLElement
  actions: HTMLElement
}

export function mountEmployeeChat(root: HTMLElement, sessionExpired: () => void) {
  const sidebar = requiredElement(root, '[data-leader="history"]')
  const welcome = requiredElement(root, '[data-leader="welcome"]')
  const chatStatus = requiredElement(root, '[data-leader="chat-status"]')
  const thread = requiredElement(root, '[data-leader="thread"]')
  const exchanges = requiredElement(root, '[data-leader="exchanges"]')
  const jumpLatest = requiredElement<HTMLButtonElement>(root, '[data-act="jump-latest"]')
  const newChat = requiredElement<HTMLButtonElement>(root, '[data-act="new-chat"]')
  const topNewChat = requiredElement<HTMLButtonElement>(root, '[data-act="top-new-chat"]')
  const sidebarPanel = requiredElement(root, '#leader-sidebar')
  const sidebarToggle = requiredElement(root, '[data-act="toggle-sidebar"]')
  const sourceToggle = requiredElement(root, '[data-act="toggle-source"]')
  const narrowScreen = window.matchMedia('(max-width: 720px)')
  const composer = requiredElement<HTMLFormElement>(root, '[data-leader="composer"]')
  const question = requiredElement<HTMLTextAreaElement>(root, '[data-act="question"]')
  const send = requiredElement<HTMLButtonElement>(root, '[data-act="send"]')
  const sendError = requiredElement(root, '[data-leader="send-error"]')
  const notice = requiredElement(root, '[data-leader="notice"]')
  const models = bindModelPicker(root, sessionExpired)
  const details = bindAnswerDetails(root, announce, sessionExpired)
  const tools = bindEmployeeTools(root, sessionExpired, openChat, () => {
    details.closeSource()
    if (narrowScreen.matches) setSidebarOpen(false)
  })
  const panels = new Map<string, AnswerPanel>()
  const drafts = new Map<string, string>()
  const pendingRequests = new Map<string, SendMessageRequest>()
  let user: AuthUser | undefined
  let activeId: string | undefined
  let newId: string | undefined
  let active: ConversationDetail | undefined
  let conversations: ConversationSummary[] = []
  let historyMessage = ''
  let historyVersion = 0
  let viewVersion = 0
  let busy = false
  let loading = false
  let noticeTimer = 0
  let stopWatching: (() => void) | undefined
  let followBottom = true

  function nearBottom(): boolean {
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48
  }

  function updateJumpLatest(): void {
    jumpLatest.hidden = followBottom || exchanges.childElementCount === 0
  }

  function scrollToLatest(force = false): void {
    if (!force && !followBottom) {
      updateJumpLatest()
      return
    }
    followBottom = true
    thread.scrollTop = thread.scrollHeight
    updateJumpLatest()
  }

  function setSidebarOpen(open: boolean): void {
    sidebarPanel.hidden = !open
    topNewChat.hidden = open
    sidebarToggle.setAttribute('aria-expanded', String(open))
  }

  function announce(message: string, tone: 'info' | 'success' = 'info'): void {
    window.clearTimeout(noticeTimer)
    notice.textContent = message
    notice.dataset.tone = tone
    notice.hidden = false
    noticeTimer = window.setTimeout(() => { notice.hidden = true }, 2800)
  }

  function clearNotice(): void {
    window.clearTimeout(noticeTimer)
    notice.textContent = ''
    notice.hidden = true
  }

  function reportError(error: unknown, defaultMessage: string, output: HTMLElement): void {
    if (error instanceof ApiRequestError && error.status === 401) sessionExpired()
    else output.textContent = error instanceof ApiRequestError && error.status < 500 ? error.message : defaultMessage
  }

  function lastChatKey(owner: AuthUser): string {
    return `leaderagent.last-chat.${owner.id}`
  }

  function rememberChat(id: string): void {
    if (!user) return
    try {
      localStorage.setItem(lastChatKey(user), id)
    } catch {
      // The history list remains available when browser storage is disabled.
    }
  }

  function updateControls(): void {
    const running = active?.turns.some((turn) => turn.run?.status === 'running')
    send.disabled = !user || busy || loading || Boolean(activeId && !active) || Boolean(running) || !question.value.trim()
    newChat.disabled = topNewChat.disabled = busy
    models.setBusy(busy || Boolean(running))
    sidebar.querySelectorAll('button').forEach((button) => { button.disabled = busy })
  }

  function renderHistory(): void {
    const buttons = conversations.map((conversation) => {
      const button = actionButton(conversation.title, `history-${conversation.id}`, () => {
        if (narrowScreen.matches) {
          setSidebarOpen(false)
          sidebarToggle.focus()
        }
        void openChat(conversation.id)
      }, 'leader-history-button')
      button.title = conversation.title
      button.disabled = busy
      if (conversation.id === activeId) button.setAttribute('aria-current', 'true')
      return button
    })
    sidebar.replaceChildren(...buttons)
    if (user && buttons.length === 0) sidebar.append(element('p', 'leader-run-status', historyMessage || '暂无会话'))
  }

  async function refreshHistory(): Promise<void> {
    const version = ++historyVersion
    try {
      const result = await workbenchApi.listConversations()
      if (version !== historyVersion) return
      conversations = result.conversations.filter(({ mode }) => mode === 'ask')
      historyMessage = ''
    } catch (error) {
      if (version !== historyVersion) return
      if (error instanceof ApiRequestError && error.status === 401) {
        sessionExpired()
        return
      }
      historyMessage = '历史暂时无法加载。'
      if (conversations.length) announce(historyMessage)
    }
    renderHistory()
  }

  function setDraft(value: string, focus = false): void {
    question.value = value
    drafts.set(activeId ?? '', value)
    updateControls()
    if (focus) question.focus()
  }

  async function copyAnswerText(text: string, label: string): Promise<void> {
    const version = viewVersion
    try {
      await navigator.clipboard.writeText(text)
      if (version === viewVersion) announce(label + '已复制')
    } catch {
      if (version === viewVersion) announce('请选中' + label + '后手动复制。')
    }
  }

  function renderAnswer(turn: ConversationTurn): void {
    const panel = panels.get(turn.id)
    if (!panel) return
    const run = turn.run
    const replyDraft = run?.status === 'completed' ? run.answer?.replyDraft : undefined
    panel.text.textContent = run?.text ?? turn.content
    panel.text.hidden = !panel.text.textContent
    panel.draftText.textContent = replyDraft ?? ''
    panel.draft.hidden = !replyDraft
    panel.status.textContent = run?.status === 'running'
      ? '正在生成…'
      : run?.status === 'failed' ? run.error?.message || '本轮生成失败，请重试。' : ''
    panel.status.hidden = !panel.status.textContent
    panel.clarifications.replaceChildren()
    panel.sources.replaceChildren()
    panel.actions.replaceChildren()
    if (run?.status === 'failed') {
      panel.actions.append(actionButton('重试', `retry-${turn.id}`, () => { void retryRun(run) }))
    }
    if (run?.status === 'completed' && run.answer) {
      const { answer } = run
      const knownFormat = knownFormatFromTurns(active?.turns)
      for (const option of answer.clarifications ?? []) {
        if (clarificationConflictsKnownFormat(knownFormat, option)) continue
        panel.clarifications.append(actionButton(option.label, `clarify-${turn.id}-${option.id}`, () => setDraft(option.fill, true)))
      }
      if (replyDraft) {
        panel.actions.append(actionButton('复制回复草稿', 'copy-draft-' + turn.id, () => { void copyAnswerText(replyDraft, '回复草稿') }))
      }
      if (answer.conclusion) {
        panel.actions.append(actionButton('复制结论', `copy-${turn.id}`, () => { void copyAnswerText(answer.conclusion, '结论') }))
      }
      const groups = groupCitationsByDocument(answer.citations)
      groups.forEach((group, index) => {
        const primary = group[0]!
        const label = groups.length === 1 && group.length === 1
          ? '查看原文'
          : `查看原文 · ${primary.title}`
        panel.sources.append(actionButton(label, `source-${turn.id}-${index}`, (button) => {
          void details.openCitationGroup(group, button, answer.citations)
        }))
      })
      panel.actions.append(actionButton(feedbackLabel(run), `feedback-${turn.id}`, (button) => details.openFeedback(run, button)))
      panel.actions.append(actionButton('记住这点', `remember-${turn.id}`, (button) => tools.remember(answer.id, button)))
      if (answer.citations.some((citation) => citation.visibility === 'public')) {
        panel.actions.append(
          actionButton('生成行动草稿', `action-draft-${turn.id}`, (button) => { void tools.openActionDraft(answer.id, button) }),
          actionButton('沉淀为候选经验', `candidate-${turn.id}`, (button) => { void tools.openCandidate(answer, button) }),
        )
      }
    }
    panel.clarifications.hidden = !panel.clarifications.childElementCount
    panel.sources.hidden = !panel.sources.childElementCount
    panel.actions.hidden = !panel.actions.childElementCount
  }

  function renderConversation(): void {
    const keepFollow = followBottom
    exchanges.replaceChildren()
    panels.clear()
    let exchange: HTMLElement | undefined
    for (const turn of active?.turns ?? []) {
      if (turn.role === 'asker') {
        exchange = element('article', 'leader-exchange')
        exchange.append(element('p', 'leader-question', turn.content))
        exchanges.append(exchange)
        continue
      }
      if (turn.role !== 'twin') continue
      if (!exchange) {
        exchange = element('article', 'leader-exchange')
        exchanges.append(exchange)
      }
      exchange.dataset.leaderTurn = turn.id
      const answer = element('div', 'leader-answer')
      const status = element('p', 'leader-run-status')
      const text = element('p', 'leader-answer-text')
      const draft = element('section', 'leader-reply-draft')
      const draftText = element('p', 'leader-answer-text')
      const clarifications = element('div', 'leader-answer-clarifications')
      const sources = element('div', 'leader-answer-sources')
      const actions = element('div', 'leader-answer-actions')
      draft.append(element('h3', '', '给家长的回复草稿'), draftText)
      status.setAttribute('role', 'status')
      answer.append(element('h2', 'leader-reply-label', '助手回复'), status, text, draft, clarifications, sources, actions)
      exchange.append(answer)
      panels.set(turn.id, { status, text, draft, draftText, clarifications, sources, actions })
      renderAnswer(turn)
      exchange = undefined
    }
    welcome.hidden = Boolean(activeId && !active) || exchanges.childElementCount > 0
    updateControls()
    if (keepFollow) scrollToLatest(true)
    else updateJumpLatest()
  }

  function watchRun(turn: ConversationTurn, initial: RunSnapshot): void {
    stopWatching?.()
    let run = initial
    let stopped = false
    let unsubscribe: (() => void) | undefined
    let reconnectTimer = 0

    function stop(): void {
      stopped = true
      unsubscribe?.()
      window.clearTimeout(reconnectTimer)
    }

    function showSnapshot(snapshot: RunSnapshot): void {
      if (!nearBottom()) followBottom = false
      run = snapshot
      turn.run = snapshot
      turn.content = snapshot.text
      renderAnswer(turn)
      if (followBottom) scrollToLatest(true)
      else updateJumpLatest()
      updateControls()
      if (snapshot.status !== 'running') stop()
    }

    async function reconnect(): Promise<void> {
      try {
        const latest = await workbenchApi.getRun(run.id)
        if (stopped) return
        showSnapshot(latest)
        if (!stopped) connect()
      } catch (error) {
        if (stopped) return
        const panel = panels.get(turn.id)
        if (error instanceof ApiRequestError && error.status === 401) sessionExpired()
        else if (error instanceof ApiRequestError && error.status === 404) {
          if (panel) panel.status.textContent = '答复记录暂不可用，请重新打开对话。'
          stop()
        } else reconnectTimer = window.setTimeout(() => { void reconnect() }, 1500)
      }
    }

    function connect(): void {
      unsubscribe = subscribeRunEvents(run.id, (event) => {
        if (stopped) return
        if (event.type === 'delta') {
          if (event.payload.sequence <= run.sequence) return
          showSnapshot({ ...run, sequence: event.payload.sequence, text: run.text + event.payload.text })
        } else if (event.type !== 'trace') showSnapshot(event.payload)
      }, () => {
        if (stopped) return
        unsubscribe?.()
        const panel = panels.get(turn.id)
        if (panel) panel.status.textContent = '连接中断，正在重新连接…'
        reconnectTimer = window.setTimeout(() => { void reconnect() }, 700)
      })
    }

    stopWatching = stop
    connect()
  }

  async function openChat(id?: string): Promise<void> {
    tools.closeWorkspace()
    if (!user || busy) return
    const version = ++viewVersion
    stopWatching?.()
    details.closeSource()
    details.closeFeedback()
    tools.close()
    clearNotice()
    followBottom = true
    if (!id) {
      newId = undefined
      drafts.delete('')
    }
    activeId = id
    active = undefined
    loading = Boolean(id)
    chatStatus.hidden = !loading
    chatStatus.textContent = id ? '正在加载会话…' : ''
    sendError.textContent = ''
    setDraft(drafts.get(id ?? '') ?? '')
    renderHistory()
    renderConversation()
    if (!id) {
      question.focus()
      return
    }
    try {
      const conversation = await workbenchApi.getConversation(id)
      if (version !== viewVersion) return
      active = conversation
      rememberChat(id)
      chatStatus.hidden = true
      followBottom = true
      renderConversation()
      const runningTurn = conversation.turns.find((turn) => turn.run?.status === 'running')
      if (runningTurn?.run) watchRun(runningTurn, runningTurn.run)
    } catch (error) {
      if (version === viewVersion) reportError(error, '会话暂时无法加载，请重新打开。', chatStatus)
    } finally {
      if (version === viewVersion) {
        loading = false
        updateControls()
      }
    }
  }

  function runningSnapshot(conversationId: string, turnId: string, runId: string): RunSnapshot {
    return { id: runId, conversationId, turnId, status: 'running', sequence: 0, text: '', trace: [] }
  }

  async function sendQuestion(): Promise<void> {
    if (send.disabled) return
    const version = viewVersion
    const content = question.value.trim()
    const modelId = models.modelId
    busy = true
    sendError.textContent = ''
    updateControls()
    try {
      let conversation = active
      if (!conversation) {
        newId ??= crypto.randomUUID()
        conversation = await workbenchApi.createConversation({ id: newId, mode: 'ask' })
        if (version !== viewVersion) return
        active = conversation
        activeId = conversation.id
        drafts.delete('')
        drafts.set(activeId, question.value)
        rememberChat(activeId)
      }
      const id = conversation.id
      const pending = pendingRequests.get(id)
      const request = pending?.content === content
        ? pending
        : { requestId: crypto.randomUUID(), content, ...(modelId ? { modelId } : {}) }
      pendingRequests.set(id, request)
      const { turnId, runId } = await workbenchApi.sendMessage(id, request)
      if (version !== viewVersion) return
      pendingRequests.delete(id)
      if (question.value.trim() === content) setDraft('')
      if (conversation.turns.some((turn) => turn.id === turnId)) return
      const snapshot = runningSnapshot(id, turnId, runId)
      const createdAt = new Date().toISOString()
      const turn: ConversationTurn = { id: turnId, role: 'twin', createdAt, content: '', run: snapshot }
      conversation.turns.push({ id: request.requestId, role: 'asker', createdAt, content }, turn)
      followBottom = true
      renderConversation()
      watchRun(turn, snapshot)
      void refreshHistory()
    } catch (error) {
      if (version === viewVersion) {
        const pending = activeId ? pendingRequests.get(activeId) : undefined
        if (activeId && pending?.modelId && error instanceof ApiRequestError && error.status === 400) {
          pendingRequests.delete(activeId)
          void models.refresh(true)
        }
        reportError(error, '问题暂时无法发送，内容已保留，请重试。', sendError)
        if (version === viewVersion && activeId) void refreshHistory()
      }
    } finally {
      if (version === viewVersion) {
        busy = false
        updateControls()
        question.focus()
      }
    }
  }

  async function retryRun(failed: RunSnapshot): Promise<void> {
    const turn = active?.turns.find((item) => item.id === failed.turnId)
    if (busy || !turn || turn.run !== failed) return
    const version = viewVersion
    busy = true
    sendError.textContent = ''
    updateControls()
    try {
      const { turnId, runId } = await workbenchApi.retryRun(failed.id)
      if (version !== viewVersion) return
      const snapshot = runningSnapshot(failed.conversationId, turnId, runId)
      turn.run = snapshot
      turn.content = ''
      renderAnswer(turn)
      watchRun(turn, snapshot)
    } catch (error) {
      if (version === viewVersion) reportError(error, '暂时无法重试，请稍后再试。', sendError)
    } finally {
      if (version === viewVersion) {
        busy = false
        updateControls()
      }
    }
  }

  setSidebarOpen(!narrowScreen.matches)
  narrowScreen.addEventListener('change', ({ matches }) => setSidebarOpen(!matches))
  thread.addEventListener('scroll', () => {
    followBottom = nearBottom()
    updateJumpLatest()
  }, { passive: true })
  jumpLatest.addEventListener('click', () => scrollToLatest(true))
  sidebarToggle.addEventListener('click', () => {
    if (narrowScreen.matches && sidebarPanel.hidden) details.closeSource()
    setSidebarOpen(sidebarPanel.hidden)
  })
  sourceToggle.addEventListener('click', () => {
    if (narrowScreen.matches) setSidebarOpen(false)
    const latestAnswer = active?.turns.findLast((turn) => turn.run?.status === 'completed')?.run?.answer
    details.toggleSources(latestAnswer?.citations ?? [])
  })
  sidebarPanel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || (event.target as HTMLElement).closest('details[open]')) return
    setSidebarOpen(false)
    sidebarToggle.focus()
  })
  newChat.addEventListener('click', () => {
    if (narrowScreen.matches) setSidebarOpen(false)
    void openChat()
  })
  topNewChat.addEventListener('click', () => { void openChat() })
  composer.addEventListener('focusin', () => {
    if (!narrowScreen.matches) return
    if (!sidebarPanel.hidden) setSidebarOpen(false)
    details.closeSource()
  })
  question.addEventListener('input', () => {
    sendError.textContent = ''
    setDraft(question.value)
  })
  question.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (!send.disabled) composer.requestSubmit()
  })
  composer.addEventListener('submit', (event) => {
    event.preventDefault()
    void sendQuestion()
  })
  for (const example of root.querySelectorAll<HTMLButtonElement>('[data-act^="example-"]')) {
    example.addEventListener('click', () => {
      const text = example.querySelector('.leader-example-text')?.textContent?.trim()
      if (text) setDraft(text, true)
    })
  }

  async function start(owner: AuthUser): Promise<void> {
    user = owner
    models.start()
    const version = viewVersion
    historyMessage = '正在加载历史…'
    renderHistory()
    await refreshHistory()
    if (version !== viewVersion || busy) return
    let preferred: string | null = null
    try {
      preferred = localStorage.getItem(lastChatKey(owner))
    } catch {
      // History is still available from the server.
    }
    if (preferred && conversations.some(({ id }) => id === preferred)) await openChat(preferred)
  }

  function stop(): void {
    viewVersion += 1
    historyVersion += 1
    user = activeId = newId = undefined
    active = undefined
    conversations = []
    busy = loading = false
    followBottom = true
    stopWatching?.()
    stopWatching = undefined
    details.closeSource()
    details.closeFeedback()
    models.stop()
    tools.close()
    clearNotice()
    drafts.clear()
    pendingRequests.clear()
    question.value = sendError.textContent = chatStatus.textContent = ''
    chatStatus.hidden = true
    jumpLatest.hidden = true
    renderHistory()
    renderConversation()
  }

  return { start, stop, announce }
}
