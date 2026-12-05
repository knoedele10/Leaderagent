import assert from 'node:assert/strict'
import test from 'node:test'
import type { CitationItem } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from '../src/agent/index.js'
import { createBrainBridge, type BrainQuery } from '../src/brain-bridge/index.js'
import { analogicalActions } from '../src/agent/brain-candidates.js'

const viewer = { userId: 'fixture', role: 'employee' } as const
const noModel: ModelGateway = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
  async completeJson() { assert.fail('record and greeting turns must not run the business model') },
  async streamText() { assert.fail('record and greeting turns must not stream a model draft') },
}
const intro = '你好，刚接手新咨询有点紧张，先跟你打个招呼'

test('simulation 5: personal attendance and balance are not inferred from examples or screenshots', async () => {
  const agent = createAgentRuntime({ gateway: { ...noModel,
    async completeCloudText() { assert.fail('a student-record question must not go to cloud') } },
    knowledge: { async retrieve() { assert.fail('a student-record question must not query KB') }, async preview() { return { status: 'not_found' } } },
    brain: { ...createBrainBridge({ enabled: true }), async query() { assert.fail('a student-record question must not query Brain') } },
    businessRecords: { async lookup() { assert.fail('there is no authoritative learner lookup') } },
  })
  for (const prompt of ['帮我查一下张明同学昨天下午三点的到校签到截图和剩余课时', '这位学员现在还剩几节课？', '查一下这个孩子的学籍状态']) {
    const result = await agent.run({ mode: 'ask', viewer, prompt,
      previousConditions: { activeQuestion: '之前这笔款怎么退？', scenario: 'refund', campus: '上海徐汇校区' }, onTrace() {}, onDelta() {} })
    assert.equal(result.answer.kind, 'needs_verification')
    assert.deepEqual(result.answer.citations, [])
    assert.match(result.finalText, /有权限的教务系统/)
    assert.doesNotMatch(result.finalText, /张明|退款|预约试听|\d+\s*[节个]/)
    assert.deepEqual(result.nextConditions, {})
  }
  for (const prompt of ['签到截图的归档流程是什么？', '学员考勤登记的字段有哪些？', '如何查询剩余课时的操作流程？', '这个课程包含多少课时？']) {
    assert.notEqual(analyzeTurn({ prompt }).intent, 'realtime_record', prompt)
  }
})

test('simulation 4 T1: a nervous introduction is a greeting, but an actual handover question is not', async () => {
  const agent = createAgentRuntime({ gateway: noModel,
    knowledge: { async retrieve() { assert.fail('an introduction without a request must not retrieve') }, async preview() { return { status: 'not_found' } } },
    brain: { ...createBrainBridge({ enabled: true }), async query() { assert.fail('the greeting must not query Brain') } },
  })
  const result = await agent.run({ mode: 'ask', viewer, prompt: intro, onTrace() {}, onDelta() {} })
  assert.equal(result.answer.kind, 'conversation')
  assert.match(result.finalText, /紧张|慢慢来/)
  assert.deepEqual(result.answer.steps, [])
  assert.equal(analyzeTurn({ prompt: '你好，刚接手新咨询，交接需要先核对哪些信息？' }).scenario, 'handover')
  assert.notEqual(analyzeTurn({ prompt: '刚接手新咨询，怎么跟家长打个招呼？' }).intent, 'social')
})

const refundQuestion = '家长刚报名不久说工作忙，要求直接全额退费，我可以先口头答应吗？'
const leaveQuestion = '那如果家长只是出差两周想请假顺延课时呢？'
const tuitionQuestion = '如果家长一上来就问“你们学费到底多少钱一节”，怎么接才不冷场？'
const cite = (citationId: string, snippet: string, kind: CitationItem['kind'] = 'policy'): CitationItem =>
  ({ citationId, title: citationId, snippet, kind, visibility: 'public' })

