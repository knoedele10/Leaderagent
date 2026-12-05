import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'
import { rankCaseDraft } from './case-actions.js'
import { isNearDuplicate, type AnalogicalActionOptions } from './case-text.js'
import { conditionImplied } from './condition-implication.js'
import { fitsTurnFocus } from './turn-intents.js'
import { cleanEvidenceLine, isEvidenceMetadataTitle } from './evidence-text.js'

export { caseCitationSteps, rankCaseDraft } from './case-actions.js'
export { hasTranscript, isNearDuplicate, type AnalogicalActionOptions } from './case-text.js'

export const isPrinciple = (card: BrainCard) => card.card_type === 'judgment' || card.card_type === 'framework'
export const isPrecedent = (card: BrainCard) => card.card_type === 'case_summary' || card.card_type === 'policy_rule'

const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase()

export function cardApplies(card: BrainCard, known: Record<string, string | undefined>, analogical = false, enforceRequired = true) {
  const context = new Set<string>(analogical && card.card_type === 'case_summary' ? card.case_context_conditions : [])
  const knownForCard = known as Record<string, string | undefined>
  return (!enforceRequired || (card.decisive_conditions ?? []).every(key => context.has(key) || Boolean(known[key])
      || conditionImplied(key, knownForCard, [card])))
    && Object.entries(card.conditions ?? {}).every(([key, expected]) => context.has(key)
      || conditionImplied(key, knownForCard, [card])
      || expected === undefined || expected === null
      || expected === 'any' || expected === 'all' || expected === 'unknown'
      || (!enforceRequired && known[key] === undefined)
      || (typeof expected === 'string' && known[key] !== undefined && norm(known[key]!) === norm(expected))
      || (Array.isArray(expected) && known[key] !== undefined && expected.some(v => norm(String(v)) === norm(known[key]!))))
}

export const isAnalogicalSeed = (card: BrainCard) => card.match_score?.hop === 0
  && ((card.match_score.cosine ?? -1) >= 0.54 || card.match_score.total >= 2.2)

export function isContextPrecedent(card: BrainCard) {
  return card.id.startsWith('CASE-') && card.card_type === 'case_summary'
    && Boolean(card.case_context_conditions?.length)
    && (!card.match_score || (card.match_score.cosine ?? -1) >= 0.54 || card.match_score.total >= 2.2)
}

export function choosePrinciples(brain: BrainQuery, known: Record<string, string | undefined>,
  cards = brain.matched_cards, options?: { preferCases?: boolean }) {
  const applicable = cards.filter(card => card.tags.visibility === 'public'
    && cardApplies(card, known, brain.match_mode === 'analogical', false))
  const localPrinciples = applicable.filter(card => card.id.startsWith('LOCAL-') && isPrinciple(card)
    && (brain.match_mode !== 'analogical' || !card.match_score || card.match_score.total >= 2.2 || (card.match_score.cosine ?? -1) >= 0.54))
  if (options?.preferCases && brain.match_mode === 'analogical' && !localPrinciples.length) {
    const cases = applicable.filter(card => (card.id.startsWith('CASE-') || card.id.startsWith('LOCAL-'))
      && card.card_type === 'case_summary'
      && (card.id.startsWith('LOCAL-') || isAnalogicalSeed(card) || isContextPrecedent(card)))
      .sort((a, b) => Number(a.title.includes('未报名成功')) - Number(b.title.includes('未报名成功')))
    if (cases.length) return cases.slice(0, 8)
  }
  const hasConcreteSeed = brain.match_mode === 'analogical' && !(brain.missing_conditions?.length)
    && applicable.some(card => isPrecedent(card) && (isAnalogicalSeed(card) || isContextPrecedent(card)))
  const principles = applicable.filter(card => isPrinciple(card) && (brain.match_mode !== 'analogical'
    || !card.match_score || card.match_score.total >= 2.2 || (card.match_score.cosine ?? -1) >= 0.54)
    && !(card.id === 'FW-ARCH-05' && ((card.match_score?.hop ?? 0) > 0 || hasConcreteSeed))
    && (!options?.preferCases || (card.match_score?.hop ?? 0) === 0 || !(card.tags.risks?.length))
    && (!options?.preferCases || !(card.tags.risks?.length && (card.match_score?.literal ?? 0) === 0 && (card.match_score?.archetype ?? 0) === 0 && (card.match_score?.cosine ?? 1) < 0.62)))
    .sort((a, b) => Number(b.id.startsWith('LOCAL-')) - Number(a.id.startsWith('LOCAL-')))
  if (principles.length) {
    const direct = principles.filter(card => (card.match_score?.hop ?? 0) === 0)
    return (direct.length ? direct : principles).slice(0, 4)
  }
  return brain.match_mode === 'analogical'
    ? applicable.filter(card => isPrecedent(card) && (card.id.startsWith('LOCAL-') || isAnalogicalSeed(card) || isContextPrecedent(card)))
      .sort((a, b) => Number(a.title.includes('未报名成功')) - Number(b.title.includes('未报名成功'))).slice(0, 8)
    : applicable.filter(card => card.id.startsWith('LOCAL-') && card.card_type === 'case_summary').slice(0, 4)
}

export function transferredRisks(cards: BrainCard[], options?: { ignoreCaseTranscriptRisks?: boolean }) {
  return cards.flatMap(card => {
    if (options?.ignoreCaseTranscriptRisks
      && ((card.id.startsWith('CASE-') && card.card_type === 'case_summary') || card.id === 'SELF-ARCH-04')) {
      return []
    }
    return isPrinciple(card) || (isPrecedent(card)
      && card.match_score?.hop === 0 && (card.match_score.cosine ?? -1) >= 0.58)
      ? card.tags.risks ?? []
      : []
  })
}

export function analogicalActions(card: BrainCard, options?: AnalogicalActionOptions): string[] {
  if (isEvidenceMetadataTitle(card.title)) return []
  if (card.card_type === 'case_summary' && !card.id.startsWith('LOCAL-')) return rankCaseDraft([card], options).synthesisSteps
  const steps = card.steps?.filter(line => line.trim()) ?? []
  const text = card.response && card.response.length > card.statement.length ? card.response : card.statement
  const source = isPrinciple(card) && card.statement.trim() ? [card.statement]
    : card.id.startsWith('LOCAL-') ? [card.statement, ...(card.response && card.response !== card.statement ? [card.response] : [])]
    : steps.length ? steps : text.split(/[\n。；;]/u)
  const actions = source.flatMap(line => line.split(/\r?\n/u)).map(line => cleanEvidenceLine(line)).filter(Boolean)
    .map(line => redactAnalogicalSpecifics(line).slice(0, 320))
    .filter(line => line.replaceAll('（以核实为准）', '').trim().length > 2 && fitsTurnFocus(options?.focus, line))
  return actions.filter((line, index) => !actions.slice(0, index).some(prior => isNearDuplicate(prior, line))).slice(0, 3)
}
