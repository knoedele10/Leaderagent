import type { CitationItem } from '@leader/shared'
import type { BrainCard } from '../brain-bridge/index.js'
import type { KnowledgeConditions } from '../knowledge-adapter/port.js'
import { concreteCampuses } from './ask-clarify.js'
import type { AskPipelineInput } from './ask-pipeline.js'
import { cardApplies } from './brain-candidates.js'
import { createEvidenceResolver } from './brain-evidence.js'

export async function matchedBrainCampuses(run: AskPipelineInput, known: KnowledgeConditions,
  cards: BrainCard[], citations: CitationItem[]): Promise<string[]> {
  const checks = cards.slice(0, 24).flatMap(card => concreteCampuses(card.conditions?.campus).map(async campus => {
    const conditions = { ...known, campus }
    if (!card.kb_citation_ids?.length || !cardApplies(card, conditions)) return ''
    const resolver = createEvidenceResolver(run, citations, conditions)
    return (await resolver.eligibleCards([card])).length ? campus : ''
  }))
  return concreteCampuses(await Promise.all(checks))
}

export async function matchedLegacyCampuses(run: AskPipelineInput, known: KnowledgeConditions,
  citations: CitationItem[]): Promise<string[]> {
  if (!citations.length || !run.knowledge.catalog || !run.knowledge.resolveForAnswer) return []
  const viewer = run.viewer.role === 'admin' ? { ...run.viewer, role: 'employee' as const } : run.viewer
  const catalog = await run.knowledge.catalog(viewer).catch(() => undefined)
  if (!catalog) return []
  const checks = citations.filter(citation => citation.visibility === 'public').slice(0, 24).flatMap(({ citationId }) => {
    const doc = catalog.documents.find(row => citationId.startsWith(`document:${row.documentId}:${row.version}:`))
    const ruleNames = catalog.scenarios.filter(row => row.citationId === citationId).flatMap(row => row.appliesWhen?.campus ?? [])
    const names = concreteCampuses([...(doc?.scope?.campus?.kind === 'specific' ? doc.scope.campus.names : []), ...ruleNames])
    return names.map(async campus => {
      const result = await run.knowledge.resolveForAnswer!(viewer, citationId, { ...known, campus }).catch(() => null)
      return result?.citationId === citationId && result.visibility === 'public' ? campus : ''
    })
  })
  return concreteCampuses(await Promise.all(checks))
}
