import type { DatabaseSync } from 'node:sqlite'
import { parseDocumentCitationId } from './citations.js'
import type {
  KnowledgeCondition,
  KnowledgeDocumentKind,
  KnowledgeRule,
  KnowledgeRuleConditions,
  KnowledgeViewer,
  SearchConditions,
} from './contracts.js'
import { isSearchablePassage } from './knowledge.js'

const conditionKeys = new Set<KnowledgeCondition>(['campus', 'format', 'courseType', 'learnerGroup', 'refundStage'])
const stableKey = /^[a-z][a-z0-9_-]{0,79}$/

function asRecord(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('规则对象含未知字段或格式无效。')
  }
  return value as Record<string, unknown>
}

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
}

function checkKey(value: unknown): string {
  if (typeof value !== 'string' || !stableKey.test(value)) {
    throw new Error('场景、事项和决定标识须使用小写字母、数字、下划线或连字符。')
  }
  return value
}

function decodeConditions(value: unknown): KnowledgeRuleConditions {
  const fields = asRecord(value, [...conditionKeys])
  const result: KnowledgeRuleConditions = {}
  for (const condition of conditionKeys) {
    if (!Object.hasOwn(fields, condition)) continue
    const values = fields[condition]
    if (!Array.isArray(values) || values.length === 0
      || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 120)) {
      throw new Error(`条件 ${condition} 须提供非空值列表。`)
    }
    const normalized = [...new Set((values as string[]).map(normalize))].sort()
    const allowed = condition === 'format' ? ['online', 'offline']
      : condition === 'refundStage' ? ['before_start', 'after_start'] : undefined
    if (allowed && normalized.some(item => !allowed.includes(item))) {
      throw new Error(`条件 ${condition} 含不支持的值。`)
    }
    result[condition] = normalized
  }
  return result
}

function decodeRule(input: unknown): KnowledgeRule {
  const raw = asRecord(input, ['citationId', 'scenario', 'task', 'appliesWhen', 'exclusions', 'decision', 'visibility'])
  const { citationId, visibility } = raw
  if (typeof citationId !== 'string' || !parseDocumentCitationId(citationId)) {
    throw new Error('规则须指定 document:资料ID:版本:段落ID。')
  }
  if (visibility !== undefined && visibility !== 'public' && visibility !== 'private') {
    throw new Error('规则的 visibility 须为 public 或 private。')
  }
  const rule: KnowledgeRule = { citationId, scenario: checkKey(raw.scenario), visibility: visibility ?? 'public' }
  if (raw.task !== undefined) rule.task = checkKey(raw.task)
  if (raw.appliesWhen !== undefined) rule.appliesWhen = decodeConditions(raw.appliesWhen)
  if (raw.exclusions !== undefined) {
    if (!Array.isArray(raw.exclusions)) throw new Error('例外须为条件对象列表。')
    rule.exclusions = raw.exclusions.map(decodeConditions)
    if (rule.exclusions.some(exclusion => Object.keys(exclusion).length === 0)) {
      throw new Error('每条例外至少须有一个条件。')
    }
  }
  if (raw.decision !== undefined) {
    const decision = asRecord(raw.decision, ['key', 'outcome'])
    rule.decision = { key: checkKey(decision.key), outcome: checkKey(decision.outcome) }
  }
  return rule
}

function checkConditions(applicable: KnowledgeRuleConditions, conditions: SearchConditions) {
  const missing: KnowledgeCondition[] = []
  for (const key of conditionKeys) {
    const expected = applicable[key]
    if (!expected) continue
    const actual = conditions[key]
    if (!actual?.trim()) missing.push(key)
    else if (!expected.includes(normalize(actual))) return { failed: true, missing: [] }
  }
  return { failed: false, missing }
}

export function checkRule(rule: KnowledgeRule, conditions: SearchConditions): KnowledgeCondition[] | false {
  const included = checkConditions(rule.appliesWhen ?? {}, conditions)
  if (included.failed) return false
  const missing = new Set(included.missing)
  for (const exclusion of rule.exclusions ?? []) {
    const excluded = checkConditions(exclusion, conditions)
    if (excluded.failed) continue
    if (!excluded.missing.length) return false
    for (const key of excluded.missing) missing.add(key)
  }
  return [...missing]
}

export function mayReadRule(rule: KnowledgeRule | undefined, viewer: KnowledgeViewer) {
  return rule?.visibility !== 'private' || viewer.role === 'leader' || viewer.role === 'admin'
}

