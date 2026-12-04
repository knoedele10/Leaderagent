import type { ModelCatalogResponse, ModelDescriptor } from '@leader/shared'
import { ApiRequestError, workbenchApi } from '../../api/client.js'
import { element, requiredElement } from '../../components/workbench-dom.js'

function modelLabel(model: ModelDescriptor): string {
  return model.id === 'local-leader-twin' ? '内置规则' : model.label || model.id
}

export function bindModelPicker(root: HTMLElement, sessionExpired: () => void) {
  const picker = requiredElement(root, '[data-leader="model-picker"]')
  const trigger = requiredElement<HTMLButtonElement>(picker, '[data-act="choose-model"]')
  const label = requiredElement(picker, '[data-leader="model-label"]')
  const panel = requiredElement(picker, '[data-leader="model-panel"]')
  const menu = requiredElement(picker, '#leader-model-menu')
  const status = requiredElement(picker, '[data-leader="model-status"]')
  let catalog: ModelCatalogResponse | undefined
  let preference: string | undefined
  let selected: ModelDescriptor | undefined
  let revision = 0
  let ready = false

  function showStatus(message = ''): void {
    status.textContent = message
    status.hidden = !message
  }

  function setOpen(open: boolean): void {
    panel.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
  }

  function options(): HTMLButtonElement[] {
    return Array.from(menu.querySelectorAll<HTMLButtonElement>('button'))
  }

  function closeAndFocus(): void {
    setOpen(false)
    trigger.focus({ preventScroll: true })
  }

  function render(): void {
    const focused = document.activeElement as HTMLElement | null
    const restoreOption = !panel.hidden && picker.contains(focused)
    const focusedId = focused?.dataset.modelId
    const models = catalog?.models ?? []
    selected = models.find((model) => model.id === preference)
      ?? models.find((model) => model.id === catalog?.defaultModelId)
      ?? models[0]
    label.textContent = selected ? modelLabel(selected) : '回复模型'
    trigger.setAttribute('aria-label', selected ? `回复模型，${modelLabel(selected)}` : '回复模型')
    menu.replaceChildren(...models.map((model) => {
      const button = element('button', 'leader-model-option', modelLabel(model))
      button.type = 'button'
      button.tabIndex = -1
      button.dataset.modelId = model.id
      button.setAttribute('role', 'menuitemradio')
      button.setAttribute('aria-checked', String(model.id === selected?.id))
      button.addEventListener('click', () => {
        preference = model.id
        closeAndFocus()
        render()
      })
      return button
    }))
    if (restoreOption) {
      const rows = options()
      const target = rows.find((row) => row.dataset.modelId === focusedId)
        ?? rows.find((row) => row.dataset.modelId === selected?.id)
      target?.focus()
    }
  }

  async function refresh(clearCurrent = false): Promise<void> {
    if (!ready) return
    const current = ++revision
    if (clearCurrent) {
      catalog = undefined
      render()
    }
    if (!catalog) showStatus('正在加载模型…')
    try {
      const next = await workbenchApi.models()
      if (current !== revision) return
      catalog = next
      if (!next.models.some((model) => model.id === preference)) preference = undefined
      render()
      const count = next.models.length
      showStatus(count === 0 ? '当前没有可选模型。' : count === 1 ? '当前只有这一种可用模型。' : '')
    } catch (error) {
      if (current !== revision) return
      if (error instanceof ApiRequestError && error.status === 401) sessionExpired()
      else showStatus('暂时无法加载模型列表，重新打开可重试。')
    }
  }

  function open(): void {
    setOpen(true)
    options().find((row) => row.dataset.modelId === selected?.id)?.focus()
    void refresh()
  }

  trigger.addEventListener('click', () => {
    if (panel.hidden) open()
    else setOpen(false)
  })
  picker.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !picker.contains(event.relatedTarget as Node)) setOpen(false)
  })
  document.addEventListener('pointerdown', (event) => {
    if (!panel.hidden && !picker.contains(event.target as Node)) setOpen(false)
  })
  picker.addEventListener('keydown', (event) => {
    if (panel.hidden) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (!trigger.disabled) open()
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeAndFocus()
      return
    }
    if (event.key === 'Tab') {
      closeAndFocus()
      return
    }
    const rows = options()
    if (!rows.length) return
    const index = rows.findIndex((row) => row === document.activeElement)
    let next: number
    switch (event.key) {
      case 'ArrowDown': next = (index + 1) % rows.length; break
      case 'ArrowUp': next = index <= 0 ? rows.length - 1 : index - 1; break
      case 'Home': next = 0; break
      case 'End': next = rows.length - 1; break
      default: return
    }
    event.preventDefault()
    rows[next]?.focus()
  })

  return {
    get modelId() { return selected?.id },
    refresh,
    start() {
      ready = true
      trigger.disabled = false
      void refresh()
    },
    setBusy(busy: boolean) {
      trigger.disabled = !ready || busy
      if (busy) setOpen(false)
    },
    stop() {
      revision += 1
      ready = false
      catalog = preference = undefined
      trigger.disabled = true
      setOpen(false)
      showStatus()
      render()
    },
  }
}
