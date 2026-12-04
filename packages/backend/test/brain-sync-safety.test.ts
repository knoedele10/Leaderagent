import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { queueBrainWrite } from '../src/brain-bridge/write-queue.js'
import { attachBrainKnowledgeSync, openLiveKnowledge } from '../src/knowledge-adapter/live-knowledge.js'

test('foreground Brain writes to one directory remain FIFO even when a writer fails', async () => {
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const first = queueBrainWrite('same-directory', async () => {
    order.push('first'); await gate; order.push('closed'); throw new Error('write failed')
  })
  const second = queueBrainWrite('same-directory', async () => { order.push('second'); return true })
  await queueBrainWrite('other-directory', async () => { order.push('different') })
  assert.deepEqual(order, ['first', 'different'])
  release()
  await assert.rejects(first, /write failed/)
  assert.equal(await second, true)
  assert.deepEqual(order, ['first', 'different', 'closed', 'second'])
})

test('a manual auto build advances the sync fingerprint before the next query can replace it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'leader-brain-sync-'))
  const live = openLiveKnowledge(join(root, 'knowledge.db'))
  t.after(async () => { live.close(); await rm(root, { recursive: true, force: true }) })
  await live.importAdminMarkdown('---\nid: fingerprint\nversion: 1\ntitle: 交接模板\nsource: 合成\nstatus: reviewed\nkind: fact\n---\n\n## 记录\n先核对交接清单。')
  let finish!: () => void
  const compiling = new Promise<void>(resolve => { finish = resolve })
  const modes: string[] = []
  const worker = { ...createBrainBridge({ enabled: true, brainDir: join(root, 'brain') }),
    async build(input) {
      modes.push(input?.mode ?? '')
      await compiling
      return { ok: true, value: { sourceMode: 'sqlite' } } as const
    },
    async query() { return { ok: false, reason: 'unavailable' } as const },
  } satisfies import('../src/brain-bridge/types.js').BrainBridge
  const built = attachBrainKnowledgeSync(worker, live)
  const manual = built.brain.build!({ dbPath: live.dbPath, mode: 'auto' })
  const concurrent = built.brain.query({ query: '交接', viewerRole: 'employee' })
  finish()
  assert.equal((await manual).ok, true)
  await concurrent
  assert.equal(await built.sync(), 'unchanged')
  assert.deepEqual(modes, ['auto'])
  const reopened = attachBrainKnowledgeSync(worker, live)
  assert.equal(await reopened.sync(), 'unchanged')
  assert.deepEqual(modes, ['auto'])
  assert.equal(live.store.withdraw('fingerprint', '1'), true)
  assert.equal(live.fingerprint(), '')
  assert.equal(await reopened.sync(), 'synced')
  assert.equal(modes.length, 2)
  assert.equal(await attachBrainKnowledgeSync(worker, live).sync(), 'unchanged')
})

test('Stage 2 auto compile stays intact on first query when the knowledge DB has never had records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'leader-brain-empty-'))
  const live = openLiveKnowledge(join(root, 'knowledge.db'))
  t.after(async () => { live.close(); await rm(root, { recursive: true, force: true }) })
  const compiled: string[] = []
  const { brain } = attachBrainKnowledgeSync({ ...createBrainBridge({ enabled: true, brainDir: join(root, 'brain') }),
    async build() { assert.fail('empty Stage 2 must not trigger a KB build') },
    async compile(input) { compiled.push(input?.mode ?? ''); return { ok: true, value: true } },
    async query() { return { ok: false, reason: 'unavailable' } },
  }, live)
  await brain.compile({ mode: 'auto' })
  await brain.query({ query: '交接', viewerRole: 'employee' })
  assert.deepEqual(compiled, ['auto'])
})
