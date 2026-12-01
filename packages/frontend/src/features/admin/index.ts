import type { AuthUser, MaterialRecord, ModelCatalogResponse } from '@leader/shared'

/** 管理员后台（/admin/*）占位：用户与角色管理、素材投递、模型状态查看。 */
export interface AdminWorkspaceState {
  users: AuthUser[]
  materials: MaterialRecord[]
  models: ModelCatalogResponse | null
}
