import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'

test('serves the same-origin workbench with a strict CSP and an exact asset allowlist', async t => {
  const srv = await startWorkbenchServer({ port: 0, dbPath: ':memory:', seedDefaultUsers: false })
  t.after(() => srv.close())
  const request = (path: string, options?: RequestInit) => fetch(srv.baseUrl + path, options)
  const home = await request('/', { redirect: 'manual' })
  assert.equal(home.status, 302)
  assert.equal(home.headers.get('location'), '/app')
  const page = await request('/app')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  const csp = page.headers.get('content-security-policy') ?? ''
  assert.match(csp, /script-src 'self'/)
  assert.match(csp, /style-src 'self'/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.doesNotMatch(csp, /unsafe-/)
  const html = await page.text()
  assert.match(html, /id="auth-form"/)
  assert.doesNotMatch(html, /(?:Leader|Admin|Employee)@|\bonclick=/i)
  assert.ok([...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].every(match => !match[1]?.trim()))
  const assets = ['/app/app.js', '/app/chat.js', '/app/ops.js', '/app/dom.js', '/app/stream.js', '/app/dialogs.js',
    '/app/leader.js', '/app/admin.js', '/app/cards.js', '/app/trace.js', '/app/settings.js', '/app/memory.js',
    '/app/styles.css', '/app/icon.svg']
  for (const path of assets) {
    const res = await request(path)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    const body = await res.text()
    assert.ok(body.length)
    if (path.endsWith('.js')) {
      const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: body })
      assert.equal(checked.status, 0, String(checked.stderr))
      assert.doesNotMatch(body, /(?:Leader|Admin|Employee)@|\.innerHTML\s*=/)
    }
  }
  assert.equal((await request('/app/unknown.js')).status, 404)
  assert.equal((await request('/app', { method: 'POST' })).status, 404)
  assert.equal((await request('/api/health')).status, 200)
})