test('simulations 3 and 4: a new explicit topic beats the follow-up prefix and stale evidence', async () => {
  const refund = cite('refund-policy-fixture', '全额退款得先走财务审批。')
  const leave = cite('leave-policy-fixture', '请假顺延课时须发起请假申请，由教务核对。')
  const handover = cite('handover-fixture', '接手人应核对内部交接轮值记录。', 'case')
  const tuition = cite('tuition-fixture', '问起收费时，先问家长想了解的班型和费用包含哪些服务。', 'case')
  const queries: string[] = [], brainQueries: string[] = []
  const fakeBrain = (item: CitationItem): BrainQuery => ({
    match_mode: 'direct', recommended_confidence: 'high', matched_skills: [], private_cards: [],
    matched_cards: [{ id: 'stale-card', card_type: 'judgment', title: item.title, statement: item.snippet!,
      kb_citation_ids: [item.citationId], tags: { visibility: 'public' } }],
    guardrail_alerts: [], detected_risks: [], query_risks: [], direct_seed_ids: ['stale-card'],
    kb_citation_ids: [item.citationId], provisional_references: [],
  })
  const knowledge = {
    async retrieve({ query }: { query: string }) {
      queries.push(query)
      return { citations: query.includes('顺延课时') ? [refund, leave] : query.includes('学费到底') ? [handover, tuition] : [refund] }
    },
    async preview() { return { status: 'not_found' } as const },
    async resolveForAnswer(_viewer: unknown, id: string) { return [refund, leave, handover, tuition].find(item => item.citationId === id) ?? null },
  }
  for (const withBrain of [true, false]) {
    const agent = createAgentRuntime({ knowledge, gateway: noModel,
      ...(withBrain ? { brain: { ...createBrainBridge({ enabled: true }), async query({ query }) {
        brainQueries.push(query)
        return { ok: true, value: fakeBrain(query.includes('学费到底') ? handover : refund) }
      } } } : {}),
    })
    const ask = (prompt: string, previous?: { activeQuestion?: string; scenario?: string; campus?: string; task?: string }) =>
      agent.run({ mode: 'ask', viewer, prompt, previousConditions: previous, onTrace() {}, onDelta() {} })
    const first = await ask(refundQuestion)
    const afterLeave = await ask(leaveQuestion, { ...first.nextConditions, campus: '上海徐汇校区' })
    assert.equal(queries.at(-1), leaveQuestion)
    assert.equal(afterLeave.nextConditions.scenario, 'lesson_leave')
    assert.equal(afterLeave.nextConditions.campus, undefined)
    assert.deepEqual(afterLeave.answer.citations.map(({ citationId }) => citationId), [leave.citationId])
    assert.doesNotMatch(afterLeave.finalText, /全额退款|财务审批/)
    const afterTuition = await ask(tuitionQuestion, { activeQuestion: intro, scenario: 'handover' })
    assert.equal(queries.at(-1), tuitionQuestion)
    assert.equal(afterTuition.nextConditions.scenario, 'family_communication')
    assert.deepEqual(afterTuition.answer.citations.map(({ citationId }) => citationId), [tuition.citationId])
    assert.doesNotMatch(afterTuition.finalText, /交接轮值/)
  }
  assert.deepEqual(brainQueries, [refundQuestion, leaveQuestion, tuitionQuestion])
  const realFollowUp = analyzeTurn({ prompt: '那他已经开课了呢？', previousConditions: { scenario: 'refund', activeQuestion: refundQuestion } })
  assert.equal(realFollowUp.scenario, 'refund')
  assert.equal(realFollowUp.conditions.refundStage, 'after_start')
})

test('a stale-topic model conclusion is discarded while the fresh verified steps stay unchanged', async () => {
  const policy = cite('leave-fixture', '请假顺延须由教务核对申请。')
  const reasons: unknown[] = []
  const drafts: Array<{ question: string; lockedAnswer: { steps: string[] } }> = []
  const agent = createAgentRuntime({ gateway: { ...noModel, async completeCloudText(params) {
    drafts.push(JSON.parse(params.userPrompt))
    return JSON.stringify({ conclusion: '先走全额退款审批流程。', steps: ['⟦SOURCE_1⟧'] })
  } }, knowledge: { async retrieve() { return { citations: [policy] } }, async preview() { return { status: 'not_found' } } },
  brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: {
    match_mode: 'direct', recommended_confidence: 'high', matched_cards: [], matched_skills: [],
    private_cards: [], guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: [], provisional_references: [],
  } } } } })
  const result = await agent.run({ mode: 'ask', viewer, prompt: leaveQuestion,
    previousConditions: { activeQuestion: refundQuestion, scenario: 'refund' }, onDelta() {}, onTrace(phase, detail) {
      if (phase === 'composing' && detail) reasons.push(Reflect.get(detail, 'modelFallbackReason'))
    } })
  assert.equal(drafts.length, 1)
  assert.doesNotMatch(drafts[0]!.question, /退款|退费/)
  assert.deepEqual(drafts[0]!.lockedAnswer.steps, ['⟦SOURCE_1⟧'])
  assert.deepEqual(reasons, ['gate_rejected'])
  assert.deepEqual(result.answer.steps, [policy.snippet])
  assert.doesNotMatch(result.finalText, /全额退款/)
})

