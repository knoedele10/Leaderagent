import type { CitationItem, ExperienceCandidate, RunAnswer } from '@leader/shared'
import { ApiRequestError, workbenchApi, workbenchToolsApi } from '../../api/client.js'
import { actionButton, element, requiredElement, showHighlightedText } from '../../components/workbench-dom.js'

export function bindEmployeeTools(
  root: HTMLElement,
  sessionExpired: () => void,
  openChat: (id: string) => Promise<void>,
  onOpenWorkspace: () => void,
) {
  const chat = requiredElement(root, '.leader-chat')
  const workspace = requiredElement(root, '[data-leader="personal-page"]')
  const workspaceContent = requiredElement(root, '[data-leader="personal-content"]')
  const back = requiredElement<HTMLButtonElement>(root, '[data-act="back-to-chat"]')
  const sidebarTools = root.querySelectorAll<HTMLButtonElement>('.leader-sidebar-tools button')
  const dialog = requiredElement<HTMLDialogElement>(root, '[data-leader="tool-modal"]')
  const content = requiredElement(root, '[data-leader="tool-content"]')
  const heading = requiredElement(root, '[data-leader="tool-title"]')
  const help = requiredElement(root, '[data-leader="tool-help"]')
  const form = requiredElement<HTMLFormElement>(root, '[data-leader="tool-form"]')
  const results = requiredElement(root, '[data-leader="tool-results"]')
  const status = requiredElement(root, '[data-leader="tool-status"]')
  const closeButton = requiredElement<HTMLButtonElement>(root, '[data-act="close-tool"]')
  let version = 0
  let returnFocus: HTMLElement | undefined

  function setStatus(message = '', isError = false): void {
    status.textContent = message
    status.hidden = !message
    status.classList.toggle('leader-feedback-error', isError)
  }

  function isCurrent(view: number): boolean {
    return version === view && (dialog.open || !workspace.hidden)
  }

  function close(restoreFocus = false): void {
    version += 1
    const trigger = returnFocus
    returnFocus = undefined
    if (dialog.open) dialog.close()
    if (!workspace.hidden) {
      workspace.hidden = true
      chat.hidden = false
      dialog.prepend(content)
      sidebarTools.forEach((button) => button.removeAttribute('aria-current'))
    }
    form.onsubmit = null
    form.replaceChildren()
    results.replaceChildren()
    setStatus()
    if (restoreFocus) {
      const target = trigger?.getClientRects().length ? trigger : requiredElement(chat, '[data-act="question"]')
      target.focus()
    }
  }

  function showTool(
    title: string,
    note: string,
    trigger: HTMLElement,
    surface: 'dialog' | 'open-knowledge' | 'open-memory' = 'dialog',
  ): number {
    version += 1
    returnFocus = trigger
    heading.textContent = title
    help.textContent = note
    form.hidden = true
    form.onsubmit = null
    form.replaceChildren()
    results.replaceChildren()
    setStatus()
    if (surface !== 'dialog') {
      onOpenWorkspace()
      if (dialog.open) dialog.close()
      sidebarTools.forEach((button) => {
        if (button.dataset.act === surface) button.setAttribute('aria-current', 'page')
        else button.removeAttribute('aria-current')
      })
      workspaceContent.append(content)
      chat.hidden = true
      workspace.hidden = false
      back.focus()
    } else {
      if (!dialog.open) dialog.showModal()
      closeButton.focus()
    }
    return version
  }

  function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof ApiRequestError && error.status === 401) {
      sessionExpired()
      return ''
    }
    return error instanceof ApiRequestError && error.status < 500 ? error.message : fallback
  }

  function bindForm(
    field: HTMLInputElement | HTMLTextAreaElement,
    label: string,
    submitLabel: string,
    minimum: number,
    view: number,
    submitValue: (value: string) => Promise<void>,
  ): void {
    const submit = element('button', 'leader-primary', submitLabel)
    submit.dataset.act = field.dataset.act + '-save'
    submit.type = 'submit'
    field.setAttribute('aria-label', label)
    field.placeholder = label
    field.required = true
    let busy = false

    function update(): void {
      submit.disabled = busy || field.value.trim().length < minimum
      field.readOnly = busy
    }

    field.addEventListener('input', () => {
      setStatus()
      update()
    })
    form.onsubmit = async (event) => {
      event.preventDefault()
      if (submit.disabled || !isCurrent(view)) return
      busy = true
      update()
      try {
        await submitValue(field.value.trim())
      } finally {
        if (isCurrent(view)) {
          busy = false
          update()
        }
      }
    }
    form.replaceChildren(field, submit)
    form.hidden = false
    update()
    field.focus()
  }

  function noteField(key: string): HTMLTextAreaElement {
    const field = document.createElement('textarea')
    field.dataset.act = key
    field.rows = 4
    field.maxLength = 1000
    return field
  }

  function appendKnowledgeResult(item: CitationItem, view: number): void {
    const row = element('article', '')
    const excerpt = element('p', 'leader-source')
    excerpt.hidden = true
    excerpt.setAttribute('aria-live', 'polite')
    const preview = actionButton('查看原文', 'knowledge-source-' + item.citationId, async () => {
      preview.disabled = true
      excerpt.hidden = false
      excerpt.textContent = '正在加载原文…'
      try {
        const detail = await workbenchApi.previewCitation(item.citationId)
        if (!isCurrent(view) || !row.isConnected) return
        excerpt.replaceChildren()
        showHighlightedText(excerpt, detail.content, detail.highlights ?? [])
        preview.hidden = true
      } catch (error) {
        if (!isCurrent(view) || !row.isConnected) return
        excerpt.textContent = errorMessage(error, '原文暂时无法加载，请重试。')
        preview.disabled = false
      }
    })
    row.append(element('strong', '', item.title))
    if (item.locator) row.append(element('p', 'leader-source-version', item.locator))
    row.append(preview, excerpt)
    results.append(row)
  }

  function openKnowledge(trigger: HTMLElement): void {
    const view = showTool('知识库', '搜索制度或案例，可打开原文。', trigger, 'open-knowledge')
    const field = document.createElement('input')
    field.dataset.act = 'knowledge-query'
    field.maxLength = 200
    bindForm(field, '搜索制度或案例', '搜索', 1, view, async (query) => {
      results.replaceChildren()
      setStatus('正在搜索…')
      try {
        const found = await workbenchToolsApi.searchKnowledge(query)
        if (!isCurrent(view)) return
        help.textContent = found.mode === 'mock' ? '搜索演示资料，可打开原文。' : '搜索制度或案例，可打开原文。'
        for (const item of found.items) appendKnowledgeResult(item, view)
        setStatus(found.items.length ? '' : '暂无匹配资料。')
      } catch (error) {
        if (isCurrent(view)) setStatus(errorMessage(error, '搜索暂时失败，请重试。'), true)
      }
    })
  }

  async function openMemories(trigger: HTMLElement, saved = false): Promise<void> {
    const view = showTool('我的记忆', '只展示当前账号保存的记忆。', trigger, 'open-memory')
    setStatus(saved ? '记忆已保存，正在加载列表…' : '正在加载记忆…')
    try {
      const { items } = await workbenchToolsApi.listMemories()
      if (!isCurrent(view)) return
      for (const item of items) {
        const row = element('article', '')
        row.append(element('p', '', item.content))
        const conversationId = item.source?.conversationId
        if (conversationId) {
          row.append(actionButton('回到来源对话', 'memory-source-' + item.id, () => {
            close()
            void openChat(conversationId)
          }))
        }
        results.append(row)
      }
      setStatus(items.length ? (saved ? '记忆已保存。' : '') : '还没有保存记忆。')
    } catch (error) {
      if (isCurrent(view)) setStatus(errorMessage(error, saved ? '记忆已保存。列表暂时无法加载，请重新打开。' : '记忆暂时无法加载，请重新打开。'), true)
    }
  }

  function remember(answerId: string, trigger: HTMLButtonElement): void {
    const view = showTool('记住这点', '保存到我的记忆。', trigger)
    let request: { requestId: string; content: string; answerId: string } | undefined
    bindForm(noteField('memory-content'), '填写想记住的内容', '保存记忆', 1, view, async (content) => {
      if (request?.content !== content) request = { requestId: crypto.randomUUID(), content, answerId }
      setStatus('正在保存…')
      try {
        await workbenchToolsApi.saveMemory(request)
        if (isCurrent(view)) await openMemories(trigger, true)
      } catch (error) {
        if (isCurrent(view)) setStatus(errorMessage(error, '记忆暂时无法保存，内容已保留，请重试。'), true)
      }
    })
  }

  async function openActionDraft(answerId: string, trigger: HTMLButtonElement): Promise<void> {
    const view = showTool('行动草稿', '核对内容后可复制，跟进人和完成时间由你填写。', trigger)
    setStatus('正在生成行动草稿…')
    try {
      const { draft } = await workbenchToolsApi.getActionDraft(answerId)
      if (!isCurrent(view)) return
      results.append(element('p', '', draft), actionButton('复制行动草稿', 'copy-action-draft', async () => {
        try {
          await navigator.clipboard.writeText(draft)
          if (isCurrent(view)) setStatus('行动草稿已复制。')
        } catch {
          if (isCurrent(view)) setStatus('可选中草稿后手动复制。', true)
        }
      }))
      setStatus()
    } catch (error) {
      if (isCurrent(view)) setStatus(errorMessage(error, '行动草稿暂时无法生成，请重新打开。'), true)
    }
  }

  async function openCandidate(answer: RunAnswer, trigger: HTMLButtonElement): Promise<void> {
    const view = showTool('沉淀为候选经验', '提交前请去掉姓名、电话等个人信息。', trigger)
    const citations = answer.citations.filter((item) => item.visibility === 'public')
    setStatus('正在查找已有候选经验…')

    function showSaved(item: ExperienceCandidate): void {
      showTool('候选经验', '已保存 · 待审核', trigger)
      const titles = citations.filter((citation) => item.citationIds.includes(citation.citationId)).map((citation) => citation.title)
      results.append(element('p', '', item.summary))
      if (titles.length) results.append(element('p', 'leader-source-version', '依据：' + titles.join('、')))
    }

    try {
      const { items } = await workbenchToolsApi.listCandidates()
      if (!isCurrent(view)) return
      const saved = items.find((item) => item.source.answerId === answer.id)
      if (saved) {
        showSaved(saved)
        return
      }
    } catch (error) {
      if (isCurrent(view)) setStatus(errorMessage(error, '候选经验暂时无法查询，请重新打开。'), true)
      return
    }

    results.append(element('p', 'leader-source-version', '依据：' + citations.map((item) => item.title).join('、')))
    setStatus()
    bindForm(noteField('candidate-summary'), '填写脱敏经验摘要', '提交候选', 2, view, async (summary) => {
      setStatus('正在提交…')
      try {
        const item = await workbenchToolsApi.submitCandidate(answer.id, { summary })
        if (isCurrent(view)) showSaved(item)
      } catch (error) {
        if (isCurrent(view)) setStatus(errorMessage(error, '候选经验暂时无法提交，内容已保留，请重试。'), true)
      }
    })
  }

  const accountTrigger = requiredElement(root, '[data-act="account-settings"]')
  for (const button of root.querySelectorAll<HTMLButtonElement>('.leader-sidebar-tools button, .leader-account-link[data-act^="open-"]')) {
    const trigger = button.closest('.leader-account') ? accountTrigger : button
    if (button.dataset.act === 'open-knowledge') button.addEventListener('click', () => openKnowledge(trigger))
    if (button.dataset.act === 'open-memory') button.addEventListener('click', () => { void openMemories(trigger) })
  }
  back.addEventListener('click', () => close(true))
  closeButton.addEventListener('click', () => close(true))
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    close(true)
  })
  function closeWorkspace(): void {
    if (!workspace.hidden) close()
  }

  return { close, closeWorkspace, remember, openActionDraft, openCandidate }
}
