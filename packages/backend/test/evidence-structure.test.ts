import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from '../src/agent/index.js'
import { rankCaseDraft } from '../src/agent/brain-candidates.js'
import { answerEvidence, cleanEvidenceLine } from '../src/agent/evidence-text.js'
import { focusBonus, isRelevantLive } from '../src/agent/live-relevance.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'

const viewer = { userId: 'fixture', role: 'employee' } as const
const noModel: ModelGateway = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
  async completeJson() { return null }, async streamText() { return null },
}

test('forms, arithmetic records and bare approval requests are not answer evidence', () => {
  const form = '- 【申请人】【部门】【日期】 单价 120 元 × 数量 2 = 240 元 合计 240 元'
  assert.equal(cleanEvidenceLine(form, true), '')
  assert.equal(cleanEvidenceLine('请领导审批一下', true), '')
  assert.equal(cleanEvidenceLine('把这条线索转给教务处理', true), '')
  assert.equal(cleanEvidenceLine('这边重庆申请把影视转为泥巴课程，麻烦审批一下。', true), '')
  assert.equal(cleanEvidenceLine('转班申请须经审批后办理。', true), '转班申请须经审批后办理。')
  const policy = '退款申请需要提交审批，材料包括申请表和缴费凭证，审核通过后按规则办理。'
  assert.equal(cleanEvidenceLine(policy, true), policy)
  const explained = '转交给教务处理前，要先核对交接清单和责任人。'
  assert.equal(cleanEvidenceLine(explained, true), explained)
  assert.equal(cleanEvidenceLine('⺀⺁ 系统 提示', true), '')
  assert.equal(cleanEvidenceLine('那这样是否 0K 哦', true), '那这样是否 OK 哦')
  assert.equal(cleanEvidenceLine('0K吗', true), 'OK吗')
})

test('answerEvidence drops a structural record citation but keeps the original reference intact', () => {
  const record: CitationItem = { citationId: 'record-1', kind: 'fact', title: '内部审批截图', visibility: 'public',
    snippet: '【申请人】【部门】【日期】 单价 100 元 数量 3 合计 300 元 【备注】' }
  assert.equal(answerEvidence(record), null)
  const policy: CitationItem = { citationId: 'policy-1', kind: 'policy', title: '退费办理标准', visibility: 'public',
    snippet: '退费申请须经审批，材料包括申请表与缴费凭证。' }
  assert.deepEqual(answerEvidence(policy), policy)
})

test('a live passage must share the recognised subject before it can become a direct answer', () => {
  const unrelated = { citationId: 'x', title: '退费材料清单', snippet: '退费需提交申请与缴费凭证。' }
  const relevant = { citationId: 'y', title: '试听改期说明', snippet: '试听改期需提前确认时段。' }
  assert.equal(isRelevantLive('线下试听怎么预约？', { scenario: 'trial' }, unrelated), false)
  assert.equal(isRelevantLive('线下试听怎么预约？', { scenario: 'trial' }, relevant), true)
  assert.equal(isRelevantLive('随便问问', {}, unrelated), true)
  assert.equal(focusBonus('tuition', '先说明学费包含哪些服务。'), 6)
  assert.equal(focusBonus('tuition', '银行卡转账有单笔限额。'), -6)
})

test('an off-topic live citation cannot contradict the analogy steps', async () => {
  const brain: BrainQuery = { match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
    matched_cards: [{ id: 'LOCAL-1', card_type: 'judgment', title: '预约核对', statement: '先确认交付方式和可预约时段。',
      tags: { visibility: 'public' } }], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [] }
  const agent = (citation: CitationItem, queryBrain: BrainQuery = brain) => createAgentRuntime({ gateway: noModel,
    knowledge: { async retrieve() { return { citations: [citation] } }, async preview() { return { status: 'not_found' } },
      async resolveForAnswer() { return citation } },
    brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: queryBrain } } } })
  const prompt = '上海徐汇校区线下试听怎么预约？'
  const offTopic = await agent({ citationId: 'r', kind: 'policy', title: '退费材料清单', visibility: 'public',
    snippet: '退费需提交申请与缴费凭证。' }).run({ mode: 'ask', viewer, prompt, onDelta() {}, onTrace() {} })
  assert.match(offTopic.finalText, /交付方式和可预约时段/)
  assert.doesNotMatch(offTopic.finalText, /退费需提交申请/)
  const noCards: BrainQuery = { ...brain, match_mode: 'none', matched_cards: [] }
  const onTopic = await agent({ citationId: 't', kind: 'policy', title: '试听改期说明', visibility: 'public',
    snippet: '试听改期需提前确认时段。' }, noCards).run({ mode: 'ask', viewer, prompt: '试听怎么预约？', onDelta() {}, onTrace() {} })
  assert.match(onTopic.finalText, /试听改期需提前确认时段/)
})

test('focus reorders adjacent reminders behind the asked-about subject', () => {  const card = (id: string, response: string): BrainCard => ({ id, card_type: 'case_summary', title: '公开沟通案例',
    statement: '', response, tags: { visibility: 'public' } })
  const draft = rankCaseDraft([
    card('CASE-1', '- **老师** 我们支持银行卡、微信和支付宝，转账有单笔限额。'),
    card('CASE-2', '- **老师** 学费按课程阶段收取，课程价值体现在每周教研和作业批改。'),
  ], { query: '一节课的学费到底多少钱', stripPricingTerms: true, focus: 'tuition' })
  assert.match(draft.steps[0] ?? '', /学费按课程阶段收取/)
  const leave = rankCaseDraft([
    card('CASE-3', '- **老师** 微信支付有单笔限额，建议分两次转账。'),
    card('CASE-4', '- **老师** 因病请假可以申请顺延课时，需要提供医院诊断证明。'),
  ], { query: '孩子生病请假课时怎么顺延', stripPricingTerms: true, focus: 'lesson_leave' })
  assert.match(leave.steps[0] ?? '', /可以申请顺延课时/)
})

test('questions and acknowledgements are not surfaced as procedure steps', () => {
  const card = (response: string): BrainCard => ({ id: 'CASE-Q', card_type: 'case_summary', title: '公开沟通案例',
    statement: '', response, tags: { visibility: 'public' } })
  const draft = rankCaseDraft([card([
    '- **老师** 你为什么想要在考完试才预约试听课呀？',
    '- **老师** 如果家长时间紧，可以先约一节试听，再根据基础情况安排课程。',
  ].join('\n'))], { query: '试听后一直没报名的卡点是什么', stripPricingTerms: true })
  assert.deepEqual(draft.steps, ['如果家长时间紧，可以先约一节试听，再根据基础情况安排课程。'])
  const chatty = rankCaseDraft([card([
    '- **老师** 嗯嗯，那你想预约试听课随时找老师哦老师一直都在',
    '- **老师** 预约试听需要提前登记学员基础情况，再和教务确认时段。',
  ].join('\n'))], { query: '试听预约怎么安排', stripPricingTerms: true })
  assert.deepEqual(chatty.steps, ['预约试听需要提前登记学员基础情况，再和教务确认时段。'])
})
