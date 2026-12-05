import { requiredElement } from '../../components/workbench-dom.js'

const MIN_CHAT_WIDTH = 280

const panelSizes = [
  { key: 'sidebar', min: 184, max: 480, initial: 244, direction: 1 },
  { key: 'drawer', min: 232, max: 540, initial: 336, direction: -1 },
] as const

function clampWidth(width: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(width)))
}

function restoreWidth(key: string, initial: number, min: number, max: number): number {
  try {
    const stored = Number(localStorage.getItem(key))
    if (Number.isFinite(stored) && stored > 0) return clampWidth(stored, min, max)
  } catch {
    // Resizing still works when browser storage is unavailable.
  }
  return initial
}

export function bindPanelResize(root: HTMLElement): void {
  const workspace = requiredElement(root, '[data-leader="workspace"]')
  const desktop = window.matchMedia('(width > 720px)')
  const panels = panelSizes.map((size) => {
    const storageKey = `leaderagent.panel-width.${size.key}`
    return {
      ...size,
      storageKey,
      panel: requiredElement(root, `#leader-${size.key}`),
      handle: requiredElement(root, `[data-leader="resize-${size.key}"]`),
      preferred: restoreWidth(storageKey, size.initial, size.min, size.max),
      width: size.initial as number,
      limit: size.max as number,
    }
  })
  let priority = panels[0]

  function layout(): void {
    if (!desktop.matches || workspace.hidden) return
    const visible = panels.filter(({ panel }) => !panel.hidden)
    const space = workspace.clientWidth - MIN_CHAT_WIDTH
      - visible.reduce((sum, { handle }) => sum + handle.offsetWidth, 0)
    const minimum = visible.reduce((sum, { min }) => sum + min, 0)
    let available = space
    let reserved = minimum
    for (const item of [priority, ...visible.filter((panel) => panel !== priority)]) {
      if (!item || item.panel.hidden) continue
      reserved -= item.min
      item.width = clampWidth(item.preferred, item.min, Math.min(item.max, available - reserved))
      available -= item.width
      workspace.style.setProperty(`--leader-${item.key}-width`, `${item.width}px`)
    }
    for (const item of visible) {
      item.limit = clampWidth(space - (minimum - item.min), item.min, item.max)
      item.handle.setAttribute('aria-valuemin', String(item.min))
      item.handle.setAttribute('aria-valuemax', String(item.limit))
      item.handle.setAttribute('aria-valuenow', String(item.width))
      item.handle.setAttribute('aria-valuetext', `${item.width} 像素`)
    }
  }

  for (const item of panels) {
    const { handle } = item
    let drag: { pointerId: number; startX: number; startWidth: number; changed: boolean } | undefined

    function resize(width: number): void {
      priority = item
      item.preferred = clampWidth(width, item.min, item.limit)
      layout()
    }

    function saveWidth(): void {
      try {
        localStorage.setItem(item.storageKey, String(item.preferred))
      } catch {
        // Browser storage is optional.
      }
    }

    handle.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0 || !desktop.matches) return
      event.preventDefault()
      handle.focus({ preventScroll: true })
      handle.setPointerCapture(event.pointerId)
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: item.width, changed: false }
      handle.dataset.dragging = 'true'
    })
    handle.addEventListener('pointermove', (event) => {
      if (drag?.pointerId !== event.pointerId) return
      const width = drag.startWidth + item.direction * (event.clientX - drag.startX)
      if (width === item.width) return
      resize(width)
      drag.changed = true
    })
    handle.addEventListener('lostpointercapture', () => {
      if (drag?.changed) saveWidth()
      drag = undefined
      delete handle.dataset.dragging
    })
    handle.addEventListener('keydown', (event) => {
      if (!desktop.matches) return
      const step = event.shiftKey ? 48 : 16
      let width: number
      switch (event.key) {
        case 'ArrowLeft': width = item.width - item.direction * step; break
        case 'ArrowRight': width = item.width + item.direction * step; break
        case 'Home': width = item.min; break
        case 'End': width = item.limit; break
        default: return
      }
      event.preventDefault()
      resize(width)
      saveWidth()
    })
  }

  const visibilityObserver = new MutationObserver(layout)
  for (const { panel } of panels) visibilityObserver.observe(panel, { attributeFilter: ['hidden'] })
  new ResizeObserver(layout).observe(workspace)
}
