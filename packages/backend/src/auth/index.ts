import type { AuthUser, UserRole } from '@leader/shared'

/** 认证与三角色 RBAC 模块占位（后续实现 scrypt 密码哈希、Cookie 会话及角色守卫）。 */
export interface AuthContext {
  user: AuthUser
}

export function hasRole(user: Pick<AuthUser, 'role'>, allowed: readonly UserRole[]): boolean {
  return allowed.includes(user.role)
}
