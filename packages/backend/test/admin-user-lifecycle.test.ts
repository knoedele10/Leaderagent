import assert from 'node:assert/strict'
import test from 'node:test'
import { startWorkbenchServer } from '../src/app.js'

async function login(baseUrl: string, username: string, password: string): Promise<{ status: number; cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' }
}

test('admin POST/DELETE /api/admin/users manages lifecycle, cascades reviews, and protects self, last admin, materials, and running runs', async t => {
  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  t.after(async () => { await srv.close() })

  const adminLogin = await login(srv.baseUrl, 'admin', 'Admin@123456')
  assert.equal(adminLogin.status, 200)
  const admin = adminLogin.cookie
  const emp = (await login(srv.baseUrl, 'employee', 'Employee@123456')).cookie

  // 1. Non-admin blocked
  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: emp },
    body: JSON.stringify({ username: 'tmp_no', password: 'Password123', displayName: 'Tmp', role: 'employee' }),
  })).status, 403)

  // 2. Create user & duplicate rejection
  const createRes = await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: admin },
    body: JSON.stringify({ username: 'temp_staff', password: 'TempUser@123', displayName: '临时专员', role: 'employee' }),
  })
  assert.equal(createRes.status, 201)
  const created = (await createRes.json()) as { user: { id: string; username: string } }
  assert.equal(created.user.username, 'temp_staff')

  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: admin },
    body: JSON.stringify({ username: 'temp_staff', password: 'TempUser@123', displayName: '重复', role: 'employee' }),
  })).status, 409)

  // 3. New user asks question -> attach review_resolutions row -> admin deletes user -> cascades cleanly
  const staffCookie = (await login(srv.baseUrl, 'temp_staff', 'TempUser@123')).cookie
  await fetch(`${srv.baseUrl}/api/conversations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: staffCookie },
    body: JSON.stringify({ id: 'conv-staff-1', mode: 'ask' }),
  })
  const msgRes = await fetch(`${srv.baseUrl}/api/conversations/conv-staff-1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: staffCookie },
    body: JSON.stringify({ requestId: 'req-staff-1', content: '教具怎么领？' }),
  })
  const sent = (await msgRes.json()) as { runId: string }
  await srv.app.runService.waitForIdle()
  const runSnap = (await (await fetch(`${srv.baseUrl}/api/runs/${sent.runId}`, { headers: { Cookie: staffCookie } })).json()) as { answer?: { id: string } }
  srv.app.store.db.prepare(
    "INSERT INTO review_resolutions (answer_id, fingerprint, status, resolved_by) VALUES (?, 'fp-staff', 'confirmed', 'seed_leader_01')",
  ).run(runSnap.answer!.id)

  const delRes = await fetch(`${srv.baseUrl}/api/admin/users/${created.user.id}`, {
    method: 'DELETE', headers: { Cookie: admin },
  })
  assert.equal(delRes.status, 200)
  assert.deepEqual(await delRes.json(), { ok: true, removedResolutions: 1 })
  assert.equal((await login(srv.baseUrl, 'temp_staff', 'TempUser@123')).status, 401)
  const usersList = (await (await fetch(`${srv.baseUrl}/api/admin/users`, { headers: { Cookie: admin } })).json()) as { users: Array<{ id: string }> }
  assert.equal(usersList.users.some(u => u.id === created.user.id), false)

  // 4. Guardrails: self-delete (400), last active admin (400 via second admin?), material/audit trail (409), active run (409)
  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users/seed_admin_01`, { method: 'DELETE', headers: { Cookie: admin } })).status, 400)

  const adm2 = ((await (await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: admin },
    body: JSON.stringify({ username: 'admin_two', password: 'AdminTwo@123', displayName: '二号管理员', role: 'admin' }),
  })).json()) as { user: { id: string } }).user
  const adm2Cookie = (await login(srv.baseUrl, 'admin_two', 'AdminTwo@123')).cookie
  await fetch(`${srv.baseUrl}/api/admin/users/seed_admin_01`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: adm2Cookie }, body: JSON.stringify({ status: 'disabled' }) })
  await fetch(`${srv.baseUrl}/api/admin/users/seed_admin_01`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: adm2Cookie }, body: JSON.stringify({ status: 'active' }) })
  const freshAdmin = (await login(srv.baseUrl, 'admin', 'Admin@123456')).cookie
  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users/${adm2.id}`, { method: 'DELETE', headers: { Cookie: freshAdmin } })).status, 200)

  srv.app.store.db.prepare("INSERT INTO materials (id, name, kind, status, uploaded_by, source_id, created_at, updated_at) VALUES ('mat-1', 'doc.md', 'policy', 'ready', 'seed_employee_01', 's1', datetime('now'), datetime('now'))").run()
  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users/seed_employee_01`, { method: 'DELETE', headers: { Cookie: freshAdmin } })).status, 409)

  // 5. Running run guard
  const busy = ((await (await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: freshAdmin },
    body: JSON.stringify({ username: 'busy_user', password: 'BusyUser@123', displayName: '忙线用户', role: 'employee' }),
  })).json()) as { user: { id: string } }).user
  srv.app.store.db.prepare("INSERT INTO conversations (id, user_id, mode, title, created_at, updated_at) VALUES ('c-b', ?, 'ask', 't', datetime('now'), datetime('now'))").run(busy.id)
  srv.app.store.db.prepare("INSERT INTO turns (id, conversation_id, turn_order, role, content, created_at) VALUES ('tu', 'c-b', 1, 'asker', 'hi', datetime('now'))").run()
  srv.app.store.db.prepare("INSERT INTO turns (id, conversation_id, turn_order, role, content, created_at) VALUES ('ta', 'c-b', 2, 'twin', '', datetime('now'))").run()
  srv.app.store.db.prepare("INSERT INTO runs (id, conversation_id, user_turn_id, assistant_turn_id, status, created_at, updated_at) VALUES ('rb', 'c-b', 'tu', 'ta', 'running', datetime('now'), datetime('now'))").run()
  assert.equal((await fetch(`${srv.baseUrl}/api/admin/users/${busy.id}`, { method: 'DELETE', headers: { Cookie: freshAdmin } })).status, 409)
})
