import type { DatabaseSync } from 'node:sqlite'
import type { KnowledgeRule, KnowledgeRuleConditions, KnowledgeService, KnowledgeStore } from '@leader/knowledge'
import type { KnowledgeConditions, KnowledgePort } from './port.js'

const RULE_KEYS = ['campus', 'format', 'courseType', 'learnerGroup', 'refundStage'] as const
const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase()

function ruleAllows(rule: KnowledgeRule | undefined, conditions: KnowledgeConditions): boolean {
  if (!rule) return true
  const check = (cond: KnowledgeRuleConditions) => {
    const missing: string[] = []
    for (const key of RULE_KEYS) {
      const allowed = cond[key]
      if (!allowed?.length) continue
      const actual = conditions[key]
      if (!actual?.trim()) missing.push(key)
      else if (!allowed.some(v => norm(v) === norm(actual))) return { disagreed: true, missing }
    }
    return { disagreed: false, missing }
  }
  const applied = check(rule.appliesWhen ?? {})
  if (applied.disagreed || applied.missing.length > 0) return false
  for (const exc of rule.exclusions ?? []) {
    const excluded = check(exc)
    if (!excluded.disagreed) return false
  }
  return true
}

/** Keep exact-ID currentness checks inside the live knowledge adapter. Historical preview is separate. */
export function createCitationAuthority(db: DatabaseSync, _store: KnowledgeStore, service: KnowledgeService):
  NonNullable<KnowledgePort['resolveForAnswer']> {
  const currentDoc = db.prepare(`SELECT 1 FROM knowledge_documents
    WHERE document_id = ? AND version = ? AND active = 1 AND published = 1 AND withdrawn = 0 AND status = 'reviewed'`)
  const existingCase = db.prepare(`SELECT 1 FROM knowledge_documents
    WHERE document_id = ? AND version = ? AND published = 1 AND withdrawn = 0 AND status = 'reviewed'`)
  const passageRule = db.prepare(`SELECT r.visibility, r.rule_json FROM knowledge_passage_rules r
    JOIN knowledge_passages p ON p.row_id = r.passage_row_id
    WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ?`)
  const published = db.prepare(`SELECT 1 FROM knowledge_memory_revisions m
    WHERE m.memory_id = ? AND m.revision = ? AND m.status = 'published' AND m.visibility = 'public'
      AND EXISTS (SELECT 1 FROM knowledge_memory_sources s WHERE s.revision_id = m.row_id)
      AND NOT EXISTS (
        SELECT 1 FROM knowledge_memory_sources s
        LEFT JOIN knowledge_passages p ON p.row_id = s.source_passage_id
        LEFT JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
        WHERE s.revision_id = m.row_id AND (d.document_id IS NULL OR d.withdrawn = 1
          OR d.status <> 'reviewed' OR d.published = 0 OR (d.kind = 'policy' AND d.active = 0))
      )`)
  return async (viewer, citationId, conditions, use = 'answer') => {
    const doc = /^document:([\w.-]+):([\w.-]+):(p[1-9]\d*)$/i.exec(citationId)
    const memory = /^memory:([a-f0-9-]+):([1-9]\d*)$/i.exec(citationId)
    if (!doc && (!memory || !published.get(memory[1]!, Number(memory[2])))) return null
    const result = service.preview(viewer.role === 'admin' ? { ...viewer, role: 'employee' } : viewer, citationId)
    if (result.status !== 'ok' || result.detail.visibility !== 'public') return null
    const { detail } = result
    const historicalCase = detail.kind === 'case' && use !== 'answer'
    if (doc && !(historicalCase ? existingCase : currentDoc).get(doc[1]!, doc[2]!)) return null
    if (doc && !historicalCase && use !== 'support') {
      const ruleRow = passageRule.get(doc[1]!, doc[2]!, doc[3]!) as { visibility?: string; rule_json?: string } | undefined
      if (ruleRow?.visibility === 'private') return null
      const rule = ruleRow?.rule_json ? JSON.parse(ruleRow.rule_json) as KnowledgeRule : undefined
      if (!ruleAllows(rule, conditions)) return null
      const { campus, format } = detail.scope ?? {}
      const strict = detail.kind === 'policy' || detail.kind === 'judgment'
      const ruleCampus = Boolean(rule?.appliesWhen?.campus?.length) && (!campus || campus.kind === 'unknown')
      const ruleFormat = Boolean(rule?.appliesWhen?.format?.length) && (!format || format === 'unknown')
      if (campus?.kind === 'specific' && (!conditions.campus || !campus.names.includes(conditions.campus))) return null
      if (!ruleCampus && strict && conditions.campus && campus?.kind !== 'specific' && campus?.kind !== 'all') return null
      if ((format === 'online' || format === 'offline') && conditions.format !== format) return null
      if (!ruleFormat && strict && conditions.format && (format === undefined || format === 'unknown')) return null
    }
    return {
      citationId: detail.citationId, title: detail.title, kind: detail.kind, visibility: 'public',
      locator: detail.locator, snippet: detail.text.slice(0, 480),
      ...(detail.version ? { version: detail.version } : {}),
      ...(detail.context ? { context: detail.context } : {}),
    }
  }
}
