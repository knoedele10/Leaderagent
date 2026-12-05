import type { DatabaseSync } from 'node:sqlite'
import { documentCitation, documentCitationId, parseDocumentCitationId, parseMemoryCitationId } from './citations.js'
import type {
  KnowledgeCatalog,
  KnowledgeCitation,
  KnowledgeCondition,
  KnowledgeDocumentKind,
  KnowledgeEvidenceStatus,
  KnowledgePreview,
  KnowledgeRetrieveInput,
  KnowledgeRetrieveResult,
  KnowledgeRule,
  KnowledgeViewer,
  PublishMemoryInput,
  SaveMemoryDraftInput,
  SearchConditions,
  WithdrawMemoryInput,
} from './contracts.js'
import { isSearchablePassage, KnowledgeStore, type KnowledgePassage } from './knowledge.js'
import {
  isTrialBookingRequest,
  passageLooksLikeEnrollmentPayment,
  passageLooksLikeTrialBooking,
  preferTrialBookingItems,
  retrievalLimit,
  selectScopedMatches,
} from './retrieval.js'
import { checkRule, KnowledgeRuleStore, mayReadRule } from './rules.js'
import { SharedMemoryStore } from './shared-memory.js'

type Candidates = {
  hits: KnowledgeCitation[]
  missing: KnowledgeCondition[]
  conflict: boolean
  exclusions: { scope: number; condition: number; missing: number }
}

function evidenceStatus(hits: number, missingConditions: KnowledgeCondition[], conflict = false): KnowledgeEvidenceStatus {
  if (conflict) return { status: 'conflict' }
  if (missingConditions.length) return { status: 'missing_conditions', missingConditions }
  return { status: hits ? 'candidates' : 'no_match' }
}

function appliesToDocument(passage: KnowledgePassage, conditions: SearchConditions, rule?: KnowledgeRule) {
  const documentConditions = { ...conditions }
  if (rule?.appliesWhen?.campus && (!passage.scope?.campus || passage.scope.campus.kind === 'unknown')) {
    delete documentConditions.campus
  }
  if (rule?.appliesWhen?.format && (!passage.scope?.format || passage.scope.format === 'unknown')) {
    delete documentConditions.format
  }
  return selectScopedMatches([passage], documentConditions)
}

function preferTrialBookingPassages<T extends { passage: KnowledgePassage }>(rows: readonly T[]): T[] {
  if (rows.length <= 1) return [...rows]
  const signal = (passage: KnowledgePassage) => `${passage.documentId}\n${passage.title}\n${passage.text}`
  const booking = rows.filter(row => passageLooksLikeTrialBooking(signal(row.passage)))
  const withoutPayment = rows.filter(row => !passageLooksLikeEnrollmentPayment(signal(row.passage)))
  if (booking.length) {
    return [...booking, ...withoutPayment.filter(row => !booking.includes(row))]
  }
  return withoutPayment.length ? [...withoutPayment] : [...rows]
}

/** Role-aware entry point for the backend. Imports and sample inspection use KnowledgeStore. */
export class KnowledgeService {
  private readonly documents: KnowledgeStore
  private readonly rules: KnowledgeRuleStore
  private readonly memories: SharedMemoryStore

  constructor(db: DatabaseSync) {
    this.documents = new KnowledgeStore(db)
    this.rules = new KnowledgeRuleStore(db)
    this.memories = new SharedMemoryStore(db)
  }

