import assert from 'node:assert/strict'
import test from 'node:test'
import { KnowledgeService, KnowledgeStore, openDatabase } from '@leader/knowledge'
import type { RunSnapshot } from '@leader/shared'
import { startWorkbenchServer } from '../src/app.js'
import { parsePilotManifest } from '../src/knowledge-adapter/pilot-readiness.js'
import type { KnowledgeRetrieveInput } from '../src/knowledge-adapter/port.js'
import { createKnowledgeServicePort } from '../src/knowledge-adapter/service-bridge.js'

const viewer = { userId: 'audit', role: 'employee' } as const
const candidateId = 'document:pilot-equipment:1:p1'
const query = '教具借还登记要记什么？'
const manifest = JSON.stringify([{ id: 'Q1', mode: 'evidence', query, purpose: 'fact', expectedCitationIds: [candidateId] }])

async function login(baseUrl: string, username: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(response.status, 200)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return cookie
}

test('service bridge separates original text from context and does not forward conversation state', async () => {
  let received: KnowledgeRetrieveInput | undefined
  const text = '归还时登记日期。'
  const fact = {
    citationId: candidateId,
    title: '教具借还登记',
    kind: 'fact' as const,
    visibility: 'public' as const,
    version: '1',
    source: '合成资料',
    text,
    context: '内部合成测试 · 可公开上级小节',
  }
  const bridge = createKnowledgeServicePort({
    retrieve(input) {
      received = input
      return { documents: [fact], memories: [] }
    },
    preview() {
      return { status: 'ok', detail: fact }
    },
  })
  const result = await bridge.retrieve({
    viewer,
    query,
    purpose: 'fact',
    scenario: 'equipment',
    task: 'borrow',
    conditions: { learnerGroup: '初级班', refundStage: 'before_start', pendingQuestion: '先前任务' },
  })
  assert.deepEqual(received, {
    viewer,
    query,
    purpose: 'fact',
    scenario: 'equipment',
    task: 'borrow',
    conditions: { learnerGroup: '初级班', refundStage: 'before_start' },
  })
  assert.equal(result.citations[0]?.version, '1')
  assert.equal(result.citations[0]?.snippet, text)
  assert.equal(result.citations[0]?.context, fact.context)
  const preview = await bridge.preview(viewer, candidateId)
  assert.equal(preview.status, 'ok')
  if (preview.status === 'ok') {
    assert.equal(preview.detail.version, '1')
    assert.equal(preview.detail.source, '合成资料')
    assert.equal(preview.detail.content, text)
  }
})

test('service readiness requires approved text and its exact pinned citation, while catalog requires login', async () => {
  const db = openDatabase(':memory:')
  const store = new KnowledgeStore(db)
  const service = new KnowledgeService(db)
  const bridge = createKnowledgeServicePort(service, parsePilotManifest(manifest))
  const server = await startWorkbenchServer({ dbPath: ':memory:', port: 0, knowledge: bridge })
  try {
    const liveness = await fetch(`${server.baseUrl}/api/health`)
    assert.equal(liveness.status, 200)
    assert.equal(((await liveness.json()) as { agentReady: boolean }).agentReady, false)
    const empty = await fetch(`${server.baseUrl}/api/ready`)
    assert.equal(empty.status, 503)
    assert.deepEqual(await empty.json(), { knowledgeMode: 'service', ready: false, reason: 'empty_library' })

    store.importMarkdown([
      '---', 'id: pilot-equipment', 'version: 1', 'title: 教具借还登记', 'source: 合成测试', 'status: reviewed',
      'kind: fact', '---', '## 教具借还登记', '借用和归还日期都要记录。',
    ].join('\n'))
    const ready = await fetch(`${server.baseUrl}/api/ready`)
    assert.equal(ready.status, 200)
    assert.deepEqual(await ready.json(), { knowledgeMode: 'service', ready: true })
    const wrongVersion = createKnowledgeServicePort(service, parsePilotManifest(manifest.replace(':1:p1', ':2:p1')))
    assert.deepEqual(await wrongVersion.readiness?.(), { ready: false, reason: 'pilot_references_missing' })
    assert.deepEqual(await createKnowledgeServicePort(service).readiness?.(), { ready: false, reason: 'pilot_not_configured' })

    const catalogUrl = `${server.baseUrl}/api/knowledge/catalog`
    assert.equal((await fetch(catalogUrl)).status, 401)
    const employeeCookie = await login(server.baseUrl, 'employee', 'Employee@123456')
    const catalog = await fetch(catalogUrl, { headers: { Cookie: employeeCookie } })
    assert.equal(catalog.status, 200)
    const body = (await catalog.json()) as { documents: Array<{ documentId: string; version: string }> }
    assert.ok(body.documents.some(doc => doc.documentId === 'pilot-equipment' && doc.version === '1'))

    const preview = await fetch(`${server.baseUrl}/api/citations/${encodeURIComponent(candidateId)}`, {
      headers: { Cookie: employeeCookie },
    })
    assert.equal(preview.status, 200)
    assert.equal(((await preview.json()) as { content: string }).content, '借用和归还日期都要记录。')

    store.withdraw('pilot-equipment', '1')
    const withdrawn = await fetch(`${server.baseUrl}/api/ready`)
    assert.equal(withdrawn.status, 503)
  } finally {
    await server.close()
    db.close()
  }
})

