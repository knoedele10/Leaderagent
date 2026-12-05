import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, createModelGateway, createModelSettingsStore } from '../src/agent/index.js'
import { analogicalActions, choosePrinciples } from '../src/agent/brain-candidates.js'
import { analogicalDraft } from '../src/agent/brain-evidence.js'
import { cloudBusinessReply } from '../src/agent/cloud-presentation.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'
import type { KnowledgePort } from '../src/knowledge-adapter/port.js'

const viewer = { userId: 'u-emp', role: 'employee' } as const
const localCfg = { baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'local-leader-twin', modelLabel: 'local', supportsImage: false }
const citation = (citationId: string, title = '线上报名成功 · 聊天截图转录'): CitationItem => ({
  citationId, kind: 'case', title, visibility: 'public', snippet: title,
})

test('beginner anxiety routes cleanly without false blocking and fact queries prefer closed-won CASE-* over FW-ARCH-05', async () => {
  const prompt = '有个学生说自己英语基础很差，不敢开口，不知道能不能跟上'
  const u = analyzeTurn({ prompt })
  assert.equal(u.scenario, 'family_communication')
  assert.equal(u.purpose, 'case')
  assert.deepEqual(u.riskFlags, [])

  const case30: BrainCard = {
    id: 'CASE-0030', card_type: 'case_summary', title: '线下报名成功 · 聊天截图转录',
    statement: '针对口语初学者从星一阶段起步。', conditions: { format: 'offline' }, decisive_conditions: ['format'],
    case_context_conditions: ['format'], kb_citation_ids: ['c30'],
    tags: { visibility: 'public', risks: ['money', 'external_commitment', 'irreversible'] },
    match_score: { hop: 0, cosine: 0.65, literal: 4.8, archetype: 0, semantic: 4.9, total: 9.7 },
    response: [
      '- **老师** 你为什么想要在考完试才预约试听课呀？',
      '- **老师** 不用担心，先了解你的基础情况，再给你精准匹配适合的学习方案和课程体系。',
      '- **老师** 整体分三个阶段循序渐进提升口语表达。',
    ].join('\n'),
  }
  const fw05: BrainCard = {
    id: 'FW-ARCH-05', card_type: 'framework', title: '多条件门禁', statement: '缺失决定性条件前需安全前置核对。',
    tags: { visibility: 'public', risks: [] }, match_score: { hop: 1, cosine: 0.56, literal: 9.4, archetype: 7.5, semantic: 3.3, total: 20.2 },
  }
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_v, id) { return id === 'c30' ? citation('c30') : null },
  }
  const brainQuery: BrainQuery = {
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [fw05, case30], guardrail_alerts: [], detected_risks: ['money', 'external_commitment'],
    query_risks: [], kb_citation_ids: ['c30'], provisional_references: [],
  }
  const agent = createAgentRuntime({
    knowledge, gateway: createModelGateway(() => localCfg),
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() { return { ok: true, value: brainQuery } },
      async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } },
    },
  })

  const beginnerRes = await agent.run({ mode: 'ask', viewer, prompt, onTrace() {}, onDelta() {} })
  assert.equal(beginnerRes.answer.kind, 'answered')
  assert.deepEqual(beginnerRes.answer.riskFlags, [])
  assert.doesNotMatch(beginnerRes.finalText, /不要代为承诺|考完试才预约/)
  assert.match(beginnerRes.finalText, /精准匹配/)

  const factRes = await agent.run({
    mode: 'ask', viewer, prompt: '有新家长在问咱们都有哪些课程班型、每个阶段学什么', onTrace() {}, onDelta() {},
  })
  assert.equal(factRes.answer.kind, 'answered')
  assert.doesNotMatch(factRes.finalText, /缺失决定性条件/)
  assert.match(factRes.finalText, /三个阶段/)
})

test('choosePrinciples prioritizes closed-won cases and skips 1-hop FW-ARCH-05; extractTranscriptSteps drops chatter questions', () => {
  const lostCase: BrainCard = {
    id: 'CASE-0043', card_type: 'case_summary', title: '线下未报名成功 · 聊天截图转录',
    statement: '未成交案例', kb_citation_ids: [], tags: { visibility: 'public' },
    match_score: { hop: 0, cosine: 0.62, literal: 0, archetype: 0, semantic: 4.4, total: 4.4 },
    response: '- **老师** 你为什么想要在考完试才预约试听课呀？\n- **老师** 我们今年课程全面升级，配备专属双语教材和教研体系。',
  }
  const wonCase: BrainCard = {
    ...lostCase, id: 'CASE-0015', title: '线上报名成功 · 聊天截图转录',
    match_score: { hop: 0, cosine: 0.56, literal: 0, archetype: 0, semantic: 2.7, total: 2.7 },
  }
  const fw05: BrainCard = {
    id: 'FW-ARCH-05', card_type: 'framework', title: '多条件', statement: '缺失条件前先核对。',
    tags: { visibility: 'public' }, match_score: { hop: 1, cosine: 0.56, literal: 9.4, archetype: 7.5, semantic: 3.3, total: 20.2 },
  }
  const picked = choosePrinciples({
    match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
    matched_cards: [lostCase, wonCase, fw05], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [],
  }, {}, undefined, { preferCases: true })
  assert.equal(picked[0]?.id, 'CASE-0015')
  assert.ok(picked.every(c => c.id !== 'FW-ARCH-05'))

  const lines = analogicalActions(lostCase, { query: '家长嫌贵', stripPricingTerms: true })
  assert.deepEqual(lines, ['我们今年课程全面升级，配备专属双语教材和教研体系。'])
})

