import type { CitationItem } from '@leader/shared'
import type { BrainCard } from '../brain-bridge/index.js'
import type { CitationUse, KnowledgeConditions } from '../knowledge-adapter/port.js'
import type { AskPipelineInput } from './ask-pipeline.js'
import { analogicalActions, isNearDuplicate, rankCaseDraft, type AnalogicalActionOptions } from './brain-candidates.js'
import { answerEvidence, isEvidenceMetadataTitle } from './evidence-text.js'

export function createEvidenceResolver(run: AskPipelineInput, matches: CitationItem[], conditions: KnowledgeConditions) {
  const live = new Map(matches.filter(item => item.visibility === 'public').map(item => [item.citationId, item]))
  const viewer = run.viewer.role === 'admin' ? { ...run.viewer, role: 'employee' as const } : run.viewer
  const checked = new Map<string, Promise<CitationItem | null>>()
  const lookup = (id: string, use: CitationUse): Promise<CitationItem | null> => {
    const key = `${use}:${id}`
    const prior = checked.get(key)
    if (prior) return prior
    if (checked.size >= 256 || !id) return Promise.resolve(null)
    const current = run.knowledge.resolveForAnswer?.(viewer, id, conditions, use)
      ?? Promise.resolve(live.get(id) ?? null)
    const settled = current.then(item => item?.citationId === id && item.visibility === 'public' ? answerEvidence(item) : null)
      .catch(() => null)
    checked.set(key, settled)
    return settled
  }
  async function hydrateCitations(ids: string[], use: CitationUse = 'answer') {
    return (await Promise.all([...new Set(ids)].map(id => lookup(id, use)))).filter((item): item is CitationItem => item !== null)
  }
  async function eligibleCards(cards: BrainCard[], use: 'answer' | 'analogy' = 'answer') {
    const verified = await Promise.all(cards.slice(0, 32).map(async card => {
      if (isEvidenceMetadataTitle(card.title)) return null
      const ids = [...new Set(card.kb_citation_ids ?? [])]
      if (!ids.length) return card
      const synthesis = (card.card_type === 'judgment' && card.id.startsWith('SELF-ARCH-'))
        || (card.card_type === 'framework' && card.id.startsWith('FW-'))
      if (synthesis) {
        for (const id of ids.slice(0, 12)) {
          if ((await hydrateCitations([id], 'support')).length > 0) return card
        }
        return null
      }
      return (await hydrateCitations(ids, use)).length === ids.length ? card : null
    }))
    return verified.filter((card): card is BrainCard => card !== null)
  }
  return { hydrateCitations, eligibleCards }
}

export function analogicalDraft(cards: BrainCard[], options?: AnalogicalActionOptions) {
  if (cards.length && cards.every(c => c.card_type === 'case_summary' && !c.id.startsWith('LOCAL-'))) {
    const ranked = rankCaseDraft(cards, options)
    return { ...ranked, sourceIds: ranked.used.flatMap(card => card.kb_citation_ids ?? []) }
  }
  const used: BrainCard[] = []
  const steps: string[] = []
  for (const card of cards) {
    const actions = card.card_type === 'case_summary' && !card.id.startsWith('LOCAL-')
      ? rankCaseDraft([card], options).steps : analogicalActions(card, options)
    const fresh = actions.filter(step => !steps.some(prior => isNearDuplicate(prior, step)))
      .slice(0, 3 - steps.length)
    if (fresh.length) { steps.push(...fresh); used.push(card) }
    if (steps.length >= 3) break
  }
  return { steps, used, synthesisSteps: undefined, sourceIds: used.flatMap(card => card.kb_citation_ids ?? []) }
}
