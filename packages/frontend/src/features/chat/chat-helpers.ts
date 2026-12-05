import type { CitationItem, ClarificationOption, ConversationTurn } from '@leader/shared'

/** `document:{doc}:{version}:{passage}` → same doc+version share one source button. */
export function documentGroupKey(citationId: string): string {
  const parts = citationId.split(':')
  if (parts[0] === 'document' && parts.length >= 4) return parts.slice(0, 3).join(':')
  return citationId
}

export function groupCitationsByDocument(citations: readonly CitationItem[]): CitationItem[][] {
  const groups = new Map<string, CitationItem[]>()
  for (const citation of citations) {
    const key = documentGroupKey(citation.citationId)
    const list = groups.get(key)
    if (list) list.push(citation)
    else groups.set(key, [citation])
  }
  return [...groups.values()]
}

export function passageChoiceLabel(citation: CitationItem): string {
  const locator = citation.locator?.trim()
  if (locator) return locator
  const snippet = citation.snippet?.replace(/\s+/g, ' ').trim()
  if (snippet) return snippet.length > 28 ? `${snippet.slice(0, 28)}…` : snippet
  return citation.citationId.split(':').at(-1) || '查看段落'
}

/** Infer online/offline already established in the open conversation (asker turns). */
export function knownFormatFromTurns(turns: readonly ConversationTurn[] | undefined): 'online' | 'offline' | undefined {
  const asker = (turns ?? [])
    .filter((turn) => turn.role === 'asker')
    .map((turn) => turn.content)
    .join('\n')
  if (!asker.trim()) return undefined
  const online = /线上|网课|直播|远程|云课堂/.test(asker)
  const offline = /线下|到校|面授/.test(asker)
  if (online && !offline) return 'online'
  if (offline && !online) return 'offline'
  return undefined
}

/** Drop chips that would flip an already-known trial format (frontend guard only). */
export function clarificationConflictsKnownFormat(
  format: 'online' | 'offline' | undefined,
  option: ClarificationOption,
): boolean {
  if (!format) return false
  const text = `${option.label}\n${option.fill}`
  if (format === 'online') {
    if (/转线上|改为线上|走线上|不涉及具体校区/.test(text)) return false
    return /线下/.test(text)
  }
  if (format === 'offline') {
    if (/线下/.test(text)) return false
    return /走线上形式|改为线上|转线上|不涉及具体校区/.test(text)
  }
  return false
}
