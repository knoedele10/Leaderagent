import type { BrainCard, BrainQuery } from '../brain-bridge/index.js'
import { redactAnalogicalSpecifics } from './brain-claims.js'

export const isPrinciple = (card: BrainCard) => card.card_type === 'judgment' || card.card_type === 'framework'
export const isPrecedent = (card: BrainCard) => card.card_type === 'case_summary' || card.card_type === 'policy_rule'

const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase()

export function cardApplies(card: BrainCard, known: Record<string, string | undefined>, analogical = false) {
  const context = new Set<string>(analogical && card.card_type === 'case_summary' ? card.case_context_conditions : [])
  return (card.decisive_conditions ?? []).every(key => context.has(key) || Boolean(known[key]))
    && Object.entries(card.conditions ?? {}).every(([key, expected]) => context.has(key)
      || expected === undefined || expected === null
      || expected === 'any' || expected === 'all' || expected === 'unknown'
      || (typeof expected === 'string' && known[key] !== undefined && norm(known[key]!) === norm(expected))
      || (Array.isArray(expected) && known[key] !== undefined && expected.some(v => norm(String(v)) === norm(known[key]!))))
}

export const isAnalogicalSeed = (card: BrainCard) => card.match_score?.hop === 0
  && ((card.match_score.cosine ?? -1) >= 0.54 || card.match_score.total >= 2.2)

export function isContextPrecedent(card: BrainCard) {
  return card.id.startsWith('CASE-') && card.card_type === 'case_summary' && Boolean(card.case_context_conditions?.length)
}

export function choosePrinciples(brain: BrainQuery, known: Record<string, string | undefined>,
  cards = brain.matched_cards) {
  const applicable = cards.filter(card => card.tags.visibility === 'public'
    && cardApplies(card, known, brain.match_mode === 'analogical'))
  const principles = applicable.filter(card => isPrinciple(card) && (brain.match_mode !== 'analogical'
    || !card.match_score || card.match_score.total >= 2.2 || (card.match_score.cosine ?? -1) >= 0.54))
    .sort((a, b) => Number(b.id.startsWith('LOCAL-')) - Number(a.id.startsWith('LOCAL-')))
  if (principles.length) return principles.slice(0, 4)
  return brain.match_mode === 'analogical' ? applicable.filter(card => isPrecedent(card) && (isAnalogicalSeed(card) || isContextPrecedent(card))).slice(0, 4) : []
}

export function transferredRisks(cards: BrainCard[]) {
  return cards.flatMap(card => isPrinciple(card) || (isPrecedent(card)
    && card.match_score?.hop === 0 && (card.match_score.cosine ?? -1) >= 0.58) ? card.tags.risks ?? [] : [])
}

export function analogicalActions(card: BrainCard): string[] {
  const steps = card.steps?.filter(line => line.trim()) ?? []
  const text = card.response && card.response.length > card.statement.length ? card.response : card.statement
  const source = isPrinciple(card) && card.statement.trim() ? [card.statement] : steps.length ? steps : text.split(/[\n。；;]/)
  return [...new Set(source.map(line => redactAnalogicalSpecifics(line).replace(/[\r\n]+/g, ' ').trim().slice(0, 320))
    .filter(line => line.replaceAll('（以核实为准）', '').trim().length > 2))].slice(0, 3)
}
