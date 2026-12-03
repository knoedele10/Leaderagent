import { createHash, randomUUID } from 'node:crypto'
import type { AuthUser } from '@leader/shared'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgeSyncOutcome, LiveKnowledgeRuntime } from '../knowledge-adapter/live-knowledge.js'
import type { OpsStore } from '../store/ops-store.js'
import { invalid, offline } from './ops-http.js'

export const SMART_KINDS = new Set(['auto', 'kb_policy', 'kb_case', 'kb_fact', 'kb_rules', 'stage2_interview', 'stage2_chat'])

function hasFrontmatter(raw: string): boolean {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return false
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  return end > 1 && /^(?:id|version|title|source|status|kind|scope):/m.test(lines.slice(1, end).join('\n'))
}

function detectTitleScope(title: string, body: string) {
  const head = `${title} ${(body.split('\n')[0] || '').slice(0, 80)}`
  const campuses = [...new Set((head.match(/(?:上海徐汇|上海浦东|北京海淀|杭州滨江|[\u4e00-\u9fa5]{2,5}校区)/g) || [])
    .map(c => (c.endsWith('校区') ? c : `${c}校区`)))]
  const hasOffline = /线下/.test(head), hasOnline = /线上/.test(head)
  const scope: Record<string, unknown> = {}
  if (campuses.length === 1) scope.campus = { kind: 'specific', names: [campuses[0]] }
  if (hasOffline && !hasOnline) scope.format = 'offline'
  else if (hasOnline && !hasOffline) scope.format = 'online'
  return Object.keys(scope).length ? scope : null
}

export function classifyAdminMaterial(name: string, raw: string, requested = 'auto') {
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (requested !== 'auto') return { route: requested, cleaned }
  if (hasFrontmatter(cleaned)) return { route: 'kb_frontmatter', cleaned }
  const trimmed = cleaned.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(x =>
        x && typeof x === 'object' && typeof (x as Record<string, unknown>).citationId === 'string'
        && typeof (x as Record<string, unknown>).scenario === 'string')) {
        return { route: 'kb_rules', cleaned }
      }
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object'
        && (Array.isArray((parsed as Record<string, unknown>).entries) || 'speaker_role' in parsed))) {
        return { route: 'stage2_chat', cleaned }
      }
    } catch { /* fallback */ }
  }
  const hasHeading = /^\s{0,3}#{1,6}\s+\S/m.test(cleaned)
  if (/会议|纪要|访谈|口头|聊天|录音|meeting|interview/i.test(name)
    || (!hasHeading && cleaned.length < 500 && /^(?:以后|今后|一律|原则上|记住|领导[:：]|本人[:：])/m.test(cleaned))) {
    return { route: 'stage2_interview', cleaned }
  }
  const sample = `${name} ${cleaned.slice(0, 180)}`
  if (/制度|规定|规范|细则|章程|办法|流程|标准/.test(sample)) return { route: 'kb_policy', cleaned }
  if (/案例|复盘|话术|实操|经验|应对|交接/.test(sample)) return { route: 'kb_case', cleaned }
  return { route: 'kb_fact', cleaned }
}

