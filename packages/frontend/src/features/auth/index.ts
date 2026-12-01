import type { AuthUser, UserRole } from '@leader/shared'

/** 认证与角色路由守卫骨架（对应 /login、/register 与三角色可见菜单配置）。 */
export type NavItemId = 'chat' | 'interview' | 'review' | 'admin_users' | 'admin_materials' | 'admin_models'

const roleMenus: Record<UserRole, readonly NavItemId[]> = {
  employee: ['chat'],
  leader: ['chat', 'interview', 'review'],
  admin: ['chat', 'admin_users', 'admin_materials', 'admin_models'],
}

export function visibleNavItems(user: Pick<AuthUser, 'role'> | null): readonly NavItemId[] {
  return user ? roleMenus[user.role] : []
}