test('simulation 6: directory, redaction notes, and placeholder-heavy steps cannot become answer evidence', async () => {
  const catalog = { ...cite('document:doc-1484a01c:v-beb03a5c:p1', [
    '- [基础资料](./index) · 16 张截图', '- [朋友圈培训](./cases) · 3 张截图',
    '截图中单独出现的申请表、证件或交易页以类型标注。正文中的业务金额、课程和排课信息尽量保留。语音和看不清的缩图只标记可见内容。',
  ].join('\n'), 'fact'), title: '教务聊天截图脱敏稿' }
  const noisy = cite('noisy-case', '【联系人】在【日期】用【地址】跟进，（以核实为准）。（以核实为准）')
  const usable = cite('usable-case', [
    '- [脱敏说明](./redaction)',
    '- **老师** 0K，先回应家长刚才关注的内容，再问对方什么时候方便回访，',
  ].join('\n'), 'case')
  const corpus = [catalog, noisy, usable]
  for (const withBrain of [true, false]) {
    const agent = createAgentRuntime({ gateway: noModel, knowledge: {
      async retrieve() { return { citations: corpus } }, async preview() { return { status: 'not_found' } },
      async resolveForAnswer(_viewer, id) { return corpus.find(item => item.citationId === id) ?? null },
    }, ...(withBrain ? { brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: {
      match_mode: 'direct', recommended_confidence: 'high', direct_seed_ids: ['dirty-ref'], matched_skills: [], private_cards: [],
      matched_cards: [{ id: 'dirty-ref', card_type: 'framework' as const, title: catalog.title, statement: catalog.snippet!,
        kb_citation_ids: [catalog.citationId], tags: { visibility: 'public' as const } }], guardrail_alerts: [], detected_risks: [],
      kb_citation_ids: [catalog.citationId], provisional_references: [],
    } } } } } : {}) })
    let prior
    for (const prompt of [
      '家长在朋友圈看到咱们发的内容加过来，不知道该怎么开启破冰和建立信任？',
      '要是聊到一半对方突然已读不回冷下来了，还能怎么自然回访唤醒？',
    ]) {
      const result = await agent.run({ mode: 'ask', viewer, prompt, previousConditions: prior, onTrace() {}, onDelta() {} })
      assert.equal(result.answer.kind, 'answered')
      assert.deepEqual(result.answer.citations.map(item => item.citationId), [usable.citationId])
      assert.doesNotMatch(result.finalText, /16 张截图|正文中的业务金额|【联系人】|【日期】|脱敏说明|0K|[，,]\s*$/u)
      assert.match(result.finalText, /先回应家长刚才关注的内容/)
      assert.equal(result.nextConditions.scenario, 'referral')
      prior = result.nextConditions
    }
  }
})

test('case step display removes list-only links and minor OCR noise without inventing a missing date or amount', () => {
  const steps = analogicalActions({ id: 'CASE-REF', card_type: 'case_summary', title: '回访参考', statement: '合成案例',
    tags: { visibility: 'public' }, steps: ['- [目录](./index) · 3 张截图', '先和【联系人】确认，在【日期】完成【事项】。',
      '0K，先确认家长最关心的是哪项服务，', '仅在核实后才告知家长，先不要承诺费用。'] })
  assert.deepEqual(steps, ['OK，先确认家长最关心的是哪项服务。', '仅在核实后才告知家长，先不要承诺费用。'])
})
