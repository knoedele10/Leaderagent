import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { startWorkbenchServer } from '../src/app.js'
import { resolveSeedAccounts } from '../src/auth/index.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { adminClient } from '../src/ui/client-admin.js'
import { prepareUiFixture, publicCite } from './ui-fixture.js'

test('admin sees public generated cards, thinking trace & recall scores, and one-click auto distill without private leaks', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'leader-ui-admin-insights-'))
  const fixture = await prepareUiFixture(temp)
  const prevSync = process.env.WORKBENCH_BRAIN_SYNC_MODE
  process.env.WORKBENCH_BRAIN_SYNC_MODE = 'rule'
  t.after(() => {
    if (prevSync === undefined) delete process.env.WORKBENCH_BRAIN_SYNC_MODE
    else process.env.WORKBENCH_BRAIN_SYNC_MODE = prevSync
  })

  const srv = await startWorkbenchServer({
    port: 0, dbPath: fixture.dbPath, knowledgeDbPath: fixture.knowledgeDbPath,
    brain: createBrainBridge({ enabled: true, brainDir: fixture.brainDir }),
  })
  t.after(async () => { await srv.close(); await rm(temp, { recursive: true, force: true }) })

  async function call(path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(srv.baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    const raw = await res.text()
    return { status: res.status, raw, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null,
      cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  async function login(role: 'employee' | 'leader' | 'admin') {
    const seed = resolveSeedAccounts().find(x => x.role === role)!
    const res = await call('/api/auth/login', '', 'POST', { username: seed.username, password: seed.password })
    assert.equal(res.status, 200)
    return res.cookie!
  }
  const [employee, leader, admin] = await Promise.all([login('employee'), login('leader'), login('admin')])

  // 1. Role gating on admin-only brain endpoints
  for (const cookie of [employee, leader]) {
    assert.equal((await call('/api/admin/brain', cookie)).status, 403)
    assert.equal((await call('/api/admin/brain/rebuild', cookie, 'POST', { mode: 'rule' })).status, 403)
    assert.equal((await call('/api/admin/brain/explain', cookie, 'POST', { conversationId: 'x', turnId: 'y' })).status, 403)
  }

  const rules = await call('/api/admin/materials', admin, 'POST', {
    name: 'private-rules.json', kind: 'kb_rules', deferSync: true,
    content: JSON.stringify([{ citationId: publicCite, scenario: 'refund', task: 'amount', visibility: 'private' }]),
  })
  assert.equal(rules.status, 201, rules.raw)
  assert.equal(rules.data.staged, 1)
  const reader = new DatabaseSync(fixture.knowledgeDbPath, { readOnly: true })
  try {
    const row = reader.prepare("SELECT active, published FROM knowledge_documents WHERE document_id='ui-pilot-refund' AND version='1'").get()
    assert.equal(row?.active, 1)
    assert.equal(row?.published, 1)
  } finally { reader.close() }
  assert.equal((await call(`/api/citations/${encodeURIComponent(publicCite)}`, employee)).status, 403)

  // 2. One-click headless auto-classify upload + rebuild
  const up = await call('/api/admin/materials', admin, 'POST', {
    name: '跨岗接手交接规范.txt',
    kind: 'auto',
    deferSync: true,
    content: '# 跨岗接手交接规范\n\n新顾问接手学员时须先查历史交接单并完成内部对接，严禁推诿。',
  })
  assert.equal(up.status, 201, up.raw)
  assert.equal(up.data.channel, 'knowledge_sqlite')
  assert.equal(up.data.resolvedRoute, 'kb_policy')

  const rebuilt = await call('/api/admin/brain/rebuild', admin, 'POST', { mode: 'rule', sawKb: true })
  assert.equal(rebuilt.status, 200, rebuilt.raw)
  assert.ok(rebuilt.data.summary.cardCount > 0)
  assert.doesNotMatch(rebuilt.raw, /雪豹/)
  assert.ok(rebuilt.data.cards.some((c: { title: string }) => c.title.includes('跨岗接手交接规范')))

  const overview = await call('/api/admin/brain', admin)
  assert.equal(overview.status, 200)
  assert.equal(overview.data.summary.cardCount, rebuilt.data.summary.cardCount)
  assert.equal(typeof overview.data.hygieneReport?.kept, 'number')
  assert.doesNotMatch(overview.raw, /雪豹/)

  const rejected = await call('/api/admin/materials', admin, 'POST', {
    name: '目录摘要.md', kind: 'kb_fact', deferSync: true,
    content: '- [基础资料](./a) · 16 张截图\n- [朋友圈培训](./b) · 3 张截图\n\n按截图顺序整理。文字为 OCR 初稿。',
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.data.hygieneSummary.links, 2)
  const rawSource = new DatabaseSync(fixture.knowledgeDbPath, { readOnly: true })
  try {
    const row = rawSource.prepare("SELECT text FROM knowledge_passages WHERE document_id='ui-pilot-refund' AND version='1' AND passage_id='p1'").get()
    assert.match(String(row?.text), /开课前已付费/)
  } finally { rawSource.close() }

  // 3. Admin chat turn -> trace + brain/explain recall scores; employee receives zero trace
  assert.equal((await call('/api/conversations', admin, 'POST', { id: 'adm-trace' })).status, 201)
  const sent = await call('/api/conversations/adm-trace/messages', admin, 'POST', {
    requestId: 'adm-r1', content: '新同事跨岗接手交接规范怎么做？', modelId: 'local-leader-twin',
  })
  assert.equal(sent.status, 202)
  await srv.app.runService.waitForIdle()
  const snap = await call(`/api/runs/${sent.data.runId}`, admin)
  assert.equal(snap.status, 200)
  assert.equal(snap.data.trace.length, 4)
  const gating = snap.data.trace.find((s: { phase: string }) => s.phase === 'gating')
  assert.ok(gating?.knowledge)

  const explained = await call('/api/admin/brain/explain', admin, 'POST', {
    conversationId: 'adm-trace', turnId: sent.data.turnId,
  })
  assert.equal(explained.status, 200, explained.raw)
  assert.equal(explained.data.ok, true)
  assert.ok(['direct', 'analogical', 'none'].includes(explained.data.matchMode))
  assert.ok(explained.data.matchedCards.length > 0)
  assert.doesNotMatch(explained.raw, /雪豹/)

  // Admin cannot explain another user's conversation
  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'emp-priv' })).status, 201)
  assert.equal((await call('/api/admin/brain/explain', admin, 'POST', {
    conversationId: 'emp-priv', turnId: 'missing',
  })).status, 404)

  // 4. detectTitleScope filtering & rebuild body bounds
  const national = await call('/api/admin/materials', admin, 'POST', {
    name: '全国校区的通用规范.md', kind: 'auto', deferSync: true,
    content: '# 全国校区的通用规范\n\n所有课程均需课前核对清单。',
  })
  assert.equal(national.status, 201, national.raw)
  const suzhou = await call('/api/admin/materials', admin, 'POST', {
    name: '关于苏州校区的试听安排.md', kind: 'auto', deferSync: true,
    content: '# 关于苏州校区的试听安排\n\n苏州校区的试听课提前 24 小时预约。',
  })
  assert.equal(suzhou.status, 201, suzhou.raw)
  const scopeDb = new DatabaseSync(fixture.knowledgeDbPath, { readOnly: true })
  try {
    const nRow = scopeDb.prepare('SELECT scope_json FROM knowledge_documents WHERE document_id = ? AND version = ?')
      .get(national.data.documentId, national.data.version) as { scope_json?: string | null } | undefined
    const nScope = nRow?.scope_json ? JSON.parse(nRow.scope_json) as { campus?: unknown } : {}
    assert.equal(nScope.campus, undefined)
    const sRow = scopeDb.prepare('SELECT scope_json FROM knowledge_documents WHERE document_id = ? AND version = ?')
      .get(suzhou.data.documentId, suzhou.data.version) as { scope_json?: string | null } | undefined
    assert.deepEqual(JSON.parse(sRow?.scope_json || '{}').campus, { kind: 'specific', names: ['苏州校区'] })
  } finally { scopeDb.close() }

  const emptyRebuild = await call('/api/admin/brain/rebuild', admin, 'POST')
  assert.equal(emptyRebuild.status, 200, emptyRebuild.raw)
  assert.equal(emptyRebuild.data.ok, true)
  const hugeRebuild = await call('/api/admin/brain/rebuild', admin, 'POST', { mode: 'rule', pad: 'a'.repeat(35_000) })
  assert.equal(hugeRebuild.status, 413, hugeRebuild.raw)
})