test('knowledge decision diagnostics are persisted with mode and available only to admins', async () => {
  const db = openDatabase(':memory:')
  const server = await startWorkbenchServer({
    dbPath: ':memory:', port: 0, knowledge: createKnowledgeServicePort(new KnowledgeService(db)),
  })
  try {
    const cases = [
      ['admin', 'Admin@123456'],
      ['employee', 'Employee@123456'],
    ]
    for (const [username, password] of cases) {
      const cookie = await login(server.baseUrl, username!, password!)
      const headers = { Cookie: cookie, 'Content-Type': 'application/json' }
      const convId = `architecture-trace-${username}`
      const create = await fetch(`${server.baseUrl}/api/conversations`, {
        method: 'POST', headers, body: JSON.stringify({ id: convId }),
      })
      assert.equal(create.status, 201)
      const ask = await fetch(`${server.baseUrl}/api/conversations/${convId}/messages`, {
        method: 'POST', headers, body: JSON.stringify({ requestId: 'audit', content: '退款材料有哪些？' }),
      })
      assert.equal(ask.status, 202)
      const { runId } = (await ask.json()) as { runId: string }
      await server.app.runService.waitForIdle()
      const endpoint = `${server.baseUrl}/api/runs/${runId}`
      const response = await fetch(endpoint, { headers })
      assert.equal(response.status, 200)
      const run = (await response.json()) as RunSnapshot
      assert.equal(run.status, 'completed')
      if (username === 'admin') {
        const gating = run.trace.find(step => step.phase === 'gating')
        assert.equal(gating?.knowledge?.mode, 'service')
        assert.equal(gating?.knowledge?.scenario, 'refund')
        assert.equal(gating?.knowledge?.candidateCount, 0)
      } else {
        assert.deepEqual(run.trace, [])
      }
    }
  } finally {
    await server.close()
    db.close()
  }
})

