import assert from 'node:assert/strict'
import test from 'node:test'
import type { ApiErrorEnvelope, AuthSessionResponse } from '@leader/shared'
import { startWorkbenchServer } from '../src/app.js'

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'expected Set-Cookie header')
  const first = setCookieHeader.split(';')[0]
  assert.ok(first, 'expected cookie name=value')
  return first
}

test('auth RBAC: seeded three roles, employee-locked registration, disabled lockout, and logout', async () => {
  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  try {
    // 1. Unauthenticated /api/auth/me returns 401 UNAUTHORIZED
    const unauthMe = await fetch(`${srv.baseUrl}/api/auth/me`)
    assert.equal(unauthMe.status, 401)
    const unauthBody = (await unauthMe.json()) as ApiErrorEnvelope
    assert.equal(unauthBody.error.code, 'UNAUTHORIZED')

    // 2. Seeded accounts login across all three roles
    for (const [username, password, expectedRole] of [
      ['admin', 'Admin@123456', 'admin'],
      ['leader', 'Leader@123456', 'leader'],
      ['employee', 'Employee@123456', 'employee'],
    ] as const) {
      const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      assert.equal(loginRes.status, 200)
      const cookie = extractCookiePair(loginRes.headers.get('set-cookie'))
      const loginBody = (await loginRes.json()) as AuthSessionResponse
      assert.equal(loginBody.user.username, username)
      assert.equal(loginBody.user.role, expectedRole)

      const meRes = await fetch(`${srv.baseUrl}/api/auth/me`, {
        headers: { Cookie: cookie },
      })
      assert.equal(meRes.status, 200)
      const meBody = (await meRes.json()) as AuthSessionResponse
      assert.equal(meBody.user.role, expectedRole)

      const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie },
      })
      assert.equal(logoutRes.status, 200)

      const afterLogoutMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
        headers: { Cookie: cookie },
      })
      assert.equal(afterLogoutMe.status, 401)
    }

    // 3. Public registration forcibly assigns employee role even if client passes role: 'admin'
    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'new_sales_01',
        password: 'Password123',
        displayName: '新来的顾问',
        role: 'admin',
      }),
    })
    assert.equal(regRes.status, 201)
    const regCookie = extractCookiePair(regRes.headers.get('set-cookie'))
    const regBody = (await regRes.json()) as AuthSessionResponse
    assert.equal(regBody.user.role, 'employee')
    assert.equal(regBody.user.status, 'active')

    // Duplicate registration returns 409 REQUEST_CONFLICT
    const dupRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'new_sales_01',
        password: 'Password123',
        displayName: '重复顾问',
      }),
    })
    assert.equal(dupRes.status, 409)
    const dupBody = (await dupRes.json()) as ApiErrorEnvelope
    assert.equal(dupBody.error.code, 'REQUEST_CONFLICT')

    // 4. Disabled account invalidates active cookie (401 on /me) and blocks login (403 FORBIDDEN)
    srv.app.store.updateUser(regBody.user.id, { status: 'disabled' })
    const disabledMe = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: regCookie },
    })
    assert.equal(disabledMe.status, 401)

    const disabledLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'new_sales_01',
        password: 'Password123',
      }),
    })
    assert.equal(disabledLogin.status, 403)
    const disabledBody = (await disabledLogin.json()) as ApiErrorEnvelope
    assert.equal(disabledBody.error.code, 'FORBIDDEN')
  } finally {
    await srv.close()
  }
})