test('stuck priority clarifies first while SELF-ARCH-04 conflict answers cleanly and explicit延期 still guards', async () => {
  const stuck = analyzeTurn({ prompt: '这边有个事卡住了，不知道怎么排优先级' })
  assert.equal(stuck.isUnderspecified, true)

  const selfArch04: BrainCard = {
    id: 'SELF-ARCH-04', card_type: 'judgment', title: '母原则：已书面承诺客户履约节点优先',
    statement: '已对客户形成书面确认的履约事项优先保障，内部探索默认顺延。',
    tags: { visibility: 'public', risks: ['external_commitment'] },
    match_score: { hop: 0, cosine: 0.61, literal: 9.4, archetype: 0, semantic: 4.1, total: 13.5 },
  }
  const agent = createAgentRuntime({
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
    gateway: createModelGateway(() => localCfg),
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() {
        return { ok: true, value: { match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
          matched_cards: [selfArch04], guardrail_alerts: [], detected_risks: ['external_commitment'], query_risks: [],
          kb_citation_ids: [], provisional_references: [] } }
      },
      async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } },
    },
  })

  const priorityRes = await agent.run({
    mode: 'ask', viewer, prompt: '已书面确认交付节点的重点客户和内部探索项目撞档了，资源不够怎么取舍？',
    onTrace() {}, onDelta() {},
  })
  assert.equal(priorityRes.answer.kind, 'answered')
  assert.deepEqual(priorityRes.answer.riskFlags, [])
  assert.match(priorityRes.finalText, /优先保障/)

  const commitRes = await agent.run({ mode: 'ask', viewer, prompt: '能先答应重点客户延期一周吗？', onTrace() {}, onDelta() {} })
  assert.equal(commitRes.answer.kind, 'needs_verification')
  assert.ok(commitRes.answer.riskFlags.includes('external_commitment'))
  assert.equal(commitRes.answer.pendingLeaderConfirm, true)
})

test('cloudBusinessReply allows natural spoken wording when mandatory safety constraints stay intact, but rejects dropped prohibitions', async () => {
  const store = createModelSettingsStore()
  store.save({ provider: 'deepseek', apiKey: 'fixture-key', modelId: 'deepseek-flash' })
  let replyJson = JSON.stringify({ conclusion: '交接按这步来做，别让家长重复说明。', steps: ['交接时要主动对接并记下对方信息，别再让对方重复说明。'] })
  const run = {
    prompt: '家长抱怨重复问怎么交接？',
    gateway: createModelGateway(() => store.getGatewayConfig(), async () =>
      Response.json({ choices: [{ message: { content: replyJson } }] })),
  }
  const allowed = await cloudBusinessReply(run, 'analogy', {
    conclusion: '没有可以直接套用的原案，可以参考类似情况的处理方式。',
    steps: ['交接时须主动对接并记录对方信息，避免重复说明。'],
  }, false)
  assert.equal(allowed.value?.steps[0], '交接时要主动对接并记下对方信息，别再让对方重复说明。')

  replyJson = JSON.stringify({ conclusion: '可以这样先估一个时间。', steps: ['可以大概估一下数字时限。'] })
  const rejected = await cloudBusinessReply(run, 'analogy', {
    conclusion: '没有可以直接套用的原案。', steps: ['缺失条件前不可硬猜数字时限。'],
  }, false)
  assert.deepEqual(rejected, { reason: 'gate_rejected' })
})

