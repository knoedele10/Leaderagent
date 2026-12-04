import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const server = fileURLToPath(new URL('../src/server.ts', import.meta.url))

test('the standalone service only creates demo accounts for opt-in loopback non-production runs', async t => {
  const cases = [ ['production', 'true', 0], ['development', '', 0], ['development', 'true', 3] ] as const
  for (const [environment, flag, expectedUsers] of cases) await t.test(environment + ':' + (flag || 'default'), async sub => {
    const root = await mkdtemp(join(tmpdir(), 'leader-ui-entry-'))
    const workbench = join(root, 'workbench.sqlite')
    const processHandle = spawn(process.execPath, ['--import', 'tsx', server], {
      env: { ...process.env, NODE_ENV: environment, HOST: '127.0.0.1', PORT: '0', KNOWLEDGE_MODE: 'service',
        KNOWLEDGE_DB_PATH: join(root, 'knowledge.sqlite'), WORKBENCH_DB_PATH: workbench, WORKBENCH_BRAIN_DIR: join(root, 'brain'),
        WORKBENCH_SEED_DEFAULT_USERS: flag, WORKBENCH_BRAIN_EMBED_REFRESH: 'disabled', KNOWLEDGE_PILOT_MANIFEST: '' },
      stdio: ['ignore','pipe','pipe'],
    })
    sub.after(async () => {
      if (processHandle.exitCode === null && processHandle.signalCode === null) {
        const closed = once(processHandle, 'exit'); processHandle.kill(); await closed
      }
      await rm(root, { recursive:true, force:true })
    })
    const base = await new Promise<string>((resolve, reject) => {
      let log = '', errors = ''
      const timeout = setTimeout(() => reject(new Error('Dev server did not start: ' + errors)), 10000)
      processHandle.stderr.on('data', chunk => { if (errors.length < 2400) errors += chunk })
      processHandle.stdout.on('data', chunk => {
        log += chunk
        const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(log)
        if (match?.[1]) { clearTimeout(timeout); resolve(match[1]) }
      })
      processHandle.once('error', error => { clearTimeout(timeout); reject(error) })
      processHandle.once('exit', () => { clearTimeout(timeout); reject(new Error('Server exited: ' + errors)) })
    })
    const db = new DatabaseSync(workbench, { readOnly: true })
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get()?.n, expectedUsers) }
    finally { db.close() }
    const page = await fetch(base + '/app')
    assert.equal(page.status, 200); await page.text()
    const ready = await fetch(base + '/api/ready')
    assert.equal(ready.status, 503)
    assert.equal((await ready.json()).reason, 'empty_library')
  })
})
