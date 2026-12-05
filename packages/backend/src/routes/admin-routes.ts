import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthUser, AccountStatus, UserRole } from '@leader/shared'
import type { ModelSettingsStore } from '../agent/index.js'
import { hashPassword } from '../auth/index.js'
import { MAX_MATERIAL_BYTES, type BrainBridge, type BrainMaterialKind } from '../brain-bridge/index.js'
import type { KnowledgeSyncOutcome, LiveKnowledgeRuntime } from '../knowledge-adapter/live-knowledge.js'
import type { WorkbenchStore } from '../store/index.js'
import type { StoredMaterial, OpsStore } from '../store/ops-store.js'
import { createAdminBrainRoutes } from './admin-brain.js'
import { finishKnowledgeMaterial, ingestSmartMaterial, SMART_KINDS } from './admin-distill.js'
import { createAdminSettingsRoutes } from './admin-settings.js'
import { boundedText, conflict, invalid, missing, offline, readMaterial, readOpsJson, segment, sendOps } from './ops-http.js'

const mapping = { policy: 'document', meeting: 'interview', chat_log: 'chat_log', other: 'document' } as const
function materialText(payload: Record<string, unknown>): string {
  if (payload.leaderId !== undefined || payload.leader_id !== undefined) return invalid('管理员不能代填领导身份。')
  const value = Array.isArray(payload.entries) ? JSON.stringify({ entries: payload.entries }) : payload.content
  if (typeof value !== 'string' || !value.trim() || value.includes('\u0000')
    || (Array.isArray(payload.entries) && value.includes('\\u0000')) || Buffer.byteLength(value, 'utf8') > MAX_MATERIAL_BYTES) {
    return invalid('请上传有效的原始素材（最大 1 MiB）。')
  }
  return value
}
const publicMaterial = ({ sourceId: _internal, processingRoute: _route, error, ...item }: StoredMaterial) => ({ ...item, ...(error ? { error } : {}) })
const allowedExtension = /\.(md|markdown|txt|json)$/i

