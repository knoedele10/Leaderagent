interface ScopedCard {
  conditions?: Record<string, unknown>
  decisive_conditions?: string[]
  case_context_conditions?: string[]
}

const wildcard = new Set(['all', 'any', 'unknown'])

function asList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : [value]
  return raw.flatMap(item => typeof item === 'string' || typeof item === 'number' ? [String(item)] : [])
}

function bindsConcrete(card: ScopedCard, key: string): boolean {
  return asList(card.conditions?.[key]).some(value => !wildcard.has(value.trim().toLowerCase()))
}

/** A card that itself says "online, for this specific campus" keeps its campus requirement. */
function bindsOnlineCampus(card: ScopedCard): boolean {
  const formats = asList(card.conditions?.format).map(value => value.trim().toLowerCase())
  return formats.includes('online') && bindsConcrete(card, 'campus')
}

/**
 * Delivery form implies which conditions still need asking. Online delivery does not need a physical
 * campus unless the evidence itself scopes an online offering to a concrete campus.
 */
export function conditionImplied(key: string, known: Record<string, string | undefined>, cards: ScopedCard[]): boolean {
  if (key !== 'campus' || known.format !== 'online') return false
  return !cards.some(bindsOnlineCampus)
}

export function dropImpliedConditions(keys: Iterable<string>, known: Record<string, string | undefined>,
  cards: ScopedCard[]): string[] {
  return [...new Set(keys)].filter(key => !conditionImplied(key, known, cards))
}
