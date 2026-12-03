import type { CitationItem } from '@leader/shared'
import type { BrainCard } from '../brain-bridge/index.js'
import type { CitationUse, KnowledgeConditions } from '../knowledge-adapter/port.js'
import type { AskPipelineInput } from './ask-pipeline.js'
import { analogicalActions } from './brain-candidates.js'

export function createEvidenceResolver(run: AskPipelineInput, matches: CitationItem[], conditions: KnowledgeConditions) {
  const live = new Map(matches.filter(item => item.visibility === 'public').map(item => [item.citationId, item]))
  const viewer = run.viewer.role === 'admin' ? { ...run.viewer, role: 'employee' as const } : run.viewer
  const checked = new Map<string, Promise<CitationItem | null>>()
  const lookup = (id: string, use: CitationUse): Promise<CitationItem | null> => {
    const key = `${use}:${id}`
    const prior = checked.get(key)
    if (prior) return prior
    if (checked.size >= 64 || !id) return Promise.resolve(null)
    const current = run.knowledge.resolveForAnswer?.(viewer, id, conditions, use)
      ?? Promise.resolve(live.get(id) ?? null)
    const settled = current.then(item => item?.citationId === id && item.visibility === 'public' ? item : null)
      .catch(() => null)
    checked.set(key, settled)
    return settled
  }
  async function hydrateCitations(ids: string[], use: CitationUse = 'answer') {
    return (await Promise.all([...new Set(ids)].map(id => lookup(id, use)))).filter((item): item is CitationItem => item !== null)
  }
  async function eligibleCards(cards: BrainCard[], use: 'answer' | 'analogy' = 'answer') {
    const verified = await Promise.all(cards.slice(0, 24).map(async card => {
      const ids = [...new Set(card.kb_citation_ids ?? [])]
      if (!ids.length) return card
      const synthesis = (card.card_type === 'judgment' && card.id.startsWith('SELF-ARCH-'))
        || (card.card_type === 'framework' && card.id.startsWith('FW-'))
      if (synthesis) return (await hydrateCitations(ids, 'support')).length > 0 ? card : null
      return (await hydrateCitations(ids, use)).length === ids.length ? card : null
    }))
    return verified.filter((card): card is BrainCard => card !== null)
  }
  return { hydrateCitations, eligibleCards }
}

export function analogicalDraft(cards: BrainCard[]) {
  const used: BrainCard[] = []
  const steps: string[] = []
  for (const card of cards) {
    const fresh = analogicalActions(card).filter(step => !steps.includes(step)).slice(0, 3 - steps.length)
    if (fresh.length) { steps.push(...fresh); used.push(card) }
    if (steps.length >= 3) break
  }
  return { steps, used, sourceIds: used.flatMap(card => card.kb_citation_ids ?? []) }
}
