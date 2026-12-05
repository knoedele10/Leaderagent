import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createModelGateway, createModelSettingsStore, loadModelGatewayConfig } from '../src/agent/index.js'
import { stripThinkingBlocks } from '../src/agent/model-codec.js'

test('vendor secrets are limited to the matching host and never inherited by local models', t => {
  const env = ['WORKBENCH_MODEL_PROVIDER', 'WORKBENCH_MODEL_URL', 'WORKBENCH_MODEL_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY'] as const
  const saved = new Map(env.map(k => [k, process.env[k]]))
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  delete process.env.WORKBENCH_MODEL_API_KEY
  process.env.DEEPSEEK_API_KEY = 'key-deepseek-fixture'
  process.env.OPENAI_API_KEY = 'key-openai-fixture'
  for (const [provider, url, key] of [
    ['ollama', 'http://127.0.0.2:1234/v1', undefined],
    ['deepseek', 'https://api.deepseek.com/v1', 'key-deepseek-fixture'],
    ['openai_compatible', 'https://api.openai.com/v1', 'key-openai-fixture'],
    ['deepseek', 'https://model-proxy.example/v1', undefined],
  ] as const) {
    process.env.WORKBENCH_MODEL_PROVIDER = provider
    process.env.WORKBENCH_MODEL_URL = url
    assert.equal(loadModelGatewayConfig().apiKey, key)
  }
})

test('saved credentials are endpoint-bound, atomic, and retain a model on partial updates', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'model-config-atomic-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'model-config.json'), dbPath = join(folder, 'workbench.db')
  const store = createModelSettingsStore({ dbPath })
  store.save({ provider: 'deepseek', apiKey: 'credential-fixture', modelId: 'deepseek-flash' })
  assert.throws(() => store.save({ baseUrl: 'https://api.deepseek.com/another-path' }), /API Key/)
  assert.throws(() => store.save({ apiKey: '\r\nnot-a-key' }), /非法/)
  assert.throws(() => store.save({ modelId: 'local-leader-twin' }), /只能用于内置/)
  store.save({ modelLabel: '我的对话模型' })
  assert.equal(store.getView().modelId, 'deepseek-flash')
  assert.equal(createModelSettingsStore({ dbPath }).getView().modelLabel, '我的对话模型')
  assert.match(await readFile(file, 'utf8'), /deepseek-flash/)
  assert.deepEqual(await readdir(folder), ['model-config.json'])
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
})

test('the admin-selected cloud model accepts public candidate selection and text, never local-only leader tone', async () => {
  const store = createModelSettingsStore({ dbPath: ':memory:' })
  const endpoint = 'https://api.deepseek.com/v1'
  const requests: Array<{ model: string; stream: boolean; response_format?: object; messages: unknown[] }> = []
  const gateway = createModelGateway(() => store.getGatewayConfig(), async (url, init, local) => {
    assert.equal(local, false)
    assert.equal(url, `${endpoint}/chat/completions`)
    assert.equal(init.headers?.Authorization, 'Bearer admin-fixture-key')
    const body = JSON.parse(init.body!)
    requests.push(body)
    if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"公开回复。"}}]}\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    })
    return Response.json({ choices: [{ message: { content: body.response_format ? '{"order":[1]}' : '公开回复。' } }] })
  })
  store.save({ provider: 'deepseek', apiKey: 'admin-fixture-key', modelId: 'admin-selected-model' })
  assert.equal(gateway.canUseLocalModel?.(), false)
  const candidates = { modelId: 'stale-client-model', systemPrompt: '从公开候选选择，只返回 JSON。',
    userPrompt: JSON.stringify({ candidates: [{ index: 0, action: '核对记录' }, { index: 1, action: '确认责任人' }] }) }
  assert.deepEqual(await gateway.completeJson<{ order: number[] }>(candidates), { order: [1] })
  assert.deepEqual(requests[0]?.response_format, { type: 'json_object' })
  assert.equal(await gateway.completeCloudText!(candidates), '公开回复。')
  const chunks: string[] = []
  assert.equal(await gateway.streamText({ ...candidates, onDelta(chunk) { chunks.push(chunk) } }), '公开回复。')
  assert.deepEqual(chunks, ['公开回复。'])

  const privateTone = { ...candidates, localOnly: true, userPrompt: '仅限本地的领导私密语气提示' }
  assert.equal(await gateway.completeJson(privateTone), null)
  assert.equal(await gateway.completeCloudText!(privateTone), null)
  assert.equal(await gateway.streamText({ ...privateTone, onDelta() { assert.fail('private tone streamed') } }), null)
  assert.deepEqual(requests.map(({ model, stream }) => [model, stream]), [
    ['admin-selected-model', false], ['admin-selected-model', false], ['admin-selected-model', true],
  ])
  assert.doesNotMatch(JSON.stringify(requests), /领导私密语气提示/)
})

test('an environment-only cloud endpoint is not authorized for online inference', async () => {
  const gateway = createModelGateway(() => ({ baseUrl: 'https://api.deepseek.com/v1', modelId: 'env-model',
    modelLabel: 'fixture', apiKey: 'env-fixture-key', supportsImage: false }), () => assert.fail('unauthorized cloud call'))
  const prompts = { systemPrompt: 'test', userPrompt: 'public question' }
  assert.equal(await gateway.completeJson(prompts), null)
  assert.equal(await gateway.completeCloudText!(prompts), null)
  assert.equal(await gateway.streamText({ ...prompts, onDelta() {} }), null)
})

test('a valid JSON null provider response has no completion', async () => {
  const gateway = createModelGateway(() => ({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'fixture', modelLabel: 'fixture', supportsImage: false }),
    async () => Response.json(null))
  assert.equal(await gateway.completeJson({ systemPrompt: 'test', userPrompt: 'test' }), null)
})

test('an unfinished reasoning block is not a successful visible response', () => {
  assert.equal(stripThinkingBlocks('<think>准备回复 {"not":"an answer"}'), '')
  assert.equal(stripThinkingBlocks('<think>hidden</think> OK'), 'OK')
})
