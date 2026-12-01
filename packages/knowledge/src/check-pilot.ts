import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SearchConditions } from './contracts.js'
import { openDatabase } from './database.js'
import { KnowledgeService } from './service.js'

type PilotCase = {
  id: string
  query: string
  mode: 'evidence' | 'manual'
  conditions?: SearchConditions
  expectedCitationIds?: string[]
}

function parseCases(raw: string): PilotCase[] {
  const cases = JSON.parse(raw.replace(/^\uFEFF/, '')) as PilotCase[]
  if (!Array.isArray(cases) || !cases.some(item => item?.mode === 'evidence')) {
    throw new Error('验收文件需要至少一道依据验证题。')
  }
  const ids = new Set<string>()
  for (const item of cases) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)
      || typeof item.query !== 'string' || !item.query.trim()
      || (item.mode !== 'evidence' && item.mode !== 'manual')) {
      throw new Error('验收项需要唯一 ID、问题和有效的验证方式。')
    }
    if (item.expectedCitationIds !== undefined && (!Array.isArray(item.expectedCitationIds)
      || item.expectedCitationIds.some(id => typeof id !== 'string' || !id.trim()))) {
      throw new Error(`验收项 ${item.id} 的引用 ID 格式无效。`)
    }
    if (item.conditions && (
      (item.conditions.campus !== undefined && typeof item.conditions.campus !== 'string')
      || (item.conditions.format !== undefined && item.conditions.format !== 'online' && item.conditions.format !== 'offline')
    )) {
      throw new Error(`验收项 ${item.id} 的适用条件无效。`)
    }
    ids.add(item.id)
  }
  return cases
}

function main(args: string[]) {
  if (args.length !== 1 || !args[0]) throw new Error('用法：npm run knowledge:pilot-check -- <验收 JSON 路径>')
  const filename = resolve(process.env.INIT_CWD || process.cwd(), args[0])
  const cases = parseCases(readFileSync(filename, 'utf8'))
  const db = openDatabase()
  try {
    const service = new KnowledgeService(db)
    const viewer = { userId: 'pilot-check', role: 'employee' } as const
    db.exec('BEGIN')
    const checks = cases.map(({ id, query, conditions, expectedCitationIds = [], mode }) => {
      const result = service.retrieve({ viewer, query, conditions })
      const documents = result.documents.slice(0, 3)
      const candidates = documents.map(({ citationId, kind, version, locator }) => ({ citationId, kind, version, locator }))
      const base = { id, candidates, missingConditions: result.missingConditions }
      if (mode === 'manual') return { ...base, status: 'manual_review' as const }
      if (expectedCitationIds.length === 0) return { ...base, status: 'awaiting_sources' as const }

      const missingCitationIds = expectedCitationIds.filter(citationId =>
        !documents.some(hit => hit.citationId === citationId) || service.preview(viewer, citationId).status !== 'ok')
      return { ...base, status: missingCitationIds.length ? 'evidence_missing' as const : 'matched' as const, missingCitationIds }
    })
    db.exec('COMMIT')
    const evidenceReady = checks.every(check => check.status === 'matched' || check.status === 'manual_review')
    console.log(JSON.stringify({ evidenceReady, checks }, null, 2))
    if (!evidenceReady) process.exitCode = 1
  } finally {
    db.close()
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
