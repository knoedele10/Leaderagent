import { createHash, randomBytes } from 'node:crypto'
import type { ApiError, AuthUser, LoginRequest, RegisterRequest, UserRole } from '@leader/shared'
import type { WorkbenchStore } from '../store/workbench-store.js'
import { hashPassword, verifyPassword } from './password.js'

export const SESSION_COOKIE_NAME = 'leader_session'
export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60

export interface AuthServiceErrorResult {
  ok: false
  status: number
  error: ApiError
}

export interface AuthSessionIssuedResult {
  ok: true
  user: AuthUser
  rawToken: string
}

export type AuthMutationResult = AuthSessionIssuedResult | AuthServiceErrorResult

export interface SeedAccountSpec {
  id: string
  username: string
  password: string
  displayName: string
  role: UserRole
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{3,32}$/

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex')
}

export function parseSessionToken(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null
  const pairs = cookieHeader.split(';')
  for (const pair of pairs) {
    const idx = pair.indexOf('=')
    if (idx === -1) continue
    const key = pair.slice(0, idx).trim()
    if (key !== SESSION_COOKIE_NAME) continue
    const value = pair.slice(idx + 1).trim()
    if (!value) return null
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return null
}

export function buildSessionCookie(rawToken: string, maxAgeSeconds = DEFAULT_SESSION_TTL_SECONDS): string {
  const attributes = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ]
  if (process.env.COOKIE_SECURE === 'true') {
    attributes.push('Secure')
  }
  return attributes.join('; ')
}

export function buildClearSessionCookie(): string {
  const attributes = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  if (process.env.COOKIE_SECURE === 'true') {
    attributes.push('Secure')
  }
  return attributes.join('; ')
}

export function resolveSeedAccounts(): SeedAccountSpec[] {
  const sharedSeed = process.env.LEADER_SEED_PASSWORD?.trim()
  return [
    {
      id: 'seed_admin_01',
      username: 'admin',
      password: process.env.LEADER_ADMIN_PASSWORD?.trim() || sharedSeed || 'Admin@123456',
      displayName: '系统管理员',
      role: 'admin',
    },
    {
      id: 'seed_leader_01',
      username: 'leader',
      password: process.env.LEADER_USER_PASSWORD?.trim() || sharedSeed || 'Leader@123456',
      displayName: '张总（领导本尊）',
      role: 'leader',
    },
    {
      id: 'seed_employee_01',
      username: 'employee',
      password: process.env.LEADER_EMPLOYEE_PASSWORD?.trim() || sharedSeed || 'Employee@123456',
      displayName: '李明（课程顾问）',
      role: 'employee',
    },
  ]
}

export function hasRole(user: Pick<AuthUser, 'role'>, allowed: readonly UserRole[]): boolean {
  return allowed.includes(user.role)
}

export class AuthService {
  private readonly sessionTtlSeconds: number

  constructor(
    private readonly store: WorkbenchStore,
    options?: { sessionTtlSeconds?: number },
  ) {
    this.sessionTtlSeconds = options?.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS
  }

  seedDefaultAccounts(accounts = resolveSeedAccounts()): AuthUser[] {
    const seeded: AuthUser[] = []
    for (const account of accounts) {
      const existing = this.store.findUserByUsername(account.username)
      if (existing) {
        seeded.push(existing.user)
        continue
      }
      const created = this.store.createUser({
        id: account.id,
        username: account.username,
        passwordHash: hashPassword(account.password),
        displayName: account.displayName,
        role: account.role,
        status: 'active',
      })
      if (created.created) {
        seeded.push(created.user)
      }
    }
    return seeded
  }

  registerEmployee(payload: RegisterRequest): AuthMutationResult {
    const username = typeof payload.username === 'string' ? payload.username.trim() : ''
    const password = typeof payload.password === 'string' ? payload.password : ''
    const displayName = typeof payload.displayName === 'string' ? payload.displayName.trim() : ''

    if (!USERNAME_PATTERN.test(username)) {
      return {
        ok: false,
        status: 400,
        error: {
          code: 'INVALID_INPUT',
          message: '用户名须为 3-32 位字母、数字或 ._- 字符。',
        },
      }
    }
    if (password.length < 6 || password.length > 128) {
      return {
        ok: false,
        status: 400,
        error: {
          code: 'INVALID_INPUT',
          message: '密码长度须为 6-128 位字符。',
        },
      }
    }
    if (displayName.length < 1 || displayName.length > 40) {
      return {
        ok: false,
        status: 400,
        error: {
          code: 'INVALID_INPUT',
          message: '昵称长度须为 1-40 个字符。',
        },
      }
    }

    const inserted = this.store.createUser({
      username,
      passwordHash: hashPassword(password),
      displayName,
      // 公开注册强制锁定为 employee，忽略任何客户端越权字段
      role: 'employee',
      status: 'active',
    })

    if (!inserted.created) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'REQUEST_CONFLICT',
          message: '该用户名已被占用，请更换后重试。',
        },
      }
    }

    const rawToken = this.issueSession(inserted.user.id)
    return { ok: true, user: inserted.user, rawToken }
  }

  login(payload: LoginRequest): AuthMutationResult {
    const username = typeof payload.username === 'string' ? payload.username.trim() : ''
    const password = typeof payload.password === 'string' ? payload.password : ''

    if (!username || !password) {
      return {
        ok: false,
        status: 400,
        error: {
          code: 'INVALID_INPUT',
          message: '请输入用户名和密码。',
        },
      }
    }

    const record = this.store.findUserByUsername(username)
    if (!record || !verifyPassword(password, record.passwordHash)) {
      return {
        ok: false,
        status: 401,
        error: {
          code: 'UNAUTHORIZED',
          message: '账号或密码错误。',
        },
      }
    }

    if (record.user.status !== 'active') {
      return {
        ok: false,
        status: 403,
        error: {
          code: 'FORBIDDEN',
          message: '当前账号已被停用，请联系管理员。',
        },
      }
    }

    const rawToken = this.issueSession(record.user.id)
    return { ok: true, user: record.user, rawToken }
  }

  authenticateCookie(cookieHeader: string | undefined): AuthUser | null {
    const rawToken = parseSessionToken(cookieHeader)
    if (!rawToken) return null
    const tokenHash = hashSessionToken(rawToken)
    const active = this.store.findActiveSessionUser(tokenHash)
    return active?.user ?? null
  }

  logout(cookieHeader: string | undefined): void {
    const rawToken = parseSessionToken(cookieHeader)
    if (!rawToken) return
    this.store.deleteSession(hashSessionToken(rawToken))
  }

  private issueSession(userId: string): string {
    const rawToken = randomBytes(32).toString('base64url')
    const tokenHash = hashSessionToken(rawToken)
    const expiresAt = new Date(Date.now() + this.sessionTtlSeconds * 1000).toISOString()
    this.store.createSession({ tokenHash, userId, expiresAt })
    return rawToken
  }
}
