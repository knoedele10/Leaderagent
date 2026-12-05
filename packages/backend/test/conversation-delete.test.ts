import assert from 'node:assert/strict'
import test from 'node:test'
import { startWorkbenchServer } from '../src/app.js'

async function login(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

test('DELETE /api/conversations/:id removes owned conversation, clears review rows, preserves memory, blocks other users and running runs', async t => {
  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  t.after(async () => { await srv.close() })

  const empCookie = await login(srv.baseUrl, 'employee', 'Employee@123456')
  const leaderCookie = await login(srv.baseUrl, 'leader', 'Leader@123456')

  // 1. Create a conversation, ask one turn, save personal memory & insert review_resolutions row
  const createRes = await fetch(`${srv.baseUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: empCookie },
    body: JSON.stringify({ id: 'conv-del-1', mode: 'ask' }),
  })
  assert.equal(createRes.status, 201)

  const msgRes = await fetch(`${srv.baseUrl}/api/conversations/conv-del-1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: empCookie },
    body: JSON.stringify({ requestId: 'req-del-1', content: '教具借还怎么登记？' }),
  })
  assert.equal(msgRes.status, 202)
  const sent = (await msgRes.json()) as { runId: string; turnId: string }
  await srv.app.runService.waitForIdle()

  const runSnap = (await (await fetch(`${srv.baseUrl}/api/runs/${sent.runId}`, {
    headers: { Cookie: empCookie },
  })).json()) as { answer?: { id: string } }
  const answerId = runSnap.answer?.id
  assert.ok(answerId)

  const memRes = await fetch(`${srv.baseUrl}/api/memory/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: empCookie },
    body: JSON.stringify({ requestId: 'mem-del-1', answerId, content: '保留我的个人备忘' }),
  })
  assert.equal(memRes.status, 201)

  // Insert review_resolutions row referencing answer_id (no ON DELETE CASCADE) to confirm cleanup works without FK failure
  srv.app.store.db.prepare(
    "INSERT INTO review_resolutions (answer_id, fingerprint, status, resolved_by) VALUES (?, 'fp-1', 'confirmed', 'seed_leader_01')",
  ).run(answerId)

  // 2. Non-owner gets 404 and cannot delete
  const forbiddenDel = await fetch(`${srv.baseUrl}/api/conversations/conv-del-1`, {
    method: 'DELETE',
    headers: { Cookie: leaderCookie },
  })
  assert.equal(forbiddenDel.status, 404)

  // 3. Owner deletes successfully
  const delRes = await fetch(`${srv.baseUrl}/api/conversations/conv-del-1`, {
    method: 'DELETE',
    headers: { Cookie: empCookie },
  })
  assert.equal(delRes.status, 200)
  assert.deepEqual(await delRes.json(), { ok: true, id: 'conv-del-1' })

  const afterGet = await fetch(`${srv.baseUrl}/api/conversations/conv-del-1`, { headers: { Cookie: empCookie } })
  assert.equal(afterGet.status, 404)

  const listAfter = (await (await fetch(`${srv.baseUrl}/api/conversations`, { headers: { Cookie: empCookie } })).json()) as {
    conversations: Array<{ id: string }>
  }
  assert.equal(listAfter.conversations.some(c => c.id === 'conv-del-1'), false)

  // Personal memory item survives with answer_id = null
  const memList = (await (await fetch(`${srv.baseUrl}/api/memory/items`, { headers: { Cookie: empCookie } })).json()) as {
    items: Array<{ content: string; answerId?: string }>
  }
  const savedMem = memList.items.find(m => m.content === '保留我的个人备忘')
  assert.ok(savedMem)
  assert.equal(savedMem.answerId, undefined)

  // 4. Running conversation returns 409 RUN_ACTIVE
  await fetch(`${srv.baseUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: empCookie },
    body: JSON.stringify({ id: 'conv-del-busy', mode: 'ask' }),
  })
  srv.app.store.db.prepare("INSERT INTO turns (id, conversation_id, turn_order, role, content, created_at) VALUES ('t-u', 'conv-del-busy', 1, 'asker', 'hi', datetime('now'))").run()
  srv.app.store.db.prepare("INSERT INTO turns (id, conversation_id, turn_order, role, content, created_at) VALUES ('t-a', 'conv-del-busy', 2, 'twin', '', datetime('now'))").run()
  srv.app.store.db.prepare("INSERT INTO runs (id, conversation_id, user_turn_id, assistant_turn_id, status, created_at, updated_at) VALUES ('r-busy', 'conv-del-busy', 't-u', 't-a', 'running', datetime('now'), datetime('now'))").run()

  const busyDel = await fetch(`${srv.baseUrl}/api/conversations/conv-del-busy`, {
    method: 'DELETE',
    headers: { Cookie: empCookie },
  })
  assert.equal(busyDel.status, 409)
})