test('leader shared memory review requires an explicit publish, never trusts actor input, and supports withdrawal', async () => {
  const db = openDatabase(':memory:')
  new KnowledgeStore(db).importMarkdown([
    '---', 'id: pilot-equipment', 'version: 1', 'title: 教具借还登记', 'source: 合成测试', 'status: reviewed',
    'kind: fact', '---', '## 教具借还登记', '借用和归还日期都要记录。',
  ].join('\n'))
  const bridge = createKnowledgeServicePort(new KnowledgeService(db))
  const server = await startWorkbenchServer({ dbPath: ':memory:', port: 0, knowledge: bridge })
  try {
    const leader = await login(server.baseUrl, 'leader', 'Leader@123456')
    const employee = await login(server.baseUrl, 'employee', 'Employee@123456')
    const base = `${server.baseUrl}/api/knowledge/shared-memory`
    const post = (suffix: string, cookie: string, body: object) => fetch(`${base}/${suffix}`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const input = {
      requestId: 'draft-one',
      kind: 'case',
      title: '归还教具沟通',
      conclusion: '提醒值班老师登记归还日期。',
      sourceCitationIds: [candidateId],
      visibility: 'public',
      actor: { userId: 'spoofed', role: 'leader' },
    }
    assert.equal((await post('drafts', employee, input)).status, 403)
    assert.equal((await post('drafts', leader, { ...input, title: ' ' })).status, 400)
    const draft = await post('drafts', leader, input)
    assert.equal(draft.status, 200)
    const result = (await draft.json()) as { memoryId: string; revision: number; status: string }
    assert.equal(result.status, 'draft')
    assert.deepEqual(await (await post('drafts', leader, input)).json(), result)
    assert.equal(db.prepare('SELECT actor_id FROM knowledge_memory_writes').get()?.actor_id === 'spoofed', false)
    const cite = `memory:${result.memoryId}:${result.revision}`
    assert.deepEqual(await bridge.preview(viewer, cite), { status: 'not_found' })

    assert.equal((await post(`${result.memoryId}/publish`, leader, { requestId: 'wrong-version', revision: 2 })).status, 409)
    const published = await post(`${result.memoryId}/publish`, leader, { requestId: 'publish-one', revision: result.revision })
    assert.equal(published.status, 200)
    const preview = await bridge.preview(viewer, cite)
    assert.equal(preview.status, 'ok')
    if (preview.status === 'ok') assert.deepEqual(preview.detail.sourceCitationIds, [candidateId])
    const hits = await bridge.retrieve({ viewer, query: '归还教具沟通', purpose: 'case' })
    assert.ok(hits.citations.some(item => item.citationId === cite))

    const withdrawn = await post(`${result.memoryId}/withdraw`, leader, {
      requestId: 'withdraw-one', expectedRevision: result.revision, reason: '合成复测结束',
    })
    assert.equal(withdrawn.status, 200)
    assert.deepEqual(await bridge.preview(viewer, cite), { status: 'not_found' })
  } finally {
    await server.close()
    db.close()
  }
})

test('answer preference is stored only for the signed-in account', async () => {
  const server = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  try {
    const employee = await login(server.baseUrl, 'employee', 'Employee@123456')
    const leader = await login(server.baseUrl, 'leader', 'Leader@123456')
    const url = `${server.baseUrl}/api/me/answer-preference`
    const get = async (cookie: string) => {
      const result = await fetch(url, { headers: { Cookie: cookie } })
      assert.equal(result.status, 200)
      return result.json()
    }
    const update = (body: object) => fetch(url, {
      method: 'PUT', headers: { Cookie: employee, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })

    assert.equal((await fetch(url)).status, 401)
    assert.deepEqual(await get(employee), { style: 'steps' })
    assert.equal((await update({ style: 'other' })).status, 400)
    assert.equal((await update({ style: 'brief', username: 'leader' })).status, 200)
    assert.deepEqual(await get(employee), { style: 'brief' })
    assert.deepEqual(await get(leader), { style: 'steps' })
  } finally {
    await server.close()
  }
})

test('authenticated answer flow selects the approved refund clause, follows up and opens the same source version', async () => {
  const db = openDatabase(':memory:')
  const store = new KnowledgeStore(db)
  const service = new KnowledgeService(db)
  const sourceText = '合成退款条款：核对所报课程的已完成课时。'
  const before = 'document:pilot-refund-before:1:p1'
  const after = 'document:pilot-refund-after:1:p1'
  for (const [id, text] of [
    ['pilot-refund-before', '合成退款条款：核对报名记录。'],
    ['pilot-refund-after', sourceText],
  ]) {
    store.stageMarkdown([
      '---', `id: ${id}`, 'version: 1', 'title: 退款金额', 'source: 合成联调制度',
      'status: reviewed', 'kind: policy', 'category: 办理规范与异常处理', '---', '## 退款金额', text,
    ].join('\n'))
  }
  service.stageRules([
    { citationId: before, scenario: 'refund', task: 'amount', appliesWhen: { refundStage: ['before_start'] } },
    { citationId: after, scenario: 'refund', task: 'amount', appliesWhen: { refundStage: ['after_start'] } },
  ])
  store.publishDocuments(['pilot-refund-before', 'pilot-refund-after'].map(documentId => ({ documentId, version: '1' })))
  const gateway = {
    isRemoteConfigured: () => false,
    getCatalog: () => ({ models: [], defaultModelId: 'fixture' }),
    completeJson: async () => null,
    streamText: async () => null,
  }
  const server = await startWorkbenchServer({
    dbPath: ':memory:', port: 0, gateway, knowledge: createKnowledgeServicePort(service),
  })
  try {
    const headers = {
      Cookie: await login(server.baseUrl, 'employee', 'Employee@123456'),
      'Content-Type': 'application/json',
    }
    const conversationId = 'architecture-refund-e2e'
    const created = await fetch(`${server.baseUrl}/api/conversations`, {
      method: 'POST', headers, body: JSON.stringify({ id: conversationId }),
    })
    assert.equal(created.status, 201)

    async function ask(requestId: string, content: string) {
      const sent = await fetch(`${server.baseUrl}/api/conversations/${conversationId}/messages`, {
        method: 'POST', headers, body: JSON.stringify({ requestId, content }),
      })
      assert.equal(sent.status, 202)
      const { runId } = await sent.json() as { runId: string }
      await server.app.runService.waitForIdle()
      const loaded = await fetch(`${server.baseUrl}/api/runs/${runId}`, { headers })
      const run = await loaded.json() as RunSnapshot
      assert.equal(run.status, 'completed')
      assert.ok(run.answer)
      return run.answer
    }

    const question = await ask('refund-step-one', '这笔退款能退多少？')
    assert.equal(question.kind, 'needs_more_info')
    assert.match(question.followUp ?? '', /开课/)
    assert.deepEqual(question.citations, [])

    const answer = await ask('refund-step-two', '这位学员已经开课')
    assert.equal(answer.kind, 'answered')
    assert.deepEqual(answer.citations.map(citation => citation.citationId), [after])
    const preview = await fetch(`${server.baseUrl}/api/citations/${encodeURIComponent(after)}`, { headers })
    assert.equal(preview.status, 200)
    assert.equal((await preview.json() as { content: string }).content, sourceText)

    const liveStatus = await ask('refund-step-three', '这笔退款进度到哪一步了？')
    assert.equal(liveStatus.kind, 'needs_verification')
    assert.deepEqual(liveStatus.citations, [])
  } finally {
    await server.close()
    db.close()
  }
})