const activeRuleQuery = `
  SELECT r.rule_json AS ruleJson
  FROM knowledge_passage_rules r
  JOIN knowledge_passages p ON p.row_id = r.passage_row_id
  JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
  WHERE d.active = 1 AND d.withdrawn = 0 AND d.status = 'reviewed' AND d.published = 1
`

export class KnowledgeRuleStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_passage_rules (
        passage_row_id INTEGER PRIMARY KEY REFERENCES knowledge_passages(row_id),
        scenario TEXT NOT NULL,
        task TEXT,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
        rule_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS knowledge_rules_scenario_task ON knowledge_passage_rules (scenario, task);
    `)
  }

  stage(input: unknown) {
    if (!Array.isArray(input) || input.length === 0) throw new Error('规则文件须是非空数组。')
    const rules = input.map(decodeRule)
    const ids = new Set(rules.map(rule => rule.citationId))
    if (ids.size !== rules.length) throw new Error('同一批不能重复声明同一个原文段落。')

    const source = this.db.prepare(`
      SELECT p.row_id, p.text, d.status, d.kind, d.published, d.withdrawn, r.rule_json
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      LEFT JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ?
    `)
    const insert = this.db.prepare(`
      INSERT INTO knowledge_passage_rules (passage_row_id, scenario, task, visibility, rule_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (passage_row_id) DO UPDATE SET
        scenario = excluded.scenario, task = excluded.task, visibility = excluded.visibility, rule_json = excluded.rule_json
    `)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let staged = 0
      for (const rule of rules) {
        const reference = parseDocumentCitationId(rule.citationId)!
        const existing = source.get(...reference)
        if (existing?.status !== 'reviewed' || existing?.withdrawn !== 0 || !isSearchablePassage(existing.text as string)) {
          throw new Error(`${rule.citationId} 需要未撤回且已核对的原文版本。`)
        }
        if (rule.decision && existing.kind !== 'policy') {
          throw new Error(`${rule.citationId} 只有制度条款可以声明办理决定。`)
        }
        const json = JSON.stringify(rule)
        if (existing.rule_json === json) continue
        if (existing.published !== 0) {
          throw new Error(`${rule.citationId} 已发布，请在新版本中变更规则。`)
        }
        insert.run(existing.row_id as number, rule.scenario, rule.task ?? null, rule.visibility ?? 'public', json)
        staged += 1
      }
      this.db.exec('COMMIT')
      return { staged }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  find(citationId: string): KnowledgeRule | undefined {
    const reference = parseDocumentCitationId(citationId)
    if (!reference) return undefined
    const result = this.db.prepare(`
      SELECT rule_json AS ruleJson
      FROM knowledge_passage_rules r JOIN knowledge_passages p ON p.row_id = r.passage_row_id
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ?
    `).get(...reference)
    return result ? JSON.parse(result.ruleJson as string) as KnowledgeRule : undefined
  }

  active(viewer: KnowledgeViewer | undefined, scenario?: string, task?: string, kind?: KnowledgeDocumentKind) {
    const results = this.db.prepare(`
      ${activeRuleQuery}
        AND (? IS NULL OR r.scenario = ?)
        AND (? IS NULL OR r.task IS NULL OR r.task = ?)
        AND (? IS NULL OR COALESCE(d.kind, 'fact') = ?)
        AND (? <> 'employee' OR r.visibility = 'public')
      ORDER BY r.scenario, r.task, p.document_id, p.passage_id
    `).all(scenario ?? null, scenario ?? null, task ?? null, task ?? null, kind ?? null, kind ?? null, viewer?.role ?? '')
    return results.map(({ ruleJson }) => JSON.parse(ruleJson as string) as KnowledgeRule)
  }

  hasPrivateRules(documentId: string, version: string) {
    return Boolean(this.db.prepare(`
      SELECT 1
      FROM knowledge_passages p JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id
      WHERE p.document_id = ? AND p.version = ? AND r.visibility = 'private'
      LIMIT 1
    `).get(documentId, version))
  }

  publicDocuments() {
    return new Set(this.db.prepare(`
      SELECT DISTINCT p.document_id AS id
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      JOIN knowledge_search ON knowledge_search.rowid = p.row_id
      LEFT JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id
      WHERE d.active = 1 AND d.withdrawn = 0 AND d.status = 'reviewed' AND d.published = 1
        AND COALESCE(r.visibility, 'public') = 'public'
    `).all().map(({ id }) => id as string))
  }
}
