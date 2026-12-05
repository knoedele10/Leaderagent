import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { ConversationDetail, ExperienceCandidate, PersonalMemoryItem, RunSnapshot } from '@leader/shared'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'

test('Employee tools persist on restart, isolate owners and reuse stored answers', async () => {
  const directory = mkdtempSync(join(import.meta.dirname, 'workbench-tools-'))
  const options = {
    dbPath: join(directory, 'workbench.sqlite'),
    port: 0,
    knowledgeMode: 'mock' as const,
    brain: createBrainBridge({ enabled: false }),
  }
  let server = await startWorkbenchServer(options)

  async function call(path: string, status: number, cookie?: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const headers = new Headers(cookie ? { Cookie: cookie } : {})
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch(server.baseUrl + '/api' + path, {
      headers, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    assert.equal(response.status, status, method + ' ' + path + ' ' + await response.clone().text())
    return response
  }

  async function login(username: 'employee' | 'leader') {
    const response = await call('/auth/login', 200, undefined, {
      username,
      password: username === 'employee' ? 'Employee@123456' : 'Leader@123456',
    })
    const cookie = response.headers.get('set-cookie')
    assert.ok(cookie)
    return cookie.split(';')[0]!
  }

  try {
    const employee = await login('employee')
    const other = await login('leader')
    const conversation = '/conversations/tools-test'
    await call('/conversations', 201, employee, { id: 'tools-test' })
    const sent = await call(conversation + '/messages', 202, employee, {
      requestId: 'question',
      modelId: 'local-leader-twin',
      content: '家长想约线上试听，能直接排吗？我怎么回？',
    })
    const { runId } = await sent.json() as { runId: string }
    const stream = await call('/runs/' + runId + '/events', 200, employee)
    assert.match(await stream.text(), /event: final/)
    const run = await (await call('/runs/' + runId, 200, employee)).json() as RunSnapshot
    assert.ok(run.answer?.replyDraft?.includes('等教务确认后'))
    assert.equal(run.answer.kind, 'answered')
    assert.ok(run.answer.citations.some(item => item.citationId === 'mock-policy-trial-general'))
    assert.match(run.text, /试听形式和校区／线上条件/)
    const { id: answerId } = run.answer
    const source = { answerId, conversationId: 'tools-test' }
    const answerRoute = '/answers/' + answerId
    const memory = { requestId: 'memory-request', content: '先核对试听形式。', answerId }
    const candidate = { summary: '已去掉个人信息，线上试听先与教务核对。' }

    await call('/memory/items', 401)
    await call('/memory/items', 400, employee, null)
    await call('/memory/items', 404, other, memory)
    const savedMemory = await (await call('/memory/items', 201, employee, memory)).json() as PersonalMemoryItem
    assert.deepEqual(savedMemory.source, source)
    assert.deepEqual(await (await call('/memory/items', 200, employee, memory)).json(), savedMemory)
    await call('/memory/items', 409, employee, { ...memory, content: '换一段内容' })
    assert.deepEqual(await (await call('/memory/items', 200, other)).json(), { items: [] })
    await call('/memory/items/' + savedMemory.id, 404, other, undefined, 'DELETE')
    await call(answerRoute + '/action-draft', 404, other)
    const draft = await (await call(answerRoute + '/action-draft', 200, employee)).json() as { source: unknown; draft: string }
    assert.deepEqual(draft.source, source)
    assert.match(draft.draft, /- \[ \] .+\n[\s\S]*跟进人/)

    await call('/knowledge/search?q=试听', 401)
    await call('/knowledge/search?q=试听&format=x', 400, employee)
    const knowledge = await (await call('/knowledge/search?q=试听&format=online', 200, employee)).json() as {
      items: { citationId: string; visibility: string }[]; mode: string
    }
    assert.equal(knowledge.mode, 'mock')
    assert.ok(knowledge.items.length && knowledge.items.every(item => item.visibility === 'public'))
    await call('/citations/' + knowledge.items[0]!.citationId, 200, employee)

    await call(answerRoute + '/experience-candidate', 404, other, candidate)
    const savedCandidate = await (await call(answerRoute + '/experience-candidate', 201, employee, candidate)).json() as ExperienceCandidate
    assert.deepEqual(savedCandidate.source, source)
    assert.equal(savedCandidate.status, 'pending_review')
    assert.deepEqual(savedCandidate.citationIds, run.answer.citations.map(item => item.citationId))
    assert.deepEqual(await (await call(answerRoute + '/experience-candidate', 200, employee, candidate)).json(), savedCandidate)
    await call(answerRoute + '/experience-candidate', 409, employee, { summary: '另一个摘要' })
    assert.deepEqual(await (await call('/experience-candidates', 200, other)).json(), { items: [] })

    await server.close()
    server = await startWorkbenchServer(options)
    const restarted = await login('employee')
    assert.deepEqual(await (await call('/memory/items', 200, restarted)).json(), { items: [savedMemory] })
    assert.deepEqual(await (await call('/experience-candidates', 200, restarted)).json(), { items: [savedCandidate] })
    const history = await (await call(conversation, 200, restarted)).json() as ConversationDetail
    assert.equal(history.turns.find(turn => turn.run?.id === runId)?.run?.answer?.replyDraft, run.answer.replyDraft)
    await call('/memory/items/' + savedMemory.id, 200, restarted, undefined, 'DELETE')
    assert.deepEqual(await (await call('/memory/items', 200, restarted)).json(), { items: [] })
  } finally {
    await server.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