export function createAdminRoutes({
  store, ops, brain, liveKnowledge, syncKnowledge, modelSettings,
}: {
  store: WorkbenchStore; ops: OpsStore; brain: BrainBridge
  liveKnowledge?: LiveKnowledgeRuntime; syncKnowledge?: () => Promise<KnowledgeSyncOutcome>
  modelSettings?: ModelSettingsStore
}) {
  const handleBrain = createAdminBrainRoutes({ store, brain, liveKnowledge })
  const handleSettings = createAdminSettingsRoutes(modelSettings)
  async function process(record: StoredMaterial, text?: string) {
    if (!ops.claimMaterial(record.id)) return conflict('素材正在处理或已处理。')
    try {
      if (record.processingRoute === 'knowledge_sqlite' || /^已写入(?:正式知识库|知识库|条款规则).*同步失败/u.test(record.error ?? '')) {
        if (!syncKnowledge) return offline()
        await finishKnowledgeMaterial(ops, record.id, record.id, syncKnowledge)
        return publicMaterial(ops.material(record.id)!)
      }
      const receipt = await brain.receipt({ requestId: record.id })
      if (!receipt.ok) return offline()
      let result = receipt.value.ingest
      if (result) {
        if (!(await brain.compile()).ok) return offline()
      } else {
        if (!text) return invalid('未找到已入账记录，请重新上传原始素材。')
        const kind: BrainMaterialKind = record.processingRoute ?? mapping[record.kind]
        const submitted = await brain.ingest({ text, kind, sourceId: record.sourceId, requestId: record.id })
        if (!submitted.ok) {
          ops.finishMaterial(record.id, null, '素材处理失败，请核对格式或重试。')
          return publicMaterial(ops.material(record.id)!)
        }
        result = submitted.value
      }
      ops.finishMaterial(record.id, result, result.skipped ? '有条目未获可核验的已审核出处。' : undefined)
      return publicMaterial(ops.material(record.id)!)
    } catch (error) {
      ops.finishMaterial(record.id, null, '素材未处理完，请重试；若无入账记录需重新上传。')
      throw error
    }
  }

  return async (req: IncomingMessage, res: ServerResponse, url: URL, actor: AuthUser): Promise<void> => {
    const path = url.pathname
    const method = req.method
    if (await handleSettings(req, res, path)) return
    if (await handleBrain(req, res, path, actor)) return
    if (method === 'GET' && path === '/api/admin/users') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const role = url.searchParams.get('role')
      const status = url.searchParams.get('status')
      return sendOps(res, 200, { users: ops.users().filter(user => (!role || user.role === role)
        && (!status || user.status === status) && `${user.username} ${user.displayName}`.toLowerCase().includes(q)) })
    }
    const user = path.match(/^\/api\/admin\/users\/([^/]+)(\/reset-password)?$/)
    if (user && ((method === 'PATCH' && !user[2]) || (method === 'POST' && user[2]))) {
      const id = segment(user[1]!)
      const body = await readOpsJson(req)
      if (user[2]) {
        const password = typeof body.newPassword === 'string' ? body.newPassword : ''
        if (password.length < 6 || password.length > 128) return invalid('密码长度须为 6-128 位字符。')
        if (!store.updateUser(id, { passwordHash: hashPassword(password) })) return missing()
        store.deleteUserSessions(id)
        return sendOps(res, 200, { ok: true })
      }
      const { role, status, displayName } = body
      if (role !== undefined && role !== 'employee' && role !== 'leader' && role !== 'admin') return invalid('角色不合法。')
      if (status !== undefined && status !== 'active' && status !== 'disabled') return invalid('账号状态不合法。')
      if (id === actor.id && ((role && role !== 'admin') || status === 'disabled')) return invalid('不能降级或禁用当前账号。')
      const updated = store.updateUser(id, { role: role as UserRole | undefined, status: status as AccountStatus | undefined,
        displayName: displayName === undefined ? undefined : boundedText(displayName, 40, true) })
      if (!updated) return missing()
      return sendOps(res, 200, { user: updated })
    }
    if (method === 'GET' && path === '/api/admin/materials') {
      return sendOps(res, 200, { materials: ops.materials().map(publicMaterial) })
    }
    if (method === 'POST' && path === '/api/admin/materials') {
      if (!brain.enabled) return offline()
      const body = await readMaterial(req)
      const text = materialText(body)
      const name = boundedText(body.name, 128, true).split(/[/\\]/).at(-1)!
      if (!name || /[\u0000-\u001f]/.test(name) || !allowedExtension.test(name)) return invalid('只支持 .md、.markdown、.txt 或 .json 文本素材。')
      const kind = body.kind
      const sourceId = boundedText(body.sourceId, 100)
      if (sourceId && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(sourceId)) return invalid('来源 ID 不是有效标识。')
      if (typeof kind === 'string' && SMART_KINDS.has(kind)) {
        const result = await ingestSmartMaterial({
          ops, brain, liveKnowledge, syncKnowledge, actor, name, requestedKind: kind,
          text, sourceId, deferSync: body.deferSync === true,
        })
        if ('rejected' in result) {
          return sendOps(res, 400, {
            error: { code: 'INVALID_INPUT', message: '该上传是目录/索引、内部单据或纯噪声，未进入知识库。' },
            hygieneSummary: result.hygieneSummary,
          })
        }
        return sendOps(res, 201, result)
      }
      if (typeof kind !== 'string' || !Object.hasOwn(mapping, kind)) return invalid('素材类型无效。')
      if (!Array.isArray(body.entries) && liveKnowledge && liveKnowledge.dbPath !== ':memory:'
        && liveKnowledge.hasKnowledgeFrontmatter(text)) {
        let imported
        try {
          imported = await liveKnowledge.tryImportMarkdown(text)
        } catch (error) {
          return invalid(error instanceof Error ? error.message : '知识库文档头格式无效。')
        }
        if (imported) {
          const id = `mat_${randomUUID()}`
          const ref = `${imported.documentId}@${imported.version}`
          ops.addMaterial({ id, kind, name, sourceId: sourceId || ref, actor: actor.id, processingRoute: 'knowledge_sqlite' })
          ops.claimMaterial(id)
          await finishKnowledgeMaterial(ops, id, ref, body.deferSync === true ? undefined : syncKnowledge)
          return sendOps(res, 201, publicMaterial(ops.material(id)!))
        }
      }
      const id = `mat_${randomUUID()}`
      ops.addMaterial({ id, kind, name, sourceId, actor: actor.id })
      return sendOps(res, 201, await process(ops.material(id)!, text))
    }
    const material = path.match(/^\/api\/admin\/materials\/([^/]+)(\/retry)?$/)
    if (material) {
      const id = segment(material[1]!)
      const record = ops.material(id)
      if (!record) return missing()
      if (method === 'DELETE' && !material[2]) {
        if (!ops.removeMaterial(id)) return conflict('不能删除正在处理的素材。')
        return sendOps(res, 200, { ok: true })
      }
      if (method === 'POST' && material[2]) {
        if (!brain.enabled) return offline()
        if (record.status === 'ready') return sendOps(res, 200, publicMaterial(record))
        const body = await readMaterial(req)
        if (body.name !== undefined && (typeof body.name !== 'string' || !allowedExtension.test(body.name))) {
          return invalid('重传文件必须是 .md、.markdown、.txt 或 .json。')
        }
        const text = Object.keys(body).length ? materialText(body) : undefined
        return sendOps(res, 200, await process(record, text))
      }
    }
    return missing('请求的运营接口不存在。')
  }
}
