import type { AuthUser } from '@leader/shared'

export { hashPassword, verifyPassword } from './password.js'
export {
  AuthService,
  DEFAULT_SESSION_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  buildClearSessionCookie,
  buildSessionCookie,
  hasRole,
  hashSessionToken,
  parseSessionToken,
  resolveSeedAccounts,
  type AuthMutationResult,
  type AuthServiceErrorResult,
  type AuthSessionIssuedResult,
  type SeedAccountSpec,
} from './service.js'

export interface AuthContext {
  user: AuthUser
}
