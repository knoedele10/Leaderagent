import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))

/** 后端独立业务库路径（与知识库 .data/knowledge.sqlite 物理隔离）。 */
export function resolveWorkbenchDbPath(path = process.env.WORKBENCH_DB_PATH || '.data/workbench.sqlite'): string {
  return path === ':memory:' ? path : resolve(workspaceRoot, path)
}
