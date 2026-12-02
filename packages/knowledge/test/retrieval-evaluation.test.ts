import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { KnowledgeStore, openDatabase } from '../src/index.js'

const supported = [
  ['新人通过什么演练后可以独立开展咨询审核？', 'training', 'p1', /完整模拟演练/, 1],
  ['新来的同事啥时候能不跟师傅，自己接活？', 'training', 'p1', /完整模拟演练/, 3],
  ['预约试听前要核实哪些信息？', 'consultation-review', 'p1', /学习目标.*试听形式/, 1],
  ['试听交接要写哪些信息？', 'consultation-review', 'p2', /时段.*未核实/, 1],
  ['咨询审核和公开课审核有什么区别？', 'notes', 'p1', /前者.*后者/, 1],
  ['线上和线下的流程材料分别去哪找？', 'notes', 'p2', /线上审核体系.*线下审核体系/, 3],
] as const

const gaps = [
  ['试听前是不是必须先交钱？', /交钱|缴费|收费/, '样例没有收费规则'],
  ['哪位负责人拍板公开课审核？', /校区教务总监|姓名|由.{0,8}拍板/, '样例只有适用校区待核实的提示'],
  ['学员张三现在通过咨询审核了吗？', /张三/, '具体学员当前状态需要业务系统'],
  ['火山岩浆冲击钻', /岩浆|冲击钻/, '业务范围之外'],
] as const

test('education retrieval evaluation checks source passages and keeps unsupported questions visible', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    for (const name of ['consultation-review.v1', 'training.v1', 'notes.v1']) {
      store.importMarkdown(readFileSync(new URL(`./fixtures/${name}.md`, import.meta.url), 'utf8'))
    }
    for (const [question, documentId, passageId, evidence, top] of supported) {
      const hit = store.search(question).slice(0, top)
        .find(candidate => candidate.documentId === documentId && candidate.passageId === passageId)
      assert.ok(hit, `预期依据没有进入前 ${top} 条：${question}`)
      assert.match(hit.text, evidence, question)
      assert.deepEqual(store.preview(documentId, hit.version, passageId), hit, question)
    }
    for (const [question, requiredEvidence, gap] of gaps) {
      const hits = store.search(question)
      assert.ok(hits.every(hit => !requiredEvidence.test(hit.text)), gap)
    }
    assert.deepEqual(store.search(gaps[3][0]), [])
    assert.deepEqual(store.search('派单项目可以自己接活吗？'), [])
  } finally {
    db.close()
  }
})
