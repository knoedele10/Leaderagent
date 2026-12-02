import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { KnowledgeService, KnowledgeStore, openDatabase } from '../src/index.js'

const script = fileURLToPath(new URL('../src/check-pilot.ts', import.meta.url))

test('pilot snapshot verifies and preserves the exact evidence copy without replacing existing files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'leader-pilot-test-'))
  const sourcePath = join(directory, 'current.sqlite')
  const targetPath = join(directory, 'pilot.sqlite')
  const manifestPath = join(directory, 'pilot.json')
  const reference = 'document:trial-fields:1:p1'
  const viewer = { userId: 'test-employee', role: 'employee' } as const
  const doc = `---
id: trial-fields
version: 1
title: 预约试听字段
source: 合成测试资料
status: reviewed
kind: policy
scope: {"campus":{"kind":"specific","names":["测试校区"]},"format":"online"}
---

## 预约试听字段

先核对测试场次和测试登记项。
`
  const caseSpec = {
    id: 'T01',
    query: '预约试听字段',
    mode: 'evidence',
    conditions: { campus: '测试校区', format: 'online' },
  }
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', script, manifestPath, '--snapshot', targetPath], {
    encoding: 'utf8',
    env: { ...process.env, KNOWLEDGE_DB_PATH: sourcePath },
  })

  try {
    const source = openDatabase(sourcePath)
    try {
      new KnowledgeStore(source).importMarkdown(doc)
    } finally {
      source.close()
    }

    writeFileSync(manifestPath, JSON.stringify([caseSpec]))
    const pending = run()
    assert.equal(pending.status, 1)
    assert.equal(JSON.parse(pending.stdout).checks[0].status, 'awaiting_sources')
    assert.equal(existsSync(targetPath), false)
    assert.ok(readdirSync(directory).every(name => !name.startsWith('.pilot-')))

    writeFileSync(manifestPath, JSON.stringify([{ ...caseSpec, expectedCitationIds: [reference] }]))
    const completed = run()
    assert.equal(completed.status, 0, completed.stderr)
    const { evidenceReady, snapshot } = JSON.parse(completed.stdout)
    assert.equal(evidenceReady, true)
    assert.equal(snapshot.sha256, createHash('sha256').update(readFileSync(targetPath)).digest('hex'))
    assert.equal(snapshot.manifestSha256, createHash('sha256').update(readFileSync(manifestPath)).digest('hex'))
    assert.equal(run().status, 1)
    assert.equal(snapshot.sha256, createHash('sha256').update(readFileSync(targetPath)).digest('hex'))

    const current = openDatabase(sourcePath)
    try {
      assert.equal(new KnowledgeStore(current).withdraw('trial-fields', '1'), true)
      assert.equal(new KnowledgeService(current).preview(viewer, reference).status, 'not_found')
    } finally {
      current.close()
    }
    const frozen = openDatabase(targetPath)
    try {
      assert.equal(new KnowledgeService(frozen).preview(viewer, reference).status, 'ok')
    } finally {
      frozen.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
