import assert from 'node:assert/strict'
import { test } from 'node:test'
import { streamClient } from '../src/ui/client-stream.js'

class FixtureSource extends EventTarget {
  static latest: FixtureSource
  closed = false
  constructor(public url: string) { super(); FixtureSource.latest = this }
  close() { this.closed = true }
  send(type: string, payload?: unknown) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) })) }
}

const load = () => import('data:text/javascript;base64,' + Buffer.from(streamClient).toString('base64'))

test('workbench stream ignores duplicate deltas and restores the authoritative snapshot after SSE interruption', async t => {
  const previous = globalThis.EventSource
  globalThis.EventSource = FixtureSource as unknown as typeof EventSource
  t.after(() => { globalThis.EventSource = previous })
  const { followRun } = await load()
  const rows: Array<{ text: string; trace: unknown[] }> = []
  const final = { id: 'test', status: 'completed', sequence: 3, text: '甲乙丙', trace: [{ phase: 'gating' }] }
  let recovered = false
  let resolveTerminal!: () => void
  const terminal = new Promise<void>(resolve => { resolveTerminal = resolve })
  followRun('test', {
    admin: false,
    async request(path: string) { assert.equal(path, '/api/runs/test'); recovered = true; return final },
    update(snap: (typeof rows)[number], done: boolean) { rows.push(snap); if (done) resolveTerminal() },
    stalled(reason: string) { assert.fail(reason) },
  })
  const source = FixtureSource.latest
  source.send('snapshot', { id: 'test', status: 'running', sequence: 1, text: '甲', trace: [] })
  source.send('delta', { sequence: 2, text: '乙' })
  source.send('delta', { sequence: 2, text: 'should not appear' })
  source.send('trace', { runId: 'test', stepIndex: 1, phase: 'retrieving' })
  source.send('error')
  await terminal
  assert.equal(recovered, true)
  assert.equal(source.closed, true)
  assert.deepEqual(rows.map(row => row.text), ['甲', '甲乙', '甲乙丙'])
  assert.ok(rows.every(row => row.trace.length === 0))
})

test('admin streams show phases; changing a session closes its SSE source', async t => {
  const previous = globalThis.EventSource
  globalThis.EventSource = FixtureSource as unknown as typeof EventSource
  t.after(() => { globalThis.EventSource = previous })
  const { followRun } = await load()
  const session = new AbortController()
  const phases: string[] = []
  followRun('admin-run', {
    admin: true, signal: session.signal,
    async request() { assert.fail('no recovery request expected') },
    update(row: { trace: Array<{ phase: string }> }) { phases.push(...row.trace.map(x => x.phase)) },
    stalled(reason: string) { assert.fail(reason) },
  })
  const source = FixtureSource.latest
  source.send('snapshot', { id: 'admin-run', status: 'running', sequence: 0, text: '', trace: [] })
  source.send('trace', { runId: 'admin-run', stepIndex: 1, phase: 'retrieving' })
  session.abort()
  source.send('trace', { runId: 'admin-run', stepIndex: 2, phase: 'gating' })
  assert.deepEqual(phases, ['retrieving'])
  assert.equal(source.closed, true)
})
