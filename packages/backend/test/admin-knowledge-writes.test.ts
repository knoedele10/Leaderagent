import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { openLiveKnowledge } from '../src/knowledge-adapter/live-knowledge.js'

const documentId = 'admin-atomic-fixture'
const citationId = `document:${documentId}:1:p1`
const patch = [{ citationId, scenario: 'materials', visibility: 'private' }]
const md = (version: string) => [
  '---', `id: ${documentId}`, `version: ${version}`, 'title: 规则更新验收', 'source: 测试',
  'status: reviewed', 'kind: policy', '---', '', '## 专门群组', '【适用范围：临时授权】', '### 申领材料', '填写表单乙。',
].join('\n')

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'kb-admin-atomic-'))
  const live = openLiveKnowledge(join(root, 'knowledge.sqlite'))
  const reader = new DatabaseSync(live.dbPath, { readOnly: true })
  t.after(async () => { reader.close(); live.close(); await rm(root, { recursive: true, force: true }) })
  await live.importAdminMarkdown(md('1'))
  const snapshot = () => ({
    docs: reader.prepare('SELECT version, active, published FROM knowledge_documents ORDER BY version').all(),
    rules: reader.prepare('SELECT visibility, rule_json FROM knowledge_passage_rules').all(),
    index: reader.prepare('SELECT rowid, section_terms, passage_terms FROM knowledge_search ORDER BY rowid').all(),
  })
  return { live, reader, snapshot }
}

test('a published rule change and restricted index appear together, never as intermediate flags', async t => {
  const { live, reader, snapshot } = await fixture(t)
  const old = snapshot()
  const publicMatches = [...live.store.reviewedCandidates('临时授权', {}, 'policy')]
  assert.deepEqual(publicMatches.map(hit => ({ id: hit.passageId, text: hit.text })), [
    { id: 'p1', text: '填写表单乙。' },
  ])
  let observed: ReturnType<typeof snapshot> | undefined
  live.db.function('observe_kb_release', () => { observed = snapshot(); return 0 })
  live.db.exec(`CREATE TRIGGER observe_release AFTER UPDATE OF published ON knowledge_documents
    WHEN NEW.published=0 BEGIN SELECT observe_kb_release(); END;`)
  await live.stageAdminRules(patch)
  assert.deepEqual(observed, old)
  assert.deepEqual(snapshot().docs, old.docs)
  assert.equal(reader.prepare('SELECT visibility FROM knowledge_passage_rules').get()?.visibility, 'private')
  assert.deepEqual([...live.store.reviewedCandidates('临时授权', {}, 'policy')], [])
  assert.deepEqual([...live.store.reviewedCandidates('填写表单乙', {}, 'policy')].map(hit => hit.passageId), ['p1'])
  assert.equal((await live.port.preview({ userId: 'e', role: 'employee' }, citationId)).status, 'forbidden')
})

test('validation failures and a failed publication roll back rules, flags, and the entire index', async t => {
  const { live, snapshot } = await fixture(t)
  const old = snapshot()
  await assert.rejects(live.stageAdminRules([{ ...patch[0], visibility: 'invalid' }]))
  assert.deepEqual(snapshot(), old)
  live.db.exec(`CREATE TRIGGER fail_publication BEFORE UPDATE OF active ON knowledge_documents
    WHEN NEW.active=1 AND OLD.active=0 BEGIN SELECT RAISE(ABORT, 'fixture publication rejected'); END;`)
  await assert.rejects(live.stageAdminRules(patch), /fixture publication rejected/)
  assert.deepEqual(snapshot(), old)
  live.db.exec('DROP TRIGGER fail_publication')
  assert.equal((await live.stageAdminRules(patch)).staged, 1)
})

test('re-importing or amending a superseded published version never replaces the active release', async t => {
  const { live, snapshot } = await fixture(t)
  await live.importAdminMarkdown(md('2'))
  const current = snapshot()
  await assert.rejects(live.importAdminMarkdown(md('1')), /已被替换/)
  await assert.rejects(live.stageAdminRules(patch), /历史版本/)
  assert.deepEqual(snapshot(), current)
  assert.equal(current.docs.find(row => row.active === 1)?.version, '2')
})
