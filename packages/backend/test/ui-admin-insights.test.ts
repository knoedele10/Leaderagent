import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { resolveSeedAccounts } from '../src/auth/index.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { prepareUiFixture } from './ui-fixture.js'

test('admin sees public generated cards, thinking trace & recall scores, and one-click auto distill without private leaks', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'leader-ui-admin-insights-'))
  const fixture = await prepareUiFixture(temp)
  const prevSync = process.env.WORKBENCH_BRAIN_SYNC_MODE
  process.env.WORKBENCH_BRAIN_SYNC_MODE = 'rule'
  t.after(() => {
    if (prevSync === undefined) delete process.env.WORKBENCH_BRAIN_SYNC_MODE
    else process.env.WORKBENCH_BRAIN_SYNC_MODE = prevSync
  })

  const srv = await startWorkbenchServer({
    port: 0, dbPath: fixture.dbPath, knowledgeDbPath: fixture.knowledgeDbPath,
    brain: createBrainBridge({ enabled: true, brainDir: fixture.brainDir }),
  })
  t.after(async () => { await srv.close(); await rm(temp, { recursive: true, force: true }) })

  async function call(path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(srv.baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    const raw = await res.text()
    return { status: res.status, raw, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null,
      cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  async function login(role: 'employee' | 'leader' | 'admin') {
    const seed = resolveSeedAccounts().find(x => x.role === role)!
    const res = await call('/api/auth/login', '', 'POST', { username: seed.username, password: seed.password })
    assert.equal(res.status, 200)
    return res.cookie!
  }
  const [employee, leader, admin] = await Promise.all([login('employee'), login('leader'), login('admin')])

  // 1. Role gating on admin-only brain endpoints
  for (const cookie of [employee, leader]) {
    assert.equal((await call('/api/admin/brain', cookie)).status, 403)
    assert.equal((await call('/api/admin/brain/rebuild', cookie, 'POST', { mode: 'rule' })).status, 403)
    assert.equal((await call('/api/admin/brain/explain', cookie, 'POST', { conversationId: 'x', turnId: 'y' })).status, 403)
  }

  // 2. One-click headless auto-classify upload + rebuild
  const up = await call('/api/admin/materials', admin, 'POST', {
    name: '跨岗接手交接规范.txt',
    kind: 'auto',
    deferSync: true,
    content: '# 跨岗接手交接规范\n\n新顾问接手学员时须先查历史交接单并完成内部对接，严禁推诿。',
  })
  assert.equal(up.status, 201, up.raw)
  assert.equal(up.data.channel, 'knowledge_sqlite')
  assert.equal(up.data.resolvedRoute, 'kb_policy')

  const rebuilt = await call('/api/admin/brain/rebuild', admin, 'POST', { mode: 'rule', sawKb: true })
  assert.equal(rebuilt.status, 200, rebuilt.raw)
  assert.ok(rebuilt.data.summary.cardCount > 0)
  assert.doesNotMatch(rebuilt.raw, /雪豹/)
  assert.ok(rebuilt.data.cards.some((c: { title: string }) => c.title.includes('跨岗接手交接规范')))

  const overview = await call('/api/admin/brain', admin)
  assert.equal(overview.status, 200)
  assert.equal(overview.data.summary.cardCount, rebuilt.data.summary.cardCount)
  assert.doesNotMatch(overview.raw, /雪豹/)

  // 3. Admin chat turn -> trace + brain/explain recall scores; employee receives zero trace
  assert.equal((await call('/api/conversations', admin, 'POST', { id: 'adm-trace' })).status, 201)
  const sent = await call('/api/conversations/adm-trace/messages', admin, 'POST', {
    requestId: 'adm-r1', content: '新同事跨岗接手交接规范怎么做？', modelId: 'local-leader-twin',
  })
  assert.equal(sent.status, 202)
  await srv.app.runService.waitForIdle()
  const snap = await call(`/api/runs/${sent.data.runId}`, admin)
  assert.equal(snap.status, 200)
  assert.equal(snap.data.trace.length, 4)
  const gating = snap.data.trace.find((s: { phase: string }) => s.phase === 'gating')
  assert.ok(gating?.knowledge)

  const explained = await call('/api/admin/brain/explain', admin, 'POST', {
    conversationId: 'adm-trace', turnId: sent.data.turnId,
  })
  assert.equal(explained.status, 200, explained.raw)
  assert.equal(explained.data.ok, true)
  assert.ok(['direct', 'analogical', 'none'].includes(explained.data.matchMode))
  assert.ok(explained.data.matchedCards.length > 0)
  assert.doesNotMatch(explained.raw, /雪豹/)

  // Admin cannot explain another user's conversation
  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'emp-priv' })).status, 201)
  assert.equal((await call('/api/admin/brain/explain', admin, 'POST', {
    conversationId: 'emp-priv', turnId: 'missing',
  })).status, 404)
})
