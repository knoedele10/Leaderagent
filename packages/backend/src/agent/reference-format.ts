import type { AnswerReferenceItem, CitationItem } from '@leader/shared'
import type { BrainCard } from '../brain-bridge/index.js'
import { redactCloudQuestion } from './cloud-question.js'

const internalIds = /\b(?:CASE|RULE|FACT|FW|STYLE|SKILL|LOCAL|SELF-ARCH)-[\w-]+|document:[\w:-]+/giu

const KIND_LABELS: Record<AnswerReferenceItem['kind'], string> = {
  policy: '制度条款',
  fact: '业务事实',
  case: '历史案例',
  judgment: '领导判断',
  framework: '方法框架',
  style: '表达风格',
}

export function cleanRefText(text: string, maxLen: number): string {
  return redactCloudQuestion(text).replace(internalIds, '').replace(/\s+/gu, ' ').trim().slice(0, maxLen)
}

export function shortSummary(text: string, maxLen = 120): string {
  const clean = cleanRefText(text, maxLen * 2)
  const head = clean.split(/[。！？；\n]+/u)[0]?.trim() || clean
  return head.length <= maxLen ? head : `${head.slice(0, maxLen - 1).replace(/[，、；： ]+$/u, '')}…`
}

export function splitPoints(text: string, limit = 4): string[] {
  const lines = text.split(/\r?\n/u).map(line => line.replace(/^\s*(?:[-*+]|\d+[.、)])\s+/u, '').trim()).filter(Boolean)
  const chunks = lines.length > 1
    ? lines
    : text.split(/[。！？；;\n]+/u).map(part => part.trim()).filter(Boolean)
  const unique: string[] = []
  for (const raw of chunks) {
    const clean = cleanRefText(raw, 140)
    if (clean.length < 3 || unique.includes(clean)) continue
    unique.push(clean)
    if (unique.length >= limit) break
  }
  return unique
}

function cardKind(card: BrainCard): AnswerReferenceItem['kind'] {
  if (card.card_type === 'case_summary') return 'case'
  if (card.card_type === 'framework') return 'framework'
  if (card.card_type === 'style') return 'style'
  if (card.card_type === 'judgment') return 'judgment'
  return card.tags.category === '业务事实' ? 'fact' : 'policy'
}

export function formatCardReference(card: BrainCard, extraSteps?: string[]): AnswerReferenceItem | null {
  if (card.tags.visibility !== 'public') return null
  const kind = cardKind(card)
  const tags = [...new Set([
    card.tags.category ?? KIND_LABELS[kind],
    ...(card.tags.topics ?? []),
    ...(card.tags.scenes ?? []),
  ].map(t => cleanRefText(t, 32)).filter(Boolean))].slice(0, 6)
  const rawPoints = extraSteps?.length ? extraSteps
    : card.steps?.length ? card.steps
    : splitPoints(card.response || card.statement, 4)
  const points = [...new Set(rawPoints.map(p => cleanRefText(p, 140)).filter(p => p.length >= 3))].slice(0, 4)
  const summary = shortSummary(card.statement || points[0] || card.title, 120)
  const isInterview = card.id.startsWith('LOCAL-INT-')
  const citationId = !isInterview ? card.kb_citation_ids?.[0] : undefined
  const score = card.match_score?.total !== undefined ? Math.round(card.match_score.total * 100) / 100 : undefined
  return {
    id: card.id,
    kind,
    title: cleanRefText(card.title, 80) || KIND_LABELS[kind],
    tags,
    summary,
    points: points.length ? points : [summary],
    ...(citationId ? { citationId } : {}),
    source: isInterview ? 'interview' : 'brain',
    ...(score !== undefined ? { score } : {}),
  }
}

export function formatCitationReference(citation: CitationItem, steps?: string[]): AnswerReferenceItem | null {
  if (citation.visibility !== 'public') return null
  const kind = citation.kind
  const locatorTags = (citation.locator ?? '').split(/[·/]/u).map(s => cleanRefText(s, 28)).filter(Boolean)
  const tags = [...new Set([KIND_LABELS[kind], ...locatorTags])].slice(0, 5)
  const points = steps?.length
    ? [...new Set(steps.map(s => cleanRefText(s, 140)).filter(p => p.length >= 3))].slice(0, 4)
    : splitPoints(citation.snippet ?? citation.title, 4)
  const summary = shortSummary(points[0] ?? citation.snippet ?? citation.title, 120)
  return {
    kind,
    title: cleanRefText(citation.title, 80) || KIND_LABELS[kind],
    tags,
    summary,
    points: points.length ? points : [summary],
    citationId: citation.citationId,
    source: 'knowledge',
  }
}

export function mergeAnswerReferences(
  items: Array<AnswerReferenceItem | null | undefined>,
  limit = 6,
): AnswerReferenceItem[] {
  const result: AnswerReferenceItem[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || !item.summary.trim()) continue
    const key = item.id || item.citationId || `${item.title}:${item.summary}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
    if (result.length >= limit) break
  }
  return result
}

export function collectAdminReferences(params: {
  citations?: CitationItem[]
  cards?: BrainCard[]
  stepsByCitation?: Map<string, string[] | undefined>
  cardSteps?: string[]
  limit?: number
}): AnswerReferenceItem[] {
  const cRefs = (params.citations ?? []).map(c => formatCitationReference(c, params.stepsByCitation?.get(c.citationId)))
  const kRefs = (params.cards ?? []).map(c => formatCardReference(c, c.card_type === 'case_summary' ? params.cardSteps : undefined))
  return mergeAnswerReferences([...cRefs, ...kRefs], params.limit ?? 6)
}

export function buildGroundedPublicRefs(params: {
  citations: CitationItem[]
  cards: BrainCard[]
  stepsByCitation: Map<string, string[] | undefined>
  provisional: string[]
}) {
  const citRefs = params.citations.map(c => {
    const structured = formatCitationReference(c, params.stepsByCitation.get(c.citationId))
    return { title: c.title, content: c.snippet ?? c.title, ...(structured ? { structured } : {}) }
  })
  const cardRefs = params.cards.flatMap(card => {
    const content = card.card_type === 'case_summary'
      ? (card.steps?.length ? card.steps.join(' ') : card.statement)
      : (card.statement || (card.steps ?? []).join(' '))
    const structured = formatCardReference(card)
    return content.trim() ? [{ title: card.title, content, ...(structured ? { structured } : {}) }] : []
  })
  return [...citRefs, ...cardRefs, ...params.provisional.map(line => ({ title: '待确认参考', content: line }))]
}
