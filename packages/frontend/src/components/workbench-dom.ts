export function requiredElement<T extends HTMLElement>(root: HTMLElement, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`Missing workbench element: ${selector}`)
  return element
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

export function actionButton(label: string, key: string, onClick: (button: HTMLButtonElement) => void, className = 'leader-action'): HTMLButtonElement {
  const button = element('button', className, label)
  button.type = 'button'
  button.dataset.act = key
  button.addEventListener('click', () => onClick(button))
  return button
}

export function showHighlightedText(node: HTMLElement, body: string, highlights: readonly string[]): void {
  const ranges = highlights.flatMap((highlight) => {
    if (!highlight) return []
    const start = body.indexOf(highlight)
    return start < 0 ? [] : [{ start, end: start + highlight.length }]
  }).sort((a, b) => a.start - b.start)

  let offset = 0
  for (const { start, end } of ranges) {
    if (start < offset) continue
    node.append(body.slice(offset, start), element('mark', '', body.slice(start, end)))
    offset = end
  }
  node.append(body.slice(offset))
}
