import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge, type BrainBridge } from '../src/brain-bridge/index.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'

async function fixture(t: TestContext, wrap: (bridge: BrainBridge) => BrainBridge = bridge => bridge) {
  const root = await mkdtemp(join(tmpdir(), 'leader-stage3-'))
  const brain = createBrainBridge({ enabled: true, brainDir: join(root, 'brain') })
  const srv = await startWorkbenchServer({ port: 0, dbPath: join(root, 'test.sqlite'), brain: wrap(brain),
    knowledge: { ...createMockKnowledgePort(), async retrieve() { return { citations: [], missingConditions: [] } } } })
  t.after(async () => { await srv.close(); await rm(root, { recursive: true, force: true }) })
  async function call(path: string, cookie: string, method = 'GET', data?: unknown) {
    const form = data instanceof FormData
    const response = await fetch(srv.baseUrl + path, { method, headers: { Cookie: cookie,
      ...(data !== undefined && !form ? { 'Content-Type': 'application/json' } : {}) },
      body: data === undefined ? undefined : form ? data : JSON.stringify(data) })
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] }
  }
  const login = async (username: string, password: string) => {
    const reply = await call('/api/auth/login', '', 'POST', { username, password })
    assert.equal(reply.status, 200)
    assert.ok(reply.cookie)
    return reply.cookie
  }
  const [employee, leader, admin] = await Promise.all([
    login('employee', 'Employee@123456'), login('leader', 'Leader@123456'), login('admin', 'Admin@123456'),
  ])
  async function ask(id: string, text: string) {
    assert.equal((await call('/api/conversations', employee, 'POST', { id })).status, 201)
    const run = await call(`/api/conversations/${id}/messages`, employee, 'POST', { requestId: `q-${id}`, content: text })
    assert.equal(run.status, 202)
    for (let i = 0; i < 100; i++) {
      const snapshot = await call(`/api/runs/${run.body.runId}`, employee)
      if (snapshot.body.status !== 'running') {
        assert.equal(snapshot.body.status, 'completed', JSON.stringify(snapshot.body))
        return snapshot.body
      }
      await sleep(60)
    }
    throw new Error('Run failed to finish')
  }
  return { call, ask, employee, leader, admin, brain, srv }
}

test('real review correction waits for a conflict decision before changing the next answer', async t => {
  const { call, ask, employee, leader, admin, brain } = await fixture(t)
  assert.equal((await brain.compile()).ok, true)
  const text = '家长抱怨交接时重复询问，交接先核对轮值负责人吗？'
  for (const [path, cookie] of [['/api/review/queue', employee], ['/api/review/whispers', admin],
    ['/api/admin/users', leader]]) assert.equal((await call(path!, cookie!)).status, 403)
  async function correct(id: string, statement: string) {
    const run = await ask(id, text)
    assert.equal((await call(`/api/answers/${run.answer.id}/feedback`, employee, 'POST', { reason: '口径待确认' })).status, 200)
    const post = { action: 'correct', correctedConclusion: statement }
    const path = `/api/review/queue/${run.answer.id}`
    const fixed = await call(path, leader, 'POST', post)
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body))
    assert.equal((await call(path, leader, 'POST', post)).body.status, fixed.body.status)
    return fixed.body
  }
  assert.equal((await correct('review-1', '交接先核对轮值负责人')).status, 'corrected')
  const second = await correct('review-2', '交接时不要先核对轮值负责人')
  assert.equal(second.status, 'pending')
  assert.doesNotMatch((await ask('review-before', text)).text, /不要先核对轮值负责人/)
  const whispers = await call('/api/review/whispers', leader)
  assert.equal(whispers.body.items.length, 1)
  const { id } = whispers.body.items[0]
  const approved = await call(`/api/review/whispers/${id}`, leader, 'POST', { action: 'confirm' })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'answered')
  assert.match((await ask('review-after', text)).text, /不要先核对轮值负责人/)
  const queue = await call('/api/review/queue', leader)
  assert.equal(queue.body.items.find((item: { id: string }) => item.id === second.id).status, 'corrected')
})

