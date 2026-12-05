import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { createArtifactLoader } from '../src/brain-bridge/artifact-loader.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('real Python bridge handles absent brain, captures approval and loads public artifacts', async t => {
  const brainDir = await mkdtemp(join(tmpdir(), 'leader-bridge-'))
  t.after(() => rm(brainDir, { recursive: true, force: true }))
  const bridge = createBrainBridge({ enabled: true, brainDir })
  const request = { query: '交接先看什么？', viewerRole: 'employee' } as const
  assert.equal((await bridge.query(request)).ok, false)
  const input = await bridge.ingest({ kind: 'interview', sourceId: 'meeting-1', leaderId: 'leader-1',
    text: '{"text":"以后交接先核对轮值责任人","visibility":"public"}' })
  assert.equal(input.ok, true)
  if (!input.ok) return
  const [whisperId] = input.value.whisper_ids
  assert.ok(whisperId)
  assert.equal((await bridge.listWhispers()).ok, true)
  assert.equal((await bridge.resolveWhisper({ whisperId, leaderId: 'leader-1', decision: 'adopt_new', note: '已确认' })).ok, true)
  const query = await bridge.query(request)
  assert.equal(query.ok, true)
  if (query.ok) assert.equal(query.value.private_cards.length, 0)
  const compiled = await bridge.artifacts('employee', [])
  assert.equal(compiled.ok && compiled.value.prompt.includes('先核对轮值责任人'), true)
  assert.equal((await bridge.compile()).ok, true)
})

test('bridge caps concurrency, time, output and reports configuration failures safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leader-bridge-limit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'analysis_agent'))
  await writeFile(join(dir, 'analysis_agent', 'cli.py'), 'import time\ntime.sleep(5)\n')
  const request = { query: 'question', viewerRole: 'employee' } as const
  const slow = createBrainBridge({ enabled: true, pythonDir: dir, maxConcurrent: 1, queryTimeoutMs: 100 })
  const pending = slow.query(request)
  assert.deepEqual(await slow.query(request), { ok: false, reason: 'busy' })
  assert.deepEqual(await pending, { ok: false, reason: 'timeout' })
  await writeFile(join(dir, 'analysis_agent', 'cli.py'), 'print("x" * 4096)\n')
  const noisy = createBrainBridge({ enabled: true, pythonDir: dir, outputLimit: 32 })
  assert.deepEqual(await noisy.query(request), { ok: false, reason: 'invalid_reply' })
  assert.deepEqual(await createBrainBridge({ enabled: false }).query(request), { ok: false, reason: 'disabled' })
  const ctrl = new AbortController()
  ctrl.abort()
  assert.deepEqual(await noisy.query({ ...request, signal: ctrl.signal }), { ok: false, reason: 'aborted' })
})

test('only the build channel uses a 120-second write timeout', async t => {
  const clock = t.mock.method(globalThis, 'setTimeout')
  // Node exits immediately on the Python CLI flags; only the scheduled deadlines matter here.
  const bridge = createBrainBridge({ enabled: true, pythonBin: process.execPath, pythonDir: tmpdir(),
    queryTimeoutMs: 1234, writeTimeoutMs: 2345, refreshEmbeddings: false })
  await bridge.build()
  await bridge.query({ query: 'question', viewerRole: 'employee' })
  await bridge.compile()
  assert.deepEqual(clock.mock.calls.map(call => call.arguments[1]), [120_000, 1234, 2345])
})

test('manifest reader filters paths and fails closed on an incomplete hot update', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leader-artifacts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'prompts'))
  await mkdir(join(dir, 'skills'))
  const publicPath = 'prompts/employee_system_prompt.md'
  const privatePath = 'prompts/leader_system_prompt.md'
  const skillPath = 'skills/SKILL-TEST.md'
  async function manifest(publicText: string) {
    const artifacts = { [publicPath]: sha(publicText), [privatePath]: sha('secret'), [skillPath]: sha('public skill') }
    await writeFile(join(dir, 'prompts/prompt_manifest.json'), JSON.stringify({ version: sha(publicText), artifacts }))
  }
  await writeFile(join(dir, publicPath), 'public v1')
  await writeFile(join(dir, skillPath), 'public skill')
  await manifest('public v1')
  const load = createArtifactLoader(dir)
  assert.deepEqual(await load('employee', ['../prompts/leader_system_prompt', 'SKILL-TEST']),
    { ok: true, value: { version: sha('public v1'), prompt: 'public v1', skills: ['public skill'] } })
  assert.equal((await load('leader', [])).ok, false)
  await manifest('public v2')
  assert.equal((await load('employee', [])).ok, false)
  await writeFile(join(dir, publicPath), 'public v2')
  assert.deepEqual(await load('employee', []), { ok: true, value: { version: sha('public v2'), prompt: 'public v2', skills: [] } })
})