function wrapMarkdownForKnowledge(name: string, routeKind: string, cleaned: string) {
  if (hasFrontmatter(cleaned)) return cleaned
  const nameHash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  const contentHash = createHash('sha256').update(cleaned).digest('hex').slice(0, 8)
  const slug = name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const docId = `${slug ? `${slug}-` : 'doc-'}${nameHash}`
  const heading = cleaned.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m)?.[1]
  const title = (heading || name.replace(/\.[^.]+$/, '') || '管理员批量导入').replace(/["'\r\n]+/g, ' ').trim().slice(0, 64)
  const kind = routeKind === 'kb_policy' ? 'policy' : routeKind === 'kb_case' ? 'case' : 'fact'
  const scope = detectTitleScope(title, cleaned)
  const scopeLine = scope ? `\nscope: ${JSON.stringify(scope)}` : ''
  return `---\nid: ${docId}\nversion: v-${contentHash}\ntitle: ${title}\nsource: 管理台批量导入\nstatus: reviewed\nkind: ${kind}${scopeLine}\n---\n\n${cleaned}\n`
}

function publishIfNeeded(live: LiveKnowledgeRuntime, documentId: string, version: string) {
  const row = live.db.prepare('SELECT status, active, published, withdrawn FROM knowledge_documents WHERE document_id = ? AND version = ?')
    .get(documentId, version) as { status?: string; active?: number; published?: number; withdrawn?: number } | undefined
  if (row?.status !== 'reviewed' || row.withdrawn !== 0 || (row.active === 1 && row.published === 1)) return
  if (row.active === 1 && row.published !== 1) {
    live.db.prepare(`DELETE FROM knowledge_search WHERE rowid IN (
      SELECT row_id FROM knowledge_passages WHERE document_id = ? AND version = ?)`).run(documentId, version)
    live.db.prepare('UPDATE knowledge_documents SET active = 0 WHERE document_id = ? AND version = ?').run(documentId, version)
  }
  live.store.publishDocuments([{ documentId, version }], { restore: row.published === 1 })
}

export async function ingestSmartMaterial(params: {
  ops: OpsStore; brain: BrainBridge; liveKnowledge?: LiveKnowledgeRuntime
  syncKnowledge?: () => Promise<KnowledgeSyncOutcome>; actor: AuthUser
  name: string; requestedKind: string; text: string; sourceId: string; deferSync: boolean
}) {
  const { ops, brain, liveKnowledge, syncKnowledge, actor, name, requestedKind, text, sourceId, deferSync } = params
  const { route, cleaned } = classifyAdminMaterial(name, text, requestedKind)
  if (!cleaned) return invalid('文件内容不能为空。')
  const storedKind = route === 'stage2_chat' ? 'chat_log' : route === 'stage2_interview' ? 'meeting' : 'policy'
  const id = `mat_${randomUUID()}`

  if (route === 'kb_rules' && liveKnowledge && liveKnowledge.dbPath !== ':memory:') {
    let rules: unknown
    try { rules = JSON.parse(cleaned) } catch { return invalid('条款规则 JSON 格式无效。') }
    const refs = [...new Set((Array.isArray(rules) ? rules : []).map(r => {
      const m = /^document:([\w.-]+):([\w.-]+):p[1-9]\d*$/i.exec(String((r as Record<string, unknown>)?.citationId ?? ''))
      return m ? `${m[1]}@${m[2]}` : ''
    }).filter(Boolean))]
    const republished: Array<[string, string]> = []
    for (const ref of refs) {
      const [docId, ver] = ref.split('@')
      const row = liveKnowledge.db.prepare('SELECT published FROM knowledge_documents WHERE document_id = ? AND version = ?')
        .get(docId!, ver!) as { published?: number } | undefined
      if (row?.published === 1) {
        liveKnowledge.db.prepare('UPDATE knowledge_documents SET published = 0 WHERE document_id = ? AND version = ?').run(docId!, ver!)
        republished.push([docId!, ver!])
      }
    }
    let staged: { staged: number }
    try {
      staged = liveKnowledge.service.stageRules(rules)
    } catch (error) {
      return invalid(error instanceof Error ? error.message : '条款规则检验失败。')
    } finally {
      for (const [docId, ver] of republished) {
        liveKnowledge.db.prepare('UPDATE knowledge_documents SET published = 1 WHERE document_id = ? AND version = ?').run(docId, ver)
      }
    }
    ops.addMaterial({ id, kind: storedKind, name, sourceId: sourceId || `rules-${staged.staged}`, actor: actor.id })
    ops.claimMaterial(id)
    const outcome = !deferSync && syncKnowledge ? await syncKnowledge() : 'unchanged'
    if (outcome === 'failed') ops.finishMaterial(id, null, '已写入条款规则，但分析大脑同步失败，请稍后重试。')
    else ops.finishMaterial(id, { card_ids: [`rules:${staged.staged}`], whisper_ids: [] })
    const row = ops.material(id)!
    const { sourceId: _s, ...pub } = row
    return { ...pub, channel: 'knowledge_sqlite', resolvedRoute: route, staged: staged.staged }
  }

  if (route.startsWith('kb_') && liveKnowledge && liveKnowledge.dbPath !== ':memory:') {
    const md = wrapMarkdownForKnowledge(name, route, cleaned)
    let imported
    try { imported = liveKnowledge.store.importMarkdown(md); publishIfNeeded(liveKnowledge, imported.documentId, imported.version) }
    catch (error) { return invalid(error instanceof Error ? error.message : '知识库文档导入失败。') }
    ops.addMaterial({ id, kind: storedKind, name, sourceId: sourceId || `${imported.documentId}@${imported.version}`, actor: actor.id })
    ops.claimMaterial(id)
    const outcome = !deferSync && syncKnowledge ? await syncKnowledge() : 'unchanged'
    if (outcome === 'failed') ops.finishMaterial(id, null, '已写入正式知识库，但分析大脑同步失败，请稍后重试。')
    else ops.finishMaterial(id, { card_ids: [`${imported.documentId}@${imported.version}`], whisper_ids: [] })
    const row = ops.material(id)!
    const { sourceId: _s, ...pub } = row
    return { ...pub, channel: 'knowledge_sqlite', resolvedRoute: route, ...imported }
  }

  const hash = createHash('sha256').update(`${name}:${Date.now()}`).digest('hex').slice(0, 12)
  const actualSource = sourceId || `batch-${hash}`
  ops.addMaterial({ id, kind: storedKind, name, sourceId: actualSource, actor: actor.id })
  ops.claimMaterial(id)
  const submitted = await brain.ingest({ text: cleaned, kind: storedKind === 'chat_log' ? 'chat_log' : 'interview', sourceId: actualSource, requestId: id })
  if (!submitted.ok) {
    if (submitted.reason === 'disabled') return offline()
    ops.finishMaterial(id, null, '语料分析失败，请核对格式或重试。')
  } else {
    ops.finishMaterial(id, submitted.value, submitted.value.skipped ? '有条目未获可核验的已审核出处。' : undefined)
  }
  const row = ops.material(id)!
  const { sourceId: _s, ...pub } = row
  return { ...pub, channel: 'stage2_ledger', resolvedRoute: route }
}
