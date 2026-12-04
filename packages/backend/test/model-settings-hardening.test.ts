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

test('a valid JSON null provider response has no completion', async () => {
  const gateway = createModelGateway(() => ({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'fixture', modelLabel: 'fixture', supportsImage: false }),
    async () => Response.json(null))
  assert.equal(await gateway.completeJson({ systemPrompt: 'test', userPrompt: 'test' }), null)
})

test('an unfinished reasoning block is not a successful visible response', () => {
  assert.equal(stripThinkingBlocks('<think>准备回复 {"not":"an answer"}'), '')
  assert.equal(stripThinkingBlocks('<think>hidden</think> OK'), 'OK')
})
