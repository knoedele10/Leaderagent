import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { createVectorRefresh } from '../src/brain-bridge/vector-refresh.js'

async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await sleep(35)
  }
  throw new Error('timed out waiting for vector refresh')
}

test('refresh requests coalesce, retry briefly and abort on close', async t => {
  let calls = 0
  let signal: AbortSignal | undefined
  const task = createVectorRefresh(async abort => {
    signal = abort
    calls++
    return { ok: true, value: { status: calls === 1 ? 'offline' : 'ready' } }
  }, { debounceMs: 5, retryMs: [10] })
  t.after(task.close)
  task.schedule(); task.schedule(); task.schedule()
  await eventually(() => calls === 2)
  await sleep(50)
  assert.equal(calls, 2)
  task.close()
  assert.equal(signal?.aborted, true)
  task.schedule()
  await sleep(20)
  assert.equal(calls, 2)
})

test('Python publication precedes loopback embedding completion; drafts are not sent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'brain-async-vector-'))
  const requests: string[][] = []
  let release = () => {}
  const gated = new Promise<void>(resolve => { release = resolve })
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] }
    requests.push(input)
    await gated
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }))
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  const previous = process.env.WORKBENCH_EMBED_URL
  process.env.WORKBENCH_EMBED_URL = `http://127.0.0.1:${address.port}/v1`
  const bridge = createBrainBridge({ enabled: true, brainDir: root, refreshEmbeddings: true })
  t.after(async () => {
    release()
    bridge.close?.()
    if (previous === undefined) delete process.env.WORKBENCH_EMBED_URL
    else process.env.WORKBENCH_EMBED_URL = previous
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const draft = await bridge.ingest({ kind: 'interview', leaderId: 'leader-1', sourceId: 'meeting-1',
    text: '{"text":"以后交接先核对轮值负责人","visibility":"public"}' })
  assert.ok(draft.ok)
  await sleep(220)
  assert.equal(requests.length, 0)
  const approval = await bridge.resolveWhisper({ whisperId: draft.value.whisper_ids[0]!,
    decision: 'adopt_new', leaderId: 'leader-1', note: '确认' })
  assert.ok(approval.ok)
  const beforeEmbedding = await bridge.query({ query: '交接轮值负责人', viewerRole: 'employee' })
  assert.ok(beforeEmbedding.ok && beforeEmbedding.value.matched_cards.some(c => c.id === approval.value.cardId))
  await eventually(() => requests.some(batch => batch.some(text => text.includes('核对轮值负责人'))))
  let compiled = false
  const foreground = bridge.compile().then(reply => { compiled = true; return reply })
  await sleep(220)
  assert.equal(compiled, false, 'a foreground build must wait for the active embedding writer')
  release()
  assert.equal((await foreground).ok, true)
  await eventually(async () => {
    const index = await readFile(join(root, 'graph', 'embeddings.json'), 'utf8').catch(() => '')
    return index.includes(approval.value.cardId)
  })
})