test('direct RULE-0024 ignores unrelated format missingConditions and topic-aware extraction surfaces exact domain guidance', async () => {
  const rule24: BrainCard = {
    id: 'RULE-0024', card_type: 'policy_rule', title: '朋友圈培训 · 聊天截图转录',
    statement: '朋友圈文案避免复制刷屏导致折叠，需结合学员真实反馈微调。', kb_citation_ids: ['r24'], tags: { visibility: 'public' },
    match_score: { hop: 0, cosine: 0.65, literal: 4.0, archetype: 0, semantic: 4.5, total: 8.5 },
  }
  const directAgent = createAgentRuntime({
    knowledge: {
      async retrieve() { return { citations: [], missingConditions: ['format'], evidence: { case: { status: 'missing_conditions', missingConditions: ['format'] } } } },
      async preview() { return { status: 'not_found' } },
      async resolveForAnswer(_v, id) {
        return id === 'r24' ? { ...citation('r24', '朋友圈防折叠技巧'), snippet: rule24.statement } : null
      },
    },
    gateway: createModelGateway(() => localCfg),
    brain: { ...createBrainBridge({ enabled: true }), async query() {
      return { ok: true, value: { match_mode: 'direct', recommended_confidence: 'high', matched_skills: [], private_cards: [],
        matched_cards: [rule24], direct_seed_ids: ['RULE-0024'], guardrail_alerts: [], detected_risks: [],
        missing_conditions: [], kb_citation_ids: ['r24'], provisional_references: [] } }
    } },
  })
  const moments = await directAgent.run({ mode: 'ask', viewer, prompt: '发朋友圈宣传文案老被微信折叠，有什么防折叠建议？', onTrace() {}, onDelta() {} })
  assert.equal(moments.answer.kind, 'answered')
  assert.doesNotMatch(moments.finalText, /线上还是线下/)

  const leaveCase: BrainCard = {
    id: 'CASE-0031', card_type: 'case_summary', title: '线下报名成功 · 聊天截图转录', statement: '急诊可申请顺延。',
    conditions: { format: 'offline' }, decisive_conditions: ['format'], case_context_conditions: ['format'], kb_citation_ids: ['c31'],
    tags: { visibility: 'public' }, match_score: { hop: 0, cosine: 0.62, literal: 2.0, archetype: 0, semantic: 4.2, total: 6.2 },
    response: [
      '- **老师** 目前已经升级，使用国际认证的电子协议，安全性和保密性会更好。',
      '- **老师** 报名前请重点确认以下事项：',
      '  3、请假规则：调期需至少提前 1 日提交书面申请并经教务审核通过，急诊、重大疾病、突发意外凭医院诊断 / 事故证明可申请顺延，不作核销。',
      '- **老师** 我们的星一课程共 48 个课时、每期 24 次课、每次课 2 小时、有效期 12 个月一起学习进步。',
    ].join('\n'),
  }
  const fw05: BrainCard = { id: 'FW-ARCH-05', card_type: 'framework', title: '多条件', statement: '缺失条件前先核对。',
    tags: { visibility: 'public' }, match_score: { hop: 0, cosine: 0.63, literal: 4.0, archetype: 0, semantic: 4.5, total: 11.2 } }
  assert.deepEqual(choosePrinciples({ match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
    matched_cards: [fw05, leaveCase], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [] }, {}).map(c => c.id), ['CASE-0031'])

  const case14: BrainCard = { ...leaveCase, id: 'CASE-0014', kb_citation_ids: ['c14'],
    response: '- **老师** 一个班级 28–30 人左右，这个人数是经过多年教研、太少了没有氛围太多了老师照顾不过来的合理人数。' }
  const sizeDraft = analogicalDraft([leaveCase, case14], { query: '二十多人的班人太多，老师顾不过来孩子开口练习，怎么讲？', stripPricingTerms: true })
  assert.match(sizeDraft.steps[0] ?? '', /28–30/)

  const leaveLines = analogicalActions(leaveCase, { query: '已经开课了，临时生病去医院急诊，想申请这节课顺延不扣课时，怎么处理？', stripPricingTerms: true })
  assert.match(leaveLines[0] ?? '', /急诊.*顺延，不作核销/)
  assert.ok(leaveLines.every(line => (line.match(/（以核实为准）/gu)?.length ?? 0) < 3))

  const agreeAgent = createAgentRuntime({
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } },
      async resolveForAnswer(_v, id) { return id === 'c31' ? citation('c31') : null } },
    gateway: createModelGateway(() => localCfg),
    brain: { ...createBrainBridge({ enabled: true }), async query() {
      return { ok: true, value: { match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
        matched_cards: [leaveCase], guardrail_alerts: [], detected_risks: [], kb_citation_ids: ['c31'], provisional_references: [] } }
    }, async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } } },
  })
  const agree = await agreeAgent.run({ mode: 'ask', viewer, prompt: '对方主要是觉得电子协议要实名认证和人脸识别不放心，怎么解释比较好？', onTrace() {}, onDelta() {} })
  assert.equal(agree.answer.kind, 'answered')
  assert.match(agree.finalText, /国际认证的电子协议，安全性和保密性会更好/)
  assert.doesNotMatch(agree.finalText, /聚焦课程和教学价值/)
})