test('admin distill queue preserves non-fatal warning alongside route note', async () => {
  const source = adminClient.replace(/^import .*;$/gm, '') + String.raw`
    function node(tag, text = '', className = '') {
      return { tag, className, textContent: text || '', children: [], dataset: {}, disabled: false, value: '',
        addEventListener() {}, append(...xs) { this.children.push(...xs); }, replaceChildren(...xs) { this.children = xs; } };
    }
    const document = { createElement: tag => node(tag) };
    const badge = (text, tone) => Object.assign(node('badge', text), { dataset: tone ? { tone } : {} });
    const button = (text, click) => Object.assign(node('button', text), { click });
    const actionbar = (...xs) => { const el = node('actions'); el.append(...xs); return el; };
    const item = (text, ...xs) => { const el = node('item', text); el.append(...xs); return el; };
    const notice = () => {}, dateLabel = String, pathId = String, roleLabel = {}, formAction = () => {};
    const field = () => ({}), formWith = () => ({ elements: { newPassword: {} }, reset() {} });
    const cardsSection = () => ({ wrap: node('cards'), setRebuildBusy() {}, applyData() {}, refresh: async () => {} });
    const settingsSection = () => ({ wrap: node('settings'), refresh: async () => {} });
    const walk = (el, out = []) => { out.push(el); for (const c of el.children || []) walk(c, out); return out; };
    export async function runWarningCheck() {
      const ctrl = new AbortController();
      const sec = adminSection({
        user: { id: 'adm-1', role: 'admin' }, signal: ctrl.signal, dialogs: {},
        api: async (path, opts) => {
          if (path === '/api/admin/materials' && opts?.body) {
            return { status: 'ready', channel: 'stage2_ledger', resolvedRoute: 'stage2_interview',
              error: '有条目未获可核验的已审核出处。' };
          }
          if (path === '/api/admin/brain/rebuild') return { summary: { cardCount: 1, edgeCount: 0 }, vectors: { count: 1 } };
          return { materials: [], users: [] };
        },
      });
      const all = walk(sec.wrap);
      const paste = all.find(el => el.tag === 'textarea');
      const runBtn = all.find(el => el.tag === 'button' && el.textContent === '一键自动分析并入库（全链路蒸馏）');
      paste.value = '领导：以后改期先留痕。';
      runBtn.click();
      while (runBtn.disabled) await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      const row = walk(sec.wrap).find(el => el.tag === 'item' && el.textContent.includes('.txt'));
      ctrl.abort();
      return walk(row).map(el => el.textContent).filter(Boolean);
    }
  `
  const { runWarningCheck } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  const texts = await runWarningCheck() as string[]
  assert.ok(texts.includes('stage2_interview'), `expected route note in ${JSON.stringify(texts)}`)
  assert.ok(texts.includes('有条目未获可核验的已审核出处。'), `expected warning note in ${JSON.stringify(texts)}`)
})
