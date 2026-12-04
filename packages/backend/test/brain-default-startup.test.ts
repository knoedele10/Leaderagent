import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'

async function login(url: string, username: string, password: string) {
  const res = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }) })
  assert.equal(res.status, 200)
  const cookie = res.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return cookie
}

test('file database enables the brain by default, with an explicit disable and an isolated memory default', async t => {
  const root = await mkdtemp(join(tmpdir(), 'leader-default-brain-'))
  const oldDir = process.env.WORKBENCH_BRAIN_DIR
  const oldMode = process.env.WORKBENCH_BRAIN_MODE
  const restore = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(async () => {
    restore('WORKBENCH_BRAIN_DIR', oldDir)
    restore('WORKBENCH_BRAIN_MODE', oldMode)
    await rm(root, { recursive: true, force: true })
  })
  process.env.WORKBENCH_BRAIN_DIR = join(root, 'brain')
  delete process.env.WORKBENCH_BRAIN_MODE
  const file = await startWorkbenchServer({ port: 0, dbPath: join(root, 'workbench.sqlite') })
  const mode = async (url: string) => (await (await fetch(`${url}/api/health`)).json()).brainMode
  try {
    assert.equal(await mode(file.baseUrl), 'enabled')
    const [leader, admin] = await Promise.all([login(file.baseUrl, 'leader', 'Leader@123456'),
      login(file.baseUrl, 'admin', 'Admin@123456')])
    const uploaded = await fetch(`${file.baseUrl}/api/admin/materials`, { method: 'POST',
      headers: { Cookie: admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '交接记录.txt', kind: 'meeting', content: '交接通常先找接手人。' }) })
    assert.equal(uploaded.status, 201)
    assert.equal((await uploaded.json()).status, 'ready')
    const whispers = await fetch(`${file.baseUrl}/api/review/whispers`, { headers: { Cookie: leader } })
    assert.equal(whispers.status, 200)
  } finally { await file.close() }
  for (const [variable, database, expected] of [
    [undefined, ':memory:', 'disabled'], ['enabled', ':memory:', 'disabled'],
    ['disabled', join(root, 'disabled.sqlite'), 'disabled'],
  ] as const) {
    restore('WORKBENCH_BRAIN_MODE', variable)
    const srv = await startWorkbenchServer({ port: 0, dbPath: database, seedDefaultUsers: false })
    try { assert.equal(await mode(srv.baseUrl), expected) } finally { await srv.close() }
  }
  const injected = await startWorkbenchServer({ port: 0, dbPath: ':memory:', seedDefaultUsers: false,
    brain: createBrainBridge({ enabled: true, brainDir: join(root, 'injected') }) })
  try { assert.equal(await mode(injected.baseUrl), 'enabled') } finally { await injected.close() }
})
