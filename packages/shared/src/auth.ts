/** 三角色 RBAC 角色枚举。 */
export const USER_ROLES = ['employee', 'leader', 'admin'] as const
export type UserRole = (typeof USER_ROLES)[number]

/** 账号启用状态。 */
export type AccountStatus = 'active' | 'disabled'

/** 当前登录用户信息。 */
export interface AuthUser {
  id: string
  username: string
  displayName: string
  role: UserRole
  status: AccountStatus
  createdAt: string
}

export interface LoginRequest {
  username: string
  password: string
}

/** 公开注册固定默认创建 employee 角色，不允许自选高权限角色。 */
export interface RegisterRequest {
  username: string
  password: string
  displayName: string
}

export interface AuthSessionResponse {
  user: AuthUser
}

export interface AdminUpdateUserRequest {
  role?: UserRole
  status?: AccountStatus
  displayName?: string
}

export interface AdminResetPasswordRequest {
  newPassword: string
}

export interface CreateUserRequest {
  username: string
  password: string
  displayName: string
  role: UserRole
}

export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'REQUEST_CONFLICT'
  | 'RUN_ACTIVE'
  | 'AGENT_TIMEOUT'
  | 'INTERNAL_ERROR'

export interface ApiError {
  code: ErrorCode
  message: string
}

export interface ApiErrorEnvelope {
  error: ApiError
}
