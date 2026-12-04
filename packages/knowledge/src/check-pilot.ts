import { createHash } from 'node:crypto'
import { createReadStream, existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { KnowledgeSearchPurpose, SearchConditions } from './contracts.js'
import { openDatabase } from './database.js'
import { KnowledgeService } from './service.js'

type PilotCase = {
  id: string
  query: string
  mode: 'evidence' | 'manual'
  conditions?: SearchConditions
  purpose?: KnowledgeSearchPurpose
  scenario?: string
  task?: string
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
    if ((item.purpose !== undefined && !['policy', 'fact', 'case', 'mixed'].includes(item.purpose))
      || [item.scenario, item.task].some(value => value !== undefined && (typeof value !== 'string' || !value.trim()))) {
      throw new Error(`验收项 ${item.id} 的用途或场景无效。`)
    }
    if (item.conditions && (
      (item.conditions.campus !== undefined && typeof item.conditions.campus !== 'string')
      || (item.conditions.format !== undefined && item.conditions.format !== 'online' && item.conditions.format !== 'offline')
      || (item.conditions.refundStage !== undefined && !['before_start', 'after_start'].includes(item.conditions.refundStage))
      || [item.conditions.courseType, item.conditions.learnerGroup].some(value => value !== undefined && typeof value !== 'string')
    )) {
      throw new Error(`验收项 ${item.id} 的适用条件无效。`)
    }
    ids.add(item.id)
  }
  return cases
}

function checkDatabase(cases: PilotCase[], databasePath?: string) {
  const db = openDatabase(databasePath)
  try {
    const service = new KnowledgeService(db)
    const viewer = { userId: 'pilot-check', role: 'employee' } as const
    db.exec('BEGIN')
    const checks = cases.map(({ id, query, conditions, purpose, scenario, task, expectedCitationIds = [], mode }) => {
      const result = service.retrieve({ viewer, query, conditions, purpose, scenario, task })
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
    return { evidenceReady, checks }
  } finally {
    db.close()
  }
}

async function checkSnapshot(cases: PilotCase[], target: string, manifestSha256: string) {
  if (existsSync(target)) throw new Error('快照路径已存在，请指定新文件。')
  const stagingDirectory = mkdtempSync(join(dirname(target), '.pilot-'))
  const stagingPath = join(stagingDirectory, 'knowledge.sqlite')
  try {
    const source = openDatabase()
    try {
      source.prepare('VACUUM INTO ?').run(stagingPath)
    } finally {
      source.close()
    }

    // Verify the same copy that will go to the pilot, even if the source changes later.
    const report = checkDatabase(cases, stagingPath)
    if (!report.evidenceReady) return report

    const digest = createHash('sha256')
    for await (const chunk of createReadStream(stagingPath)) digest.update(chunk)
    linkSync(stagingPath, target)
    return {
      ...report,
      snapshot: { path: target, sha256: digest.digest('hex'), manifestSha256 },
    }
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true })
  }
}

async function main(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { snapshot: { type: 'string' } },
  })
  if (positionals.length !== 1 || !positionals[0] || values.snapshot === '') {
    throw new Error('用法：npm run knowledge:pilot-check -- <验收 JSON 路径> [--snapshot 新数据库路径]')
  }
  const workingDirectory = process.env.INIT_CWD || process.cwd()
  const manifest = readFileSync(resolve(workingDirectory, positionals[0]), 'utf8')
  const cases = parseCases(manifest)
  const report = values.snapshot
    ? await checkSnapshot(cases, resolve(workingDirectory, values.snapshot), createHash('sha256').update(manifest).digest('hex'))
    : checkDatabase(cases)
  console.log(JSON.stringify(report, null, 2))
  if (!report.evidenceReady) process.exitCode = 1
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
