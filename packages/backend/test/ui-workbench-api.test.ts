import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { resolveSeedAccounts } from '../src/auth/index.js'
import { prepareUiFixture, pilotQuestion, publicCite, privateCite } from './ui-fixture.js'

test('the /app APIs work end-to-end with three roles, scoped references, preferences and leader receipts', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'leader-ui-workbench-'))
  const fixture = await prepareUiFixture(temp)
  const overrides = { KNOWLEDGE_PILOT_MANIFEST: fixture.manifest, WORKBENCH_BRAIN_SYNC_MODE: 'rule' }
  const previous = Object.entries(overrides).map(([key, value]) => {
    const initial = process.env[key]; process.env[key] = value; return [key, initial] as const
  })
  t.after(() => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  const srv = await startWorkbenchServer({ port: 0, dbPath: fixture.dbPath, knowledgeDbPath: fixture.knowledgeDbPath,
    brain: createBrainBridge({ enabled: true, brainDir: fixture.brainDir }) })
  t.after(async () => { await srv.close(); await rm(temp, { recursive: true, force: true }) })
  async function call(path: string, cookie = '', method = 'GET', data?: unknown) {
    const form = data instanceof FormData
    const res = await fetch(srv.baseUrl + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}),
      ...(data !== undefined && !form ? { 'Content-Type': 'application/json' } : {}) },
      body: data === undefined ? undefined : form ? data : JSON.stringify(data) })
    const raw = await res.text()
    return { status: res.status, raw, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null,
      cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  assert.equal((await call('/app')).status, 200)
  assert.equal((await call('/api/ready')).status, 200)
  assert.equal((await call('/api/conversations')).status, 401)
  const registered = await call('/api/auth/register', '', 'POST', {
    username: 'ui-employee', password: 'Ui-fixture-pass#1', displayName: '<script>不是脚本</script>',
  })
  assert.equal(registered.status, 201)
  const employee = registered.cookie!
  async function login(role: 'leader' | 'admin') {
    const seed = resolveSeedAccounts().find(x => x.role === role)!
    const res = await call('/api/auth/login', '', 'POST', { username: seed.username, password: seed.password })
    assert.equal(res.status, 200); return res.cookie!
  }
  const leader = await login('leader'), admin = await login('admin')
  assert.equal((await call('/api/me/answer-preference', employee, 'PUT', { style:'brief' })).data.style, 'brief')
  assert.equal((await call('/api/me/answer-preference', employee)).data.style, 'brief')
  const catalog = await call('/api/knowledge/catalog', employee)
  assert.equal(catalog.status, 200)
  assert.ok(catalog.data.scenarios.some((x: { citationId: string }) => x.citationId === publicCite))
  assert.doesNotMatch(catalog.raw, /雪豹|:p2/)
  for (const cookie of [employee, admin]) assert.equal((await call('/api/citations/' + encodeURIComponent(privateCite), cookie)).status, 403)
  assert.equal((await call('/api/citations/' + encodeURIComponent(privateCite), leader)).status, 200)
  assert.equal((await call('/api/citations/missing-ui-reference', employee)).status, 404)
  assert.equal((await call('/api/review/queue', employee)).status, 403)
  assert.equal((await call('/api/admin/users', leader)).status, 403)
  async function chat(cookie: string, id: string, content: string) {
    assert.equal((await call('/api/conversations', cookie, 'POST', { id })).status, 201)
    const sent = await call('/api/conversations/' + id + '/messages', cookie, 'POST', {
      requestId: id, content, modelId: 'local-leader-twin',
    })
    assert.equal(sent.status, 202)
    const stream = await call('/api/runs/' + sent.data.runId + '/events', cookie)
    assert.equal(stream.status, 200)
    assert.match(stream.raw, /event: snapshot/)
    assert.match(stream.raw, /event: final/)
    const snap = await call('/api/runs/' + sent.data.runId, cookie)
    assert.equal(snap.data.status, 'completed')
    return { stream: stream.raw, ...snap.data }
  }
  const turn = await chat(employee, 'ui-employee-test', pilotQuestion)
  assert.doesNotMatch(turn.stream, /event: trace/)
  assert.equal(turn.trace.length, 0)
  assert.ok(turn.answer.citations.some((x: { citationId: string }) => x.citationId === publicCite))
  const adminTurn = await chat(admin, 'ui-admin-test', pilotQuestion)
  assert.ok(adminTurn.trace.length)
  const reason = '请复核此答复的适用范围。'
  const feedbackPath = '/api/answers/' + turn.answer.id + '/feedback'
  const submitted = await call(feedbackPath, employee, 'POST', { reason })
  assert.equal(submitted.status, 200)
  const updated = await call(feedbackPath, employee, 'POST', { reason: '已补充：开课前。' })
  assert.equal(updated.data.feedbackId, submitted.data.feedbackId)
  const queue = await call('/api/review/queue', leader)
  assert.ok(queue.data.items.some((x: { answerId: string }) => x.answerId === turn.answer.id))

  const base = '/api/knowledge/shared-memory'
  const body = { requestId: 'ui-rec-1', kind: 'case', visibility: 'private', title:'复盘经验',
    conclusion:'先核实开课状态和原付款凭证。', sourceCitationIds: [publicCite] }
  assert.equal((await call(base + '/drafts', admin, 'POST', body)).status, 403)
  const receipt = await call(base + '/drafts', leader, 'POST', body)
  assert.equal(receipt.status, 200, receipt.raw)
  const ref = base + '/' + encodeURIComponent(receipt.data.memoryId)
  const published = await call(ref + '/publish', leader, 'POST', { requestId:'ui-rec-2', revision: receipt.data.revision })
  assert.equal(published.data.status, 'published', published.raw)
  assert.equal((await call(ref + '/withdraw', leader, 'POST', { requestId:'ui-rec-3', expectedRevision: published.data.revision,
    reason:'隔离验收结束' })).data.status, 'withdrawn')
  const material = new FormData()
  material.append('kind', 'policy')
  material.append('file', new File(['---\nid: ui-upload\nversion: 1\ntitle: 隔离上传\nsource: 测试\nstatus: reviewed\nkind: policy\n---\n\n## 新规则\n\n仅测试数据。'], 'ui-upload.md'))
  const upload = await call('/api/admin/materials', admin, 'POST', material)
  assert.equal(upload.status, 201, upload.raw)
  assert.equal(upload.data.status, 'ready', upload.raw)
  assert.match((await call('/api/knowledge/catalog', employee)).raw, /隔离上传/)
})
