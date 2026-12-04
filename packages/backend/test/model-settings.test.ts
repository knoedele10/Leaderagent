import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { resolveSeedAccounts } from '../src/auth/index.js'

test('admin configures model API with masked secrets, SSRF guard, isolated persistence, and hot reload', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'leader-model-settings-'))
  const dbPath = join(temp, 'workbench.sqlite')
  const envKeys = ['WORKBENCH_MODEL_PROVIDER', 'WORKBENCH_MODEL_URL', 'WORKBENCH_MODEL_API_KEY',
    'WORKBENCH_MODEL_ID', 'WORKBENCH_MODEL_LABEL', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY'] as const
  const prevEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
  for (const k of envKeys) delete process.env[k]

  const mockModel = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.headers.authorization !== 'Bearer sk-secret-9876abcd') {
      res.writeHead(401); res.end(JSON.stringify({ error: { message: 'unauthorized' } })); return
    }
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'custom-model-v1' }, { id: 'bge-m3:latest' }] })); return
    }
    if (req.url === '/v1/chat/completions' || req.url === '/no-list/chat/completions') {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        const { model } = JSON.parse(raw)
        if (model !== 'custom-model-v1') { res.writeHead(404); res.end('{}'); return }
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))
      })
      return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise<void>(resolve => mockModel.listen(0, '127.0.0.1', resolve))
  const mockAddr = mockModel.address() as { port: number }
  const mockBase = `http://127.0.0.1:${mockAddr.port}/v1`

  const brain = createBrainBridge({ enabled: false })
  let srv2: Awaited<ReturnType<typeof startWorkbenchServer>> | undefined
  const srv1 = await startWorkbenchServer({ port: 0, dbPath, knowledgeMode: 'mock', brain })
  t.after(async () => {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k]
      else process.env[k] = prevEnv[k]
    }
    mockModel.closeAllConnections?.()
    await new Promise<void>(resolve => mockModel.close(() => resolve()))
    srv2?.server.closeAllConnections?.()
    await srv2?.close().catch(() => {})
    srv1.server.closeAllConnections?.()
    await srv1.close().catch(() => {})
    await rm(temp, { recursive: true, force: true })
  })

  async function call(baseUrl: string, path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    const raw = await res.text()
    return { status: res.status, raw, data: JSON.parse(raw), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  async function login(baseUrl: string, role: 'employee' | 'leader' | 'admin') {
    const seed = resolveSeedAccounts().find(x => x.role === role)!
    const res = await call(baseUrl, '/api/auth/login', '', 'POST', { username: seed.username, password: seed.password })
    assert.equal(res.status, 200)
    return res.cookie!
  }

  const [emp1, lead1, adm1] = await Promise.all([
    login(srv1.baseUrl, 'employee'), login(srv1.baseUrl, 'leader'), login(srv1.baseUrl, 'admin'),
  ])

  // 1. Non-admin roles get 403
  for (const cookie of [emp1, lead1]) {
    assert.equal((await call(srv1.baseUrl, '/api/admin/settings/model', cookie)).status, 403)
    assert.equal((await call(srv1.baseUrl, '/api/admin/settings/model', cookie, 'PUT', { provider: 'fallback' })).status, 403)
    assert.equal((await call(srv1.baseUrl, '/api/admin/settings/model/test', cookie, 'POST', {})).status, 403)
  }

  // 2. SSRF / protocol guards & remote key requirement
  for (const bad of [
    { provider: 'openai_compatible', baseUrl: 'file:///etc/passwd', apiKey: 'sk-123456789' },
    { provider: 'openai_compatible', baseUrl: 'http://169.254.169.254/latest/meta-data', apiKey: 'sk-123456789' },
    { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
  ]) {
    const err = await call(srv1.baseUrl, '/api/admin/settings/model', adm1, 'PUT', bad)
    assert.equal(err.status, 400, err.raw)
  }

  // 3. Test connection with invalid vs valid key (never leaking plaintext key)
  const badTest = await call(srv1.baseUrl, '/api/admin/settings/model/test', adm1, 'POST', {
    provider: 'openai_compatible', baseUrl: mockBase, apiKey: 'sk-wrong-key-000', modelId: 'custom-model-v1',
  })
  assert.equal(badTest.status, 200)
  assert.equal(badTest.data.ok, false)

  const okTest = await call(srv1.baseUrl, '/api/admin/settings/model/test', adm1, 'POST', {
    provider: 'openai_compatible', baseUrl: mockBase, apiKey: 'sk-secret-9876abcd', modelId: 'custom-model-v1',
  })
  assert.equal(okTest.status, 200)
  assert.equal(okTest.data.ok, true)
  assert.equal(okTest.data.modelsReachable, true)
  assert.equal(okTest.data.chatReachable, true)
  assert.deepEqual(okTest.data.models, ['custom-model-v1'])

  const wrongModel = await call(srv1.baseUrl, '/api/admin/settings/model/test', adm1, 'POST', {
    provider: 'openai_compatible', baseUrl: mockBase, apiKey: 'sk-secret-9876abcd', modelId: 'invalid-model-id',
  })
  assert.equal(wrongModel.data.ok, false)
  assert.equal(wrongModel.data.modelsReachable, true)
  assert.equal(wrongModel.data.chatReachable, false)
  assert.deepEqual(wrongModel.data.models, ['custom-model-v1'])

  const noList = await call(srv1.baseUrl, '/api/admin/settings/model/test', adm1, 'POST', {
    provider: 'openai_compatible', baseUrl: mockBase.replace('/v1', '/no-list'), apiKey: 'sk-secret-9876abcd', modelId: 'custom-model-v1',
  })
  assert.equal(noList.data.ok, true)
  assert.equal(noList.data.modelsReachable, false)
  assert.equal(noList.data.chatReachable, true)

  // 4. Save -> masked response, hot reload in /api/workbench/models & /api/health, and preserve key on blank update
  const saved = await call(srv1.baseUrl, '/api/admin/settings/model', adm1, 'PUT', {
    provider: 'openai_compatible', baseUrl: mockBase, apiKey: 'sk-secret-9876abcd', modelId: 'custom-model-v1', modelLabel: '自定义模型',
  })
  assert.equal(saved.status, 200, saved.raw)
  assert.equal(saved.data.hasApiKey, true)
  assert.equal(saved.data.apiKeyMask, 'sk-s****abcd')
  assert.doesNotMatch(saved.raw, /9876abcd/)

  const healthAfterSave = await call(srv1.baseUrl, '/api/health')
  assert.equal(healthAfterSave.data.modelMode, 'remote')
  const catalogAfterSave = await call(srv1.baseUrl, '/api/workbench/models', emp1)
  assert.equal(catalogAfterSave.data.defaultModelId, 'custom-model-v1')

  const keptKey = await call(srv1.baseUrl, '/api/admin/settings/model', adm1, 'PUT', {
    provider: 'openai_compatible', baseUrl: mockBase, apiKey: '', modelId: 'custom-model-v2',
  })
  assert.equal(keptKey.data.hasApiKey, true)
  assert.equal(keptKey.data.apiKeyMask, 'sk-s****abcd')
  assert.doesNotMatch(keptKey.raw, /9876abcd/)

  const persisted = await readFile(join(temp, 'model-config.json'), 'utf8')
  assert.match(persisted, /custom-model-v2/)
  srv1.server.closeAllConnections?.()
  await srv1.close()

  // 5. Reopen server -> loads persisted isolated file & reset clears it
  srv2 = await startWorkbenchServer({ port: 0, dbPath, knowledgeMode: 'mock', brain })
  const adm2 = await login(srv2.baseUrl, 'admin')
  const reloaded = await call(srv2.baseUrl, '/api/admin/settings/model', adm2)
  assert.equal(reloaded.data.source, 'override')
  assert.equal(reloaded.data.modelId, 'custom-model-v2')
  assert.equal(reloaded.data.apiKeyMask, 'sk-s****abcd')

  const reset = await call(srv2.baseUrl, '/api/admin/settings/model', adm2, 'DELETE')
  assert.equal(reset.status, 200)
  assert.equal(reset.data.source, 'fallback')
  assert.equal(reset.data.hasApiKey, false)
})
