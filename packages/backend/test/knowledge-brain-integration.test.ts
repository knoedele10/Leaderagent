import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { KnowledgeService, openDatabase } from '@leader/knowledge'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'

const scopedPolicyMd = `---
id: trial-wuhan-offline
version: v1
title: 武汉校区线下试听改期规定
source: 教务运营手册
status: reviewed
kind: policy
scope: {"campus":{"kind":"specific","names":["武汉校区"]},"format":"offline"}
---

## 试听安排与改期

武汉校区线下试听课如需改期，须提前 24 小时在排课系统登记并由值班团队复核新时段，未核实前请勿口头确认。
`

const handoverCaseMd = `---
id: handover-pilot-v1
version: v1
title: 跨岗衔接档案规范
source: 运营复盘
status: reviewed
kind: case
---

## 交接前核对

新顾问承接学员时，须内部补全背景并完成工作交接，严禁推诿或遗漏历史信息。
`

test('connects @leader/knowledge SQLite, Python Brain, and Workbench HTTP end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'leader-kb-brain-'))
  const dbPath = join(root, 'workbench.sqlite')
  const knowledgeDbPath = join(root, 'knowledge.sqlite')
  const brainDir = join(root, 'brain')
  const oldSyncMode = process.env.WORKBENCH_BRAIN_SYNC_MODE
  process.env.WORKBENCH_BRAIN_SYNC_MODE = 'rule'

  const srv = await startWorkbenchServer({
    port: 0, dbPath, knowledgeDbPath, brain: createBrainBridge({ enabled: true, brainDir }),
  })
  t.after(async () => {
    if (oldSyncMode === undefined) delete process.env.WORKBENCH_BRAIN_SYNC_MODE
    else process.env.WORKBENCH_BRAIN_SYNC_MODE = oldSyncMode
    await srv.close()
    await rm(root, { recursive: true, force: true })
  })

  async function call(path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(srv.baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  const login = async (username: string, password: string) => {
    const res = await call('/api/auth/login', '', 'POST', { username, password })
    assert.equal(res.status, 200)
    return res.cookie!
  }
  const waitRun = async (runId: string, cookie: string) => {
    for (let i = 0; i < 120; i++) {
      const snap = await call(`/api/runs/${runId}`, cookie)
      if (snap.body.status !== 'running') {
        assert.equal(snap.body.status, 'completed', JSON.stringify(snap.body))
        return snap.body
      }
      await sleep(60)
    }
    throw new Error('Run timed out')
  }

  const health = await call('/api/health')
  assert.equal(health.status, 200)
  assert.deepEqual({ knowledgeMode: health.body.knowledgeMode, brainMode: health.body.brainMode },
    { knowledgeMode: 'service', brainMode: 'enabled' })

  const [admin, employee, leader] = await Promise.all([
    login('admin', 'Admin@123456'), login('employee', 'Employee@123456'), login('leader', 'Leader@123456'),
  ])

  for (const [name, kind, content] of [
    ['trial-wuhan.md', 'policy', scopedPolicyMd],
    ['handover-case.md', 'other', handoverCaseMd],
  ] as const) {
    const up = await call('/api/admin/materials', admin, 'POST', { name, kind, content })
    assert.equal(up.status, 201, JSON.stringify(up.body))
    assert.equal(up.body.status, 'ready')
  }
  const conflict = await call('/api/admin/materials', admin, 'POST', {
    name: 'bad.md', kind: 'policy', content: scopedPolicyMd.replace('24 小时', '12 小时'),
  })
  assert.equal(conflict.status, 400)

  const kb = openDatabase(knowledgeDbPath)
  let privateCite = ''
  try {
    const svc = new KnowledgeService(kb)
    const viewer = { userId: 'seed_leader_01', role: 'leader' as const }
    const draft = svc.saveMemoryDraft({
      actor: viewer, requestId: 'draft-1', kind: 'principle', title: '内部雪豹复核口令',
      conclusion: '交接复核先对雪豹暗号后再对外回访。', sourceCitationIds: ['document:handover-pilot-v1:v1:p1'],
      visibility: 'private',
    })
    const pub = svc.publishMemory({ actor: viewer, requestId: 'pub-1', memoryId: draft.memoryId, revision: draft.revision })
    privateCite = pub.citationId
  } finally {
    kb.close()
  }

  // 1. Scoped policy: asks clarifying questions first, then answers with real verified citation
  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'kb-policy' })).status, 201)
  const r1 = await call('/api/conversations/kb-policy/messages', employee, 'POST', {
    requestId: 'm1', content: '试听课时间冲突要改期，正式规定怎么办理？',
  })
  const s1 = await waitRun(r1.body.runId, employee)
  assert.equal(s1.answer.confidence, 'low')
  assert.ok(s1.answer.clarifications?.length)
  const r2 = await call('/api/conversations/kb-policy/messages', employee, 'POST', {
    requestId: 'm2', content: '武汉校区 线下试听',
  })
  const s2 = await waitRun(r2.body.runId, employee)
  assert.equal(s2.answer.confidence, 'high')
  assert.ok(s2.answer.citations.some((c: { citationId: string }) => c.citationId === 'document:trial-wuhan-offline:v1:p1'))
  const citeDetail = await call('/api/citations/document%3Atrial-wuhan-offline%3Av1%3Ap1', employee)
  assert.equal(citeDetail.status, 200)
  assert.match(citeDetail.body.content, /提前 24 小时/)

  // 2. Unseen analogical question: zero FTS5 overlap in knowledge.sqlite, recalls mother principle + hydrates public citation
  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'kb-analogy' })).status, 201)
  const a1 = await call('/api/conversations/kb-analogy/messages', employee, 'POST', {
    requestId: 'a1', content: '升班换班主任，家长说两边问重了怎么办？', modelId: 'local-leader-twin',
  })
  const sa = await waitRun(a1.body.runId, employee)
  assert.equal(sa.answer.confidence, 'medium')
  assert.equal(sa.answer.pendingLeaderConfirm, false)
  assert.deepEqual(sa.trace, [])
  assert.equal(sa.modelId, undefined)
  assert.ok(sa.answer.citations.some((c: { citationId: string }) => c.citationId === 'document:handover-pilot-v1:v1:p1'))
  assert.doesNotMatch(sa.text, /雪豹暗号/)

  // 3. Role visibility isolation on private memory and admin runtime trace
  const encodedPriv = encodeURIComponent(privateCite)
  assert.equal((await call(`/api/citations/${encodedPriv}`, employee)).status, 403)
  assert.equal((await call(`/api/citations/${encodedPriv}`, admin)).status, 403)
  const privLeader = await call(`/api/citations/${encodedPriv}`, leader)
  assert.equal(privLeader.status, 200)
  assert.match(privLeader.body.content, /雪豹暗号/)

  assert.equal((await call('/api/conversations', admin, 'POST', { id: 'kb-admin' })).status, 201)
  const adm = await call('/api/conversations/kb-admin/messages', admin, 'POST', {
    requestId: 'adm1', content: '升班换班主任，家长说两边问重了怎么办？', modelId: 'local-leader-twin',
  })
  const sadm = await waitRun(adm.body.runId, admin)
  assert.equal(sadm.trace.length, 4)
  assert.equal(sadm.modelId, 'local-leader-twin')
  assert.equal(sadm.answer.leaderTrace, undefined)
  assert.doesNotMatch(sadm.text, /雪豹暗号/)
})

