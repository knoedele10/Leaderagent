import { createHash, randomUUID } from 'node:crypto'
import type { AuthUser } from '@leader/shared'
import { detectCampus } from '../agent/understand.js'
import { assessUpload } from '../agent/material-hygiene.js'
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
  const heads = [title, (body.split('\n')[0] || '').slice(0, 80)].map(line => line.replace(/^[#\s]*(?:关于|有关)\s*/u, ''))
  const head = heads.join(' ')
  const campuses = new Set(heads.map(detectCampus).filter(Boolean))
  const campus = campuses.size === 1 ? [...campuses][0] : undefined
  const specificCampus = campus && !/所有|全部|各个|各地|其他|不同|关于|全国|^全校区$|^本校区$/u.test(campus) ? campus : undefined
  const hasOffline = /线下/.test(head), hasOnline = /线上/.test(head)
  const scope: Record<string, unknown> = {}
  if (specificCampus) scope.campus = { kind: 'specific', names: [specificCampus] }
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

function segmentPlainBody(cleaned: string): string {
  if (/^\s{0,3}#{1,6}\s+/m.test(cleaned) || cleaned.length <= 420) return cleaned
  const blocks = cleaned.split(/\n{2,}/u).map(part => part.trim()).filter(Boolean)
  const parts = blocks.length >= 2 ? blocks : (cleaned.match(/.{1,320}(?:[。！？；\n]|$)/gu) ?? [cleaned]).map(s => s.trim()).filter(Boolean)
  if (parts.length < 2) return cleaned
  return parts.map((chunk, i) => {
    const head = (chunk.split(/[。！？；\n]/u)[0] ?? '').replace(/^[#*\-\s]+/, '').trim().slice(0, 20)
    return `## 要点 ${i + 1}${head ? ` · ${head}` : ''}\n\n${chunk}`
  }).join('\n\n')
}

function wrapMarkdownForKnowledge(name: string, routeKind: string, cleaned: string) {
  if (hasFrontmatter(cleaned)) return cleaned
  const nameHash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  const contentHash = createHash('sha256').update(cleaned).digest('hex').slice(0, 8)
  const slug = name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 32)
  const docId = `${slug ? `${slug}-` : 'doc-'}${nameHash}`
  const heading = cleaned.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m)?.[1]
  const title = (heading || name.replace(/\.[^.]+$/, '') || '管理员批量导入').replace(/["'\r\n]+/g, ' ').trim().slice(0, 64)
  const kind = routeKind === 'kb_policy' ? 'policy' : routeKind === 'kb_case' ? 'case' : 'fact'
  const scope = detectTitleScope(title, cleaned)
  const scopeLine = scope ? `\nscope: ${JSON.stringify(scope)}` : ''
  const sectioned = segmentPlainBody(cleaned)
  return `---\nid: ${docId}\nversion: v-${contentHash}\ntitle: ${title}\nsource: 管理台批量导入\nstatus: reviewed\nkind: ${kind}${scopeLine}\n---\n\n${sectioned}\n`
}

export async function finishKnowledgeMaterial(ops: OpsStore, id: string, cardId: string,
  syncKnowledge?: () => Promise<KnowledgeSyncOutcome>) {
  let outcome: KnowledgeSyncOutcome = 'failed'
  try { outcome = syncKnowledge ? await syncKnowledge() : 'unchanged' } catch { /* commit already succeeded */ }
  if (outcome === 'failed') ops.finishMaterial(id, null, '已写入知识库，但分析大脑同步失败，请稍后重试。')
  else ops.finishMaterial(id, { card_ids: [cardId], whisper_ids: [] })
}

export async function ingestSmartMaterial(params: {
  ops: OpsStore; brain: BrainBridge; liveKnowledge?: LiveKnowledgeRuntime
  syncKnowledge?: () => Promise<KnowledgeSyncOutcome>; actor: AuthUser
  name: string; requestedKind: string; text: string; sourceId: string; deferSync: boolean
}) {
  const { ops, brain, liveKnowledge, syncKnowledge, actor, name, requestedKind, text, sourceId, deferSync } = params
  if (!brain.enabled) return offline()
  const { route, cleaned } = classifyAdminMaterial(name, text, requestedKind)
  if (!cleaned) return invalid('文件内容不能为空。')
  const storedKind = route === 'stage2_chat' ? 'chat_log' : route === 'stage2_interview' ? 'meeting' : 'policy'
  const id = `mat_${randomUUID()}`

  const gated = route !== 'kb_rules' && (route.startsWith('kb_') || requestedKind === 'auto')
  const hygiene = gated ? assessUpload(name, cleaned) : undefined
  if (hygiene?.decision === 'reject') {
    return { rejected: true as const, reason: hygiene.reason, hygieneSummary: hygiene.hygieneSummary }
  }

  if (route === 'kb_rules' && liveKnowledge && liveKnowledge.dbPath !== ':memory:') {
    let rules: unknown
    try { rules = JSON.parse(cleaned) } catch { return invalid('条款规则 JSON 格式无效。') }
    let staged: { staged: number }
    try {
      staged = await liveKnowledge.stageAdminRules(rules)
    } catch (error) {
      return invalid(error instanceof Error ? error.message : '条款规则检验失败。')
    }
    const ref = `rules:${staged.staged}`
    ops.addMaterial({ id, kind: storedKind, name, sourceId: sourceId || ref, actor: actor.id, processingRoute: 'knowledge_sqlite' })
    ops.claimMaterial(id)
    await finishKnowledgeMaterial(ops, id, ref, deferSync ? undefined : syncKnowledge)
    const { sourceId: _s, processingRoute: _p, ...pub } = ops.material(id)!
    return { ...pub, channel: 'knowledge_sqlite', resolvedRoute: route, staged: staged.staged }
  }

  if (route.startsWith('kb_') && route !== 'kb_rules' && liveKnowledge && liveKnowledge.dbPath !== ':memory:') {
    const md = wrapMarkdownForKnowledge(name, route, cleaned)
    let imported
    try { imported = await liveKnowledge.importAdminMarkdown(md) }
    catch (error) { return invalid(error instanceof Error ? error.message : '知识库文档导入失败。') }
    const ref = `${imported.documentId}@${imported.version}`
    ops.addMaterial({ id, kind: storedKind, name, sourceId: sourceId || ref, actor: actor.id, processingRoute: 'knowledge_sqlite' })
    ops.claimMaterial(id)
    await finishKnowledgeMaterial(ops, id, ref, deferSync ? undefined : syncKnowledge)
    const { sourceId: _s, processingRoute: _p, ...pub } = ops.material(id)!
    return { ...pub, channel: 'knowledge_sqlite', resolvedRoute: route, ...imported, ...(hygiene ? { hygieneSummary: hygiene.hygieneSummary } : {}) }
  }

  const hash = createHash('sha256').update(`${name}:${Date.now()}`).digest('hex').slice(0, 12)
  const actualSource = sourceId || `batch-${hash}`
  const processingRoute = storedKind === 'chat_log' ? 'chat_log' : 'interview'
  ops.addMaterial({ id, kind: storedKind, name, sourceId: actualSource, actor: actor.id, processingRoute })
  ops.claimMaterial(id)
  try {
    const submitted = await brain.ingest({ text: cleaned, kind: processingRoute, sourceId: actualSource, requestId: id })
    if (!submitted.ok) ops.finishMaterial(id, null, '语料分析失败，请核对格式或重试。')
    else ops.finishMaterial(id, submitted.value, submitted.value.skipped ? '有条目未获可核验的已审核出处。' : undefined)
  } catch {
    ops.finishMaterial(id, null, '语料分析失败，请核对格式或重试。')
  }
  const { sourceId: _s, processingRoute: _p, ...pub } = ops.material(id)!
  return { ...pub, channel: 'stage2_ledger', resolvedRoute: route, ...(hygiene ? { hygieneSummary: hygiene.hygieneSummary } : {}) }
}
