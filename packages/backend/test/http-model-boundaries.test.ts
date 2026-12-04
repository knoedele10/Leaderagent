import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { resolveSeedAccounts } from '../src/auth/index.js'

async function login(baseUrl: string, role: 'employee' | 'admin') {
  const account = resolveSeedAccounts().find(user => user.role === role)!
  const res = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account.username, password: account.password }) })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

function json(baseUrl: string, path: string, cookie: string, body: unknown, origin?: string) {
  return fetch(`${baseUrl}${path}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json',
    ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) })
}

test('only trusted browser origins can mutate and model selections must be in the current catalog', async t => {
  const savedOrigins = process.env.WORKBENCH_ALLOWED_ORIGINS
  process.env.WORKBENCH_ALLOWED_ORIGINS = 'https://workbench-preview.example'
  t.after(() => {
    if (savedOrigins === undefined) delete process.env.WORKBENCH_ALLOWED_ORIGINS
    else process.env.WORKBENCH_ALLOWED_ORIGINS = savedOrigins
  })
  let modelAvailable = true
  const srv = await startWorkbenchServer({ port: 0, dbPath: ':memory:', gateway: {
    isRemoteConfigured: () => false, completeJson: async () => null, streamText: async () => null,
    getCatalog: () => ({ models: modelAvailable ? [{ id: 'chosen', label: 'chosen', supportsImage: false }] : [], defaultModelId: 'chosen' }),
  } })
  t.after(() => srv.close())
  const settings = `${srv.baseUrl}/api/admin/settings/model`
  for (const origin of [srv.baseUrl, 'https://workbench-preview.example']) {
    const preflight = await fetch(settings, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT' } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /\bPUT\b/)
  }
  const cookie = await login(srv.baseUrl, 'employee')
  const origin = 'https://unlisted.example'
  const rejected = await json(srv.baseUrl, '/api/conversations', cookie, { id: 'c' }, origin)
  assert.equal(rejected.status, 403)
  assert.equal(rejected.headers.get('access-control-allow-origin'), null)
  assert.equal((await json(srv.baseUrl, '/api/conversations', cookie, { id: 'c' }, srv.baseUrl)).status, 201)
  const path = '/api/conversations/c/messages'
  const payload = { requestId: 'r', content: '早上好' }
  const invalid = await json(srv.baseUrl, path, cookie, { ...payload, modelId: 'not-in-catalog' })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, 'INVALID_INPUT')
  const accepted = await json(srv.baseUrl, path, cookie, { ...payload, modelId: 'chosen' })
  assert.equal(accepted.status, 202)
  modelAvailable = false
  const replay = await json(srv.baseUrl, path, cookie, { ...payload, modelId: 'chosen' })
  assert.equal(replay.status, 202)
  assert.deepEqual(await replay.json(), await accepted.json())
})

test('retry replaces a retired model with the current default without changing the original run', async t => {
  const fallback = 'local-leader-twin'
  const srv = await startWorkbenchServer({ port: 0, dbPath: ':memory:', gateway: {
    isRemoteConfigured: () => false, completeJson: async () => null, streamText: async () => null,
    getCatalog: () => ({ models: [{ id: fallback, label: 'fallback', supportsImage: false }], defaultModelId: fallback }),
  } })
  t.after(() => srv.close())
  const cookie = await login(srv.baseUrl, 'employee')
  const user = srv.app.auth.authenticateCookie(cookie)!
  const conversationId = 'retired-model-retry'
  assert.equal((await json(srv.baseUrl, '/api/conversations', cookie, { id: conversationId })).status, 201)
  const old = srv.app.store.beginMessageRun({ conversationId, userId: user.id, requestId: 'old', content: '早上好', modelId: 'old-model' })
  assert.equal(old.kind, 'created')
  if (old.kind !== 'created') return
  srv.app.store.failRun(old.runId, { code: 'INTERNAL_ERROR', message: 'fixture failure' })
  const replay = await json(srv.baseUrl, `/api/runs/${old.runId}/retry`, cookie, {})
  assert.equal(replay.status, 202)
  const { runId: retry } = await replay.json()
  await srv.app.runService.waitForIdle()
  assert.equal(srv.app.store.getRunById(old.runId)?.modelId, 'old-model')
  assert.equal(srv.app.store.getRunById(retry)?.modelId, fallback)
  assert.equal(srv.app.store.getRunById(retry)?.status, 'completed')
})

test('model test limits simultaneous outbound probes', { timeout: 10_000 }, async t => {
  const pending: Array<() => void> = []
  let signalBoth!: () => void
  const both = new Promise<void>(resolve => { signalBoth = resolve })
  const model = createServer((req, res) => {
    if (req.method !== 'POST') { res.end('{"data":[]}'); return }
    pending.push(() => res.end('{"choices":[{"message":{"content":"OK"}}]}'))
    if (pending.length === 2) signalBoth()
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => { model.closeAllConnections(); model.close(() => resolve()) }))
  const port = (model.address() as { port: number }).port
  const srv = await startWorkbenchServer({ port: 0, dbPath: ':memory:' })
  t.after(() => srv.close())
  const admin = await login(srv.baseUrl, 'admin')
  const path = '/api/admin/settings/model/test'
  const run = () => json(srv.baseUrl, path, admin, { provider: 'openai_compatible', baseUrl: `http://127.0.0.1:${port}/v1` })
  const first = run(), second = run()
  await both
  try { assert.equal((await run()).status, 429) } finally { pending.forEach(release => release()) }
  for (const chosen of await Promise.all([first, second])) assert.equal((await chosen.json()).chatReachable, true)
})