test('staged passage rules, private visibility, and Brain refundStage clarification work end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'leader-kb-rules-'))
  const dbPath = join(root, 'workbench.sqlite')
  const knowledgeDbPath = join(root, 'knowledge.sqlite')
  const brainDir = join(root, 'brain')
  const oldSyncMode = process.env.WORKBENCH_BRAIN_SYNC_MODE
  process.env.WORKBENCH_BRAIN_SYNC_MODE = 'rule'

  const kb = openDatabase(knowledgeDbPath)
  const svc = new KnowledgeService(kb)
  const { KnowledgeStore } = await import('@leader/knowledge')
  const kstore = new KnowledgeStore(kb)
  for (const [id, text, extra] of [
    ['pilot-refund-before', '合成退款条款：开课前提交缴费凭证可办理全额核退。', ''],
    ['pilot-refund-after', '合成退款条款：已开课按已消课时折算扣除费用。', ''],
    ['pilot-refund-internal', '常规退款复核步骤。', '\n## 内部风控\n\n退款争议先对内部雪豹复核口令。'],
  ] as const) {
    kstore.stageMarkdown([
      '---', `id: ${id}`, 'version: 1', 'title: 退款办理标准', 'source: 合成制度',
      'status: reviewed', 'kind: policy', 'category: 办理规范与异常处理', '---',
      '## 退款金额', text + extra,
    ].join('\n'))
  }
  const beforeId = 'document:pilot-refund-before:1:p1'
  const afterId = 'document:pilot-refund-after:1:p1'
  const privateRuleId = 'document:pilot-refund-internal:1:p2'
  svc.stageRules([
    { citationId: beforeId, scenario: 'refund', task: 'amount', appliesWhen: { refundStage: ['before_start'] } },
    { citationId: afterId, scenario: 'refund', task: 'amount', appliesWhen: { refundStage: ['after_start'] } },
    { citationId: privateRuleId, scenario: 'refund', task: 'escalation', visibility: 'private' },
  ])
  kstore.publishDocuments(['pilot-refund-before', 'pilot-refund-after', 'pilot-refund-internal'].map(
    documentId => ({ documentId, version: '1' }),
  ))
  kb.close()

  const srv = await startWorkbenchServer({
    port: 0, dbPath, knowledgeDbPath, brain: createBrainBridge({ enabled: true, brainDir }),
  })
  t.after(async () => {
    if (oldSyncMode === undefined) delete process.env.WORKBENCH_BRAIN_SYNC_MODE
    else process.env.WORKBENCH_BRAIN_SYNC_MODE = oldSyncMode
    await srv.close()
    await rm(root, { recursive: true, force: true })
  })

  async function call(path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(srv.baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  const login = async (username: string, password: string) => {
    const res = await call('/api/auth/login', '', 'POST', { username, password })
    assert.equal(res.status, 200)
    return res.cookie!
  }
  const waitRun = async (runId: string, cookie: string) => {
    for (let i = 0; i < 120; i++) {
      const snap = await call(`/api/runs/${runId}`, cookie)
      if (snap.body.status !== 'running') {
        assert.equal(snap.body.status, 'completed', JSON.stringify(snap.body))
        return snap.body
      }
      await sleep(60)
    }
    throw new Error('Run timed out')
  }

  const [employee, leader, admin] = await Promise.all([
    login('employee', 'Employee@123456'), login('leader', 'Leader@123456'), login('admin', 'Admin@123456'),
  ])
  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'kb-refund' })).status, 201)

  const q1 = await call('/api/conversations/kb-refund/messages', employee, 'POST', {
    requestId: 'rf-1', content: '这笔退款能退多少？',
  })
  const s1 = await waitRun(q1.body.runId, employee)
  assert.equal(s1.answer.kind, 'needs_more_info')
  assert.match(s1.answer.followUp ?? '', /开课/)
  assert.ok(s1.answer.clarifications?.some((c: { id: string }) => c.id === 'clarify-refund-started'))

  const q2 = await call('/api/conversations/kb-refund/messages', employee, 'POST', {
    requestId: 'rf-2', content: '这位学员已经开课',
  })
  const s2 = await waitRun(q2.body.runId, employee)
  assert.equal(s2.answer.kind, 'answered')
  assert.equal(s2.answer.confidence, 'high')
  assert.deepEqual(s2.answer.citations.map((c: { citationId: string }) => c.citationId), [afterId])
  assert.doesNotMatch(s2.text, /雪豹/)

  const encodedPriv = encodeURIComponent(privateRuleId)
  assert.equal((await call(`/api/citations/${encodedPriv}`, employee)).status, 403)
  assert.equal((await call(`/api/citations/${encodedPriv}`, admin)).status, 403)
  assert.equal((await call(`/api/citations/${encodedPriv}`, leader)).status, 200)
})
