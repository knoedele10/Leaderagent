import type { CitationItem, RunSnapshot } from '@leader/shared'
import { ApiRequestError, workbenchApi } from '../../api/client.js'
import { actionButton, element, requiredElement, showHighlightedText } from '../../components/workbench-dom.js'
import { groupCitationsByDocument, passageChoiceLabel } from './chat-helpers.js'

export function feedbackLabel(run: RunSnapshot): string {
  return run.feedback ? '反馈已提交' : '反馈有误'
}

export function bindAnswerDetails(root: HTMLElement, announce: (message: string, tone?: 'success') => void, sessionExpired: () => void) {
  const drawer = requiredElement(root, '[data-leader="drawer"]')
  const source = requiredElement(root, '[data-leader="source"]')
  const toggle = requiredElement(root, '[data-act="toggle-source"]')
  const closeSourceButton = requiredElement(root, '[data-act="close-source"]')
  const dialog = requiredElement<HTMLDialogElement>(root, '[data-leader="feedback"]')
  const reason = requiredElement<HTMLTextAreaElement>(root, '[data-act="feedback-reason"]')
  const submit = requiredElement<HTMLButtonElement>(root, '[data-act="submit-feedback"]')
  const cancel = requiredElement<HTMLButtonElement>(root, '[data-act="cancel-feedback"]')
  const errorMessage = requiredElement(root, '[data-leader="feedback-error"]')
  let sourceTrigger: HTMLElement | undefined
  let sourceVersion = 0
  let feedback: { run: RunSnapshot; trigger: HTMLButtonElement } | undefined
  let saving = false

  function closeSource(restoreFocus = false): void {
    sourceVersion += 1
    drawer.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    source.replaceChildren()
    if (restoreFocus) (sourceTrigger?.isConnected ? sourceTrigger : toggle).focus()
    sourceTrigger = undefined
  }

  function revealSource(): void {
    drawer.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    closeSourceButton.focus()
  }

  function toggleSources(citations: readonly CitationItem[]): void {
    if (!drawer.hidden) {
      closeSource(true)
      return
    }
    showSources(citations)
  }

  function showSources(citations: readonly CitationItem[]): void {
    sourceVersion += 1
    sourceTrigger = toggle
    source.replaceChildren()
    if (citations.length === 0) {
      source.textContent = '有引用的回答会在这里显示依据。'
    } else {
      const groups = groupCitationsByDocument(citations)
      for (const group of groups) {
        const primary = group[0]!
        const label = groups.length > 1 || group.length === 1
          ? primary.title
          : primary.title
        source.append(actionButton(
          group.length > 1 ? `${label}（${group.length} 段）` : label,
          `pick-source-${documentGroupAct(primary.citationId)}`,
          () => { void openCitationGroup(group, toggle, citations) },
          'leader-source-choice',
        ))
      }
    }
    revealSource()
  }

  function documentGroupAct(citationId: string): string {
    return citationId.replace(/[^a-zA-Z0-9_-]+/g, '-')
  }

  function showPassageList(group: readonly CitationItem[], trigger: HTMLElement, backList?: readonly CitationItem[]): void {
    sourceVersion += 1
    sourceTrigger = trigger
    source.replaceChildren()
    if (backList) {
      source.append(actionButton('返回资料列表', 'back-to-sources', () => showSources(backList), 'leader-source-choice'))
    }
    source.append(element('p', 'leader-source-title', group[0]?.title ?? '依据原文'))
    source.append(element('p', 'leader-source-version', '同一资料有多段依据，请选择要查看的段落。'))
    for (const citation of group) {
      source.append(actionButton(passageChoiceLabel(citation), `pick-passage-${documentGroupAct(citation.citationId)}`, () => {
        void openSource(citation, trigger, group, backList)
      }, 'leader-source-choice'))
    }
    revealSource()
  }

  async function openCitationGroup(
    group: readonly CitationItem[],
    trigger: HTMLElement,
    backList?: readonly CitationItem[],
  ): Promise<void> {
    if (group.length <= 1) {
      await openSource(group[0]!, trigger, backList)
      return
    }
    showPassageList(group, trigger, backList)
  }

  async function openSource(
    citation: CitationItem,
    trigger: HTMLElement,
    list?: readonly CitationItem[],
    documentBackList?: readonly CitationItem[],
  ): Promise<void> {
    const version = ++sourceVersion
    sourceTrigger = trigger
    source.textContent = '正在加载原文…'
    revealSource()
    try {
      const detail = await workbenchApi.previewCitation(citation.citationId)
      if (version !== sourceVersion) return
      const excerpt = element('p', 'leader-source-excerpt')
      const body = detail.content?.trim() ?? ''
      if (!body) excerpt.textContent = '这段暂无可用摘录。'
      else showHighlightedText(excerpt, detail.content, detail.highlights ?? [])
      const date = detail.updatedAt?.slice(0, 10)
      const metadata = [
        detail.source,
        detail.locator,
        detail.version ? `版本 ${detail.version}` : undefined,
        detail.statusLabel,
        date,
      ].filter(Boolean).join(' · ')
      const nodes: HTMLElement[] = [
        element('p', 'leader-source-title', detail.title),
      ]
      if (metadata) nodes.push(element('p', 'leader-source-version', metadata))
      nodes.push(excerpt)
      source.replaceChildren(...nodes)
    } catch (error) {
      if (version !== sourceVersion) return
      if (error instanceof ApiRequestError && error.status === 401) {
        sessionExpired()
        return
      }
      if (error instanceof ApiRequestError && error.status === 403) source.textContent = '当前账号无权查看这份依据。'
      else if (error instanceof ApiRequestError && error.status === 404) source.textContent = '这份资料已撤回或失效。'
      else source.textContent = '原文暂时无法加载，请重新打开。'
    }
    if (list && version === sourceVersion) {
      const back = actionButton(
        documentBackList && list.length > 1 ? '返回段落列表' : '返回资料列表',
        'back-to-sources',
        () => {
          if (documentBackList && list.length > 1) showPassageList(list, trigger, documentBackList)
          else showSources(documentBackList ?? list)
        },
        'leader-source-choice',
      )
      source.prepend(back)
    }
  }

  function updateFeedbackControls(): void {
    cancel.disabled = reason.disabled = saving
    submit.disabled = saving || reason.value.trim().length < 2
  }

  function closeFeedback(restoreFocus = false): void {
    const trigger = feedback?.trigger
    feedback = undefined
    saving = false
    reason.value = errorMessage.textContent = ''
    updateFeedbackControls()
    if (dialog.open) dialog.close()
    if (restoreFocus && trigger?.isConnected) trigger.focus()
  }

  function openFeedback(run: RunSnapshot, trigger: HTMLButtonElement): void {
    feedback = { run, trigger }
    reason.value = run.feedback?.reason ?? ''
    errorMessage.textContent = ''
    updateFeedbackControls()
    dialog.showModal()
    reason.focus()
  }

  closeSourceButton.addEventListener('click', () => closeSource(true))
  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSource(true)
  })
  cancel.addEventListener('click', () => closeFeedback(true))
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!saving) closeFeedback(true)
  })
  reason.addEventListener('input', () => {
    errorMessage.textContent = ''
    updateFeedbackControls()
  })
  requiredElement(root, '[data-leader="feedback-form"]').addEventListener('submit', async (event) => {
    event.preventDefault()
    const target = feedback
    const answerId = target?.run.answer?.id
    if (!target || !answerId || submit.disabled) return
    const value = reason.value.trim()
    saving = true
    updateFeedbackControls()
    errorMessage.textContent = ''
    try {
      const { feedbackId } = await workbenchApi.submitFeedback(answerId, { reason: value })
      if (feedback !== target) return
      target.run.feedback = { feedbackId, reason: value }
      target.trigger.textContent = feedbackLabel(target.run)
      closeFeedback(true)
      announce('反馈已提交', 'success')
    } catch (error) {
      if (feedback !== target) return
      if (error instanceof ApiRequestError && error.status === 401) {
        sessionExpired()
        return
      }
      const message = error instanceof ApiRequestError && error.status < 500 ? error.message : '反馈暂时无法提交。'
      errorMessage.textContent = `${message}你的内容已保留，可以重试。`
    } finally {
      if (feedback === target) {
        saving = false
        updateFeedbackControls()
        reason.focus()
      }
    }
  })

  return { toggleSources, openSource, openCitationGroup, openFeedback, closeSource, closeFeedback }
}