test('whisper recovery survives a saved decision; a private amendment stays private', async t => {
  let hideFirstDecision = true, failReceipt = true, hideEmptyAmendment = true
  const { call, brain, leader, employee } = await fixture(t, real => ({ ...real,
    async receipt(input) {
      if (input.whisperId && failReceipt) { failReceipt = false; return { ok: false, reason: 'timeout' } }
      return real.receipt(input)
    },
    async ingest(input) {
      const result = await real.ingest(input)
      if (hideEmptyAmendment && input.kind === 'correction' && result.ok && !result.value.card_ids.length) {
        hideEmptyAmendment = false
        return { ok: false, reason: 'timeout' } // Interrupted after the durable zero-card receipt.
      }
      return result
    },
    async resolveWhisper(input) {
      const result = await real.resolveWhisper(input)
      if (hideFirstDecision && result.ok) {
        hideFirstDecision = false
        return { ok: false, reason: 'timeout' }
      }
      return result
    },
  }))
  const seeded = await brain.ingest({ kind: 'interview', sourceId: 'private-meeting', leaderId: 'seed_leader_01',
    text: '以后交接先核对内部记录。' })
  assert.ok(seeded.ok)
  const [id] = seeded.value.whisper_ids
  assert.ok(id)
  const reviewPath = `/api/review/whispers/${id}`
  const amendment = { action: 'amend', answerText: '交接先查雪豹暗号记录。' }
  assert.equal((await call(reviewPath, leader, 'POST', { action: 'amend', answerText: '不要预占这次尝试' })).status, 503)
  assert.equal((await call(reviewPath, leader, 'POST', { action: 'amend', answerText: '。' })).status, 503)
  assert.equal((await call(reviewPath, leader, 'POST', { action: 'later' })).body.status, 'deferred')
  assert.equal((await call(reviewPath, leader, 'POST', amendment)).status, 503)
  assert.equal((await call('/api/review/whispers', employee)).status, 403)
  assert.ok((await call('/api/review/whispers', leader)).body.items.some((item: { id: string }) => item.id === id))
  assert.equal((await call(reviewPath, leader, 'POST', { ...amendment, answerText: '另一个内容' })).status, 409)
  assert.equal((await call(reviewPath, leader, 'POST', amendment)).body.status, 'answered')
  const pub = await brain.artifacts('employee', [])
  const priv = await brain.artifacts('leader', [])
  assert.ok(pub.ok && priv.ok)
  assert.doesNotMatch(pub.value.prompt, /雪豹暗号/)
  assert.match(priv.value.prompt, /雪豹暗号/)
})

test('zero-card queue corrections can be revised; notes and conditions are kept separately from the answer', async t => {
  const { ask, call, employee, leader, brain } = await fixture(t)
  const run = await ask('review-zero', '交接时怎么确认签收？')
  await call(`/api/answers/${run.answer.id}/feedback`, employee, 'POST', { reason: '需要补条件' })
  const path = `/api/review/queue/${run.answer.id}`
  const zero = await call(path, leader, 'POST', { action: 'correct', correctedConclusion: '。' })
  assert.equal(zero.status, 409)
  const submitted = await call(path, leader, 'POST', { action: 'correct', correctedConclusion: '先核对交接签收清单。',
    rationale: '参考原表，手机号 13800138000 不进入公开答复。',
    conditionsNote: '线上；已经开课，课程类型：暑期班，学员类型：新生。',
  })
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body))
  const ledger = JSON.parse(await readFile(join(brain.brainDir!, 'state', 'brain.json'), 'utf8'))
  const entry = Object.values(ledger.managed).find((v: any) => v.card?.statement.includes('交接签收清单')) as any
  assert.deepEqual(entry.card.conditions, { format: 'online', courseType: '暑期班', learnerGroup: '新生' })
  assert.ok(!entry.card.decisive_conditions.includes('refundStage'))
  assert.match(entry.card.boundary_note, /已经开课/)
  assert.doesNotMatch(entry.card.statement, /参考原表/)
  assert.match(entry.provenance[0].rationale, /手机已脱敏/)
  assert.match(entry.provenance[0].conditions_note, /已经开课/)
})

test('admin handles multipart, cannot attest leader identity, and resets credentials with revocation', async t => {
  const { call, employee, admin } = await fixture(t)
  for (const [name, content] of [['fake.pdf', '文字'], ['binary.txt', '\u0000binary']]) {
    assert.equal((await call('/api/admin/materials', admin, 'POST', { name, content, kind: 'auto' })).status, 400)
  }
  const form = new FormData()
  form.append('file', new Blob(['交接通常先确认岗位责任人。']), 'meeting.txt')
  form.append('kind', 'meeting')
  form.append('sourceId', 'meeting-1')
  const created = await call('/api/admin/materials', admin, 'POST', form)
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal(created.body.status, 'ready')
  assert.equal(created.body.content, undefined)
  const broken = await call('/api/admin/materials', admin, 'POST', { name: 'invalid-chat.txt',
    kind: 'chat_log', sourceId: 'retry-chat', content: '无角色标签的文本' })
  assert.equal(broken.body.status, 'failed')
  const retry = `/api/admin/materials/${broken.body.id}/retry`
  assert.equal((await call(retry, admin, 'POST')).status, 400)
  assert.equal((await call(retry, admin, 'POST', { entries: [{ speaker_role: 'user', text: '收到' }] })).body.status, 'ready')
  const fake = await call('/api/admin/materials', admin, 'POST', {
    name: 'bad.txt', kind: 'meeting', leaderId: 'seed_leader_01', content: '以后先走特批',
  })
  assert.equal(fake.status, 400)
  assert.equal((await call('/api/admin/users/seed_admin_01', admin, 'PATCH', { status: 'disabled' })).status, 400)
  assert.equal((await call('/api/admin/users/seed_employee_01/reset-password', admin, 'POST',
    { newPassword: 'temporary-test-secret' })).status, 200)
  assert.equal((await call('/api/auth/me', employee)).status, 401)
})