  retrieve(input: KnowledgeRetrieveInput): KnowledgeRetrieveResult {
    const { viewer, purpose } = input
    const conditions = { ...input.conditions, campus: input.conditions?.campus?.trim() || undefined }
    const request = { ...input, conditions }
    if (!purpose) {
      const documents = this.candidates(request)
      const memories = this.memories.search(viewer, request.query, conditions)
      return {
        documents: documents.hits,
        memories: memories.hits,
        matchStatus: documents.hits.length || memories.hits.length ? 'candidates' : 'no_match',
        missingConditions: [...new Set([...documents.missing, ...memories.missingConditions])],
        ...(documents.conflict ?{ conflictDetected: true, conflictSummary: '现行条款在当前条件下存在不同办理口径。' } : {}),
      }
    }

    const policies = purpose === 'policy' || purpose === 'mixed' ? this.candidates(request, 'policy') : undefined
    const facts = purpose === 'fact' || purpose === 'mixed' ? this.candidates(request, 'fact') : undefined
    const cases = purpose === 'case' || purpose === 'mixed' ? this.candidates(request, 'case') : undefined
    const sharedCaseSlots = retrievalLimit - (cases?.hits.length ?? 0)
    const sharedCases = cases && sharedCaseSlots > 0
      ? this.memories.search(viewer, request.query, conditions, 'case')
      : undefined
    const combined = [...(policies?.hits ?? []), ...(facts?.hits ?? []), ...(cases?.hits ?? [])]
    const documents = isTrialBookingRequest(request.scenario, request.task)
      ? preferTrialBookingItems(combined)
      : combined
    const exclusions = { scope: 0, condition: 0, missing: 0 }
    for (const group of [policies, facts, cases]) {
      if (!group) continue
      exclusions.scope += group.exclusions.scope
      exclusions.condition += group.exclusions.condition
      exclusions.missing += group.exclusions.missing
    }
    const memories = sharedCases?.hits.slice(0, sharedCaseSlots) ?? []

    const evidence: NonNullable<KnowledgeRetrieveResult['evidence']> = {}
    if (policies) evidence.policy = evidenceStatus(policies.hits.length, policies.missing, policies.conflict)
    if (facts && (purpose === 'fact' || facts.hits.length || facts.missing.length)) {
      evidence.fact = evidenceStatus(facts.hits.length, facts.missing)
    }
    if (cases) {
      const count = cases.hits.length + memories.length
      const missing = count ? [] : [...new Set([...cases.missing, ...(sharedCases?.missingConditions ?? [])])]
      evidence.case = evidenceStatus(count, missing)
    }
    const missingConditions = Object.values(evidence).flatMap(result =>
      result.status === 'missing_conditions' ? result.missingConditions : [])
    return {
      documents,
      memories,
      matchStatus: documents.length || memories.length ? 'candidates' : 'no_match',
      missingConditions: [...new Set(missingConditions)],
      evidence,
      diagnostics: { exclusions },
      ...(policies?.conflict ? { conflictDetected: true, conflictSummary: '现行条款在当前条件下存在不同办理口径。' } : {}),
    }
  }

  private *reviewedPassages(request: KnowledgeRetrieveInput, kind?: KnowledgeDocumentKind) {
    const { viewer, scenario, task, conditions = {}, query } = request
    const structured = scenario && task ? this.rules.active(undefined, scenario, task, kind) : []
    if (structured.length) {
      for (const rule of structured) {
        if (!mayReadRule(rule, viewer)) continue
        const passage = this.documents.preview(...parseDocumentCitationId(rule.citationId)!)
        if (passage) yield { passage, rule }
      }
      return
    }

    const rows: Array<{ passage: KnowledgePassage; rule: KnowledgeRule | undefined }> = []
    for (const passage of this.documents.reviewedCandidates(query, conditions, kind)) {
      const rule = this.rules.find(documentCitationId(passage.documentId, passage.version, passage.passageId))
      if (!mayReadRule(rule, viewer)) continue
      if (rule && ((scenario && rule.scenario !== scenario) || (task && rule.task && rule.task !== task))) continue
      rows.push({ passage, rule })
    }
    const ordered = isTrialBookingRequest(scenario, task) ? preferTrialBookingPassages(rows) : rows
    yield* ordered
  }

  private candidates(request: KnowledgeRetrieveInput, kind?: KnowledgeDocumentKind): Candidates {
    const conditions = request.conditions ?? {}
    const hits: KnowledgeCitation[] = []
    const missing = new Set<KnowledgeCondition>()
    const required = new Set<KnowledgeCondition>()
    const outcomes = new Map<string, string>()
    const exclusions = { scope: 0, condition: 0, missing: 0 }
    let conflict = false
    for (const { passage, rule } of this.reviewedPassages(request, kind)) {
      const scope = appliesToDocument(passage, conditions, rule)
      if (!scope.hits.length && !scope.missingConditions.length) {
        exclusions.scope += 1
        continue
      }
      const ruleMissing = rule ? checkRule(rule, conditions) : []
      if (ruleMissing === false) {
        exclusions.condition += 1
        continue
      }
      const absent = [...scope.missingConditions, ...ruleMissing]
      if (absent.length) {
        exclusions.missing += 1
        for (const key of absent) {
          missing.add(key)
          if (rule && (kind === 'policy' || passage.kind === 'policy')) required.add(key)
        }
        continue
      }
      if (rule?.decision) {
        const { key, outcome } = rule.decision
        const decisionId = JSON.stringify([rule.scenario, rule.task ?? request.task, key])
        const prior = outcomes.get(decisionId)
        if (prior !== undefined && prior !== outcome) conflict = true
        outcomes.set(decisionId, outcome)
      }
      if (hits.length < retrievalLimit) hits.push(this.toCitation(passage, rule))
    }
    if (conflict || required.size) return { hits: [], missing: [...required], conflict, exclusions }
    return { hits, missing: hits.length ? [] : [...missing], conflict: false, exclusions }
  }

  private toCitation(passage: KnowledgePassage, rule?: KnowledgeRule) {
    const citation = documentCitation(passage, rule?.visibility)
    if (citation.context && citation.visibility === 'public'
      && this.rules.hasPrivateRules(passage.documentId, passage.version)) {
      delete citation.context
    }
    return citation
  }

  preview(viewer: KnowledgeViewer, citationId: string): KnowledgePreview {
    const document = parseDocumentCitationId(citationId)
    if (document) {
      const passage = this.documents.preview(...document)
      if (passage?.status !== 'reviewed' || !isSearchablePassage(passage.text)) return { status: 'not_found' }
      const rule = this.rules.find(citationId)
      if (!mayReadRule(rule, viewer)) return { status: 'forbidden' }
      return { status: 'ok', detail: this.toCitation(passage, rule) }
    }
    const memory = parseMemoryCitationId(citationId)
    if (memory) return this.memories.preview(viewer, ...memory)
    return { status: 'not_found' }
  }

  catalog(viewer: KnowledgeViewer): KnowledgeCatalog {
    const permitted = viewer.role === 'employee' ? this.rules.publicDocuments() : undefined
    const documents = this.documents.listPublishedDocuments()
      .filter(document => !permitted || permitted.has(document.documentId))
    const scenarios: KnowledgeCatalog['scenarios'] = []
    for (const rule of this.rules.active(viewer)) {
      const passage = this.documents.preview(...parseDocumentCitationId(rule.citationId)!)
      if (!passage) continue
      const relevantConditions = [
        ...(passage.scope?.campus?.kind === 'specific' ? ['campus' as const] : []),
        ...(passage.scope?.format === 'online' || passage.scope?.format === 'offline' ? ['format' as const] : []),
        ...Object.keys(rule.appliesWhen ?? {}) as KnowledgeCondition[],
        ...(rule.exclusions ?? []).flatMap(group => Object.keys(group) as KnowledgeCondition[]),
      ]
      scenarios.push({
        scenario: rule.scenario,
        ...(rule.task ? { task: rule.task } : {}),
        ...(passage.category ? { category: passage.category } : {}),
        citationId: rule.citationId,
        title: passage.title,
        locator: passage.section,
        requiredConditions: [...new Set(relevantConditions)],
        ...(rule.appliesWhen ? { appliesWhen: rule.appliesWhen } : {}),
        ...(rule.exclusions?.length ? { exclusions: rule.exclusions } : {}),
      })
    }
    return { documents, scenarios }
  }

  readiness() {
    return this.documents.readiness()
  }

  stageRules(input: unknown) {
    return this.rules.stage(input)
  }

  saveMemoryDraft(input: SaveMemoryDraftInput) {
    return this.memories.saveMemoryDraft(input)
  }

  publishMemory(input: PublishMemoryInput) {
    return this.memories.publishMemory(input)
  }

  withdrawMemory(input: WithdrawMemoryInput) {
    return this.memories.withdrawMemory(input)
  }
}
