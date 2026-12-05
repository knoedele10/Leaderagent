import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, createModelGateway, createModelSettingsStore } from '../src/agent/index.js'
import { choosePrinciples } from '../src/agent/brain-candidates.js'
import { redactAnalogicalSpecifics } from '../src/agent/brain-claims.js'
import { isSameTaskFollowUp } from '../src/agent/understand.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'
import type { KnowledgePort } from '../src/knowledge-adapter/port.js'

const viewer = { userId: 'u-emp', role: 'employee' } as const

const case30Card: BrainCard = {
  id: 'CASE-0030',
  card_type: 'case_summary',
  title: '线下报名成功 · 聊天截图转录',
  statement: '先了解基础情况，再拆解课程体系和师资教研保障。',
  steps: ['先了解基础情况，再拆解课程体系和师资教研保障。'],
  conditions: { format: 'offline' },
  decisive_conditions: ['format'],
  case_context_conditions: ['format'],
  kb_citation_ids: ['case-0030-c1'],
  tags: { visibility: 'public', risks: ['money', 'external_commitment', 'irreversible'] },
  match_score: { hop: 0, cosine: 0.61, literal: 4.8, archetype: 0, semantic: 3.4, total: 8.2 },
}

const selfArch01Card: BrainCard = {
  id: 'SELF-ARCH-01',
  card_type: 'judgment',
  title: '母原则：合同外额外权益与费用让渡不得擅自承诺',
  statement: '超出书面政策的外延让渡不得口头先行答应。',
  tags: { visibility: 'public', risks: ['money', 'external_commitment'] },
  match_score: { hop: 1, cosine: 0.56, literal: 0, archetype: 0, semantic: 2.5, total: 2.5 },
}

const case30Citation: CitationItem = {
  citationId: 'case-0030-c1',
  kind: 'case',
  title: '线下报名成功 · 聊天截图转录',
  snippet: '先了解基础情况，再拆解课程体系和师资教研保障。',
  visibility: 'public',
}

test('analyzeTurn routes value objections to case communication while keeping concessions and official rules guarded', () => {
  const turn2 = analyzeTurn({
    prompt: '对方主要是觉得价格太高，具体说的是：课程真的值得吗',
    previousConditions: { pendingQuestion: '这里有家长说价格问题' },
  })
  assert.equal(turn2.scenario, 'family_communication')
  assert.equal(turn2.purpose, 'case')
  assert.deepEqual(turn2.riskFlags, [])
  assert.equal(turn2.isUnderspecified, false)

  const standalone = analyzeTurn({ prompt: '对方主要是觉得价格太高，具体说的是：课程真的值得吗' })
  assert.equal(standalone.scenario, 'family_communication')
  assert.equal(standalone.purpose, 'case')
  assert.deepEqual(standalone.riskFlags, [])
  assert.equal(standalone.isUnderspecified, false)

  const shortFollowUp = analyzeTurn({
    prompt: '对方主要是觉得价格太高',
    previousConditions: { pendingQuestion: '这里有家长说价格问题' },
  })
  assert.equal(shortFollowUp.scenario, 'family_communication')
  assert.equal(shortFollowUp.purpose, 'case')
  assert.equal(shortFollowUp.isUnderspecified, false)
  assert.deepEqual(shortFollowUp.riskFlags, [])

  const comparison = analyzeTurn({ prompt: '家长觉得太贵，性价比高不高，怎么回复家长？' })
  assert.equal(comparison.scenario, 'family_communication')
  assert.equal(comparison.purpose, 'case')
  assert.deepEqual(comparison.riskFlags, [])

  const openPrice = analyzeTurn({ prompt: '这里有家长说价格问题' })
  assert.equal(openPrice.scenario, undefined)
  assert.equal(openPrice.isUnderspecified, true)
  assert.deepEqual(openPrice.riskFlags, [])

  const discount = analyzeTurn({ prompt: '家长觉得太贵，能不能打折优惠或者便宜点？' })
  assert.ok(discount.riskFlags.includes('money'))
  assert.notEqual(discount.purpose, 'case')

  const extraGift = analyzeTurn({ prompt: '家长嫌贵要求多送两节赠课，能先答应吗？' })
  assert.ok(extraGift.riskFlags.includes('money'))
  assert.ok(extraGift.riskFlags.includes('external_commitment'))

  const refundCut = analyzeTurn({ prompt: '家长嫌贵想退费减免怎么算？' })
  assert.equal(refundCut.scenario, 'refund')
  assert.ok(refundCut.riskFlags.includes('money'))
  assert.ok(refundCut.riskFlags.includes('irreversible'))

  const official = analyzeTurn({ prompt: '家长觉得价格太高，正式制度里有没有规定？' })
  assert.equal(official.requiresOfficialPolicy, true)
  assert.equal(official.purpose, 'policy')

  const competitor = '家长还在拿我们跟同行对比，说别人家便宜不少，怎么回比较好？'
  const prevTurn2 = { scenario: 'family_communication', activeQuestion: '对方主要是觉得价格太高，具体说的是：课程真的值得吗' }
  assert.equal(isSameTaskFollowUp(competitor, prevTurn2), true)
  const compTurn = analyzeTurn({ prompt: competitor, previousConditions: prevTurn2 })
  assert.equal(compTurn.scenario, 'family_communication')
  assert.equal(compTurn.purpose, 'case')
  assert.deepEqual(compTurn.riskFlags, [])

  const cheaperAsk = analyzeTurn({ prompt: '家长说如果能便宜500或者多送两节赠课今天就报名，我能先答应下来吗？' })
  assert.ok(cheaperAsk.riskFlags.includes('money'))
  assert.ok(cheaperAsk.riskFlags.includes('external_commitment'))
})

test('value objection sends only safe CASE takeaways and returns natural talk-tracks', async () => {
  const store = createModelSettingsStore()
  store.save({ provider: 'deepseek', apiKey: 'fixture-key-only', modelId: 'deepseek-flash' })
  const payloads: Array<{ question: string; mode?: string; references: Array<{ title: string; tags?: string[]; summary?: string; points?: string[] }>; notes?: string[] }> = []
  const talkTrack = '先接住家长的价格顾虑，再把配套服务说透：“我们不是单卖一节课，从基础摸底、分阶练习到课后老师带学和答疑是一整套安排，您可以先带孩子体验一节看值不值。”'
  const gateway = createModelGateway(() => store.getGatewayConfig(), async (_url, init) => {
    const body = JSON.parse(String(init.body))
    payloads.push(JSON.parse(body.messages[1].content))
    return Response.json({ choices: [{ message: { content: talkTrack } }] })
  })
  const brainQuery: BrainQuery = {
    match_mode: 'analogical',
    recommended_confidence: 'low',
    matched_skills: [],
    private_cards: [],
    matched_cards: [case30Card, selfArch01Card],
    guardrail_alerts: [],
    detected_risks: ['money', 'external_commitment'],
    query_risks: [],
    kb_citation_ids: ['case-0030-c1'],
    provisional_references: [],
  }
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } },
    async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_viewer, id) { return id === 'case-0030-c1' ? case30Citation : null },
  }
  const agent = createAgentRuntime({
    knowledge,
    gateway,
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() { return { ok: true, value: brainQuery } },
      async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } },
    },
  })

  const res = await agent.run({
    mode: 'ask',
    viewer,
    prompt: '对方主要是觉得价格太高，具体说的是：课程真的值得吗',
    previousConditions: { pendingQuestion: '这里有家长说价格问题' },
    onTrace() {},
    onDelta() {},
  })

  assert.equal(res.answer.kind, 'answered')
  assert.deepEqual(res.answer.riskFlags, [])
  assert.equal(res.answer.pendingLeaderConfirm, false)
  assert.equal(res.answer.confidence, 'medium')
  assert.deepEqual(res.answer.steps, [])
  assert.deepEqual(res.answer.citations.map(c => c.citationId), ['case-0030-c1'])
  assert.equal(res.answer.citations[0]?.snippet, undefined)
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0]?.question, '对方主要是觉得价格太高,具体说的是:课程真的值得吗')
  assert.equal(payloads[0]?.mode, 'talk_track')
  assert.ok(payloads[0]?.references.some(r => [r.summary, ...(r.points ?? [])].some(t => t?.includes('先了解基础情况'))))
  assert.doesNotMatch(JSON.stringify(payloads[0]), /SELF-ARCH-01|7580|6580/)
  assert.equal(res.finalText, talkTrack)
})

test('direct CASE-* communication passes while genuine concessions and RULE-* risks remain strictly guarded', async () => {
  let cloudCalls = 0
  const store = createModelSettingsStore()
  store.save({ provider: 'deepseek', apiKey: 'fixture-key-only', modelId: 'deepseek-flash' })
  const talkTrack = '可以先了解基础情况，再说明课程体系和师资教研安排，先用一句话回应家长顾虑。'
  const gateway = createModelGateway(() => store.getGatewayConfig(), async () => {
    cloudCalls++
    return Response.json({ choices: [{ message: { content: talkTrack } }] })
  })
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [case30Citation] } },
    async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_viewer, id) { return id === 'case-0030-c1' ? case30Citation : null },
  }
  const directBrain: BrainQuery = {
    match_mode: 'direct', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [case30Card], direct_seed_ids: ['CASE-0030'], guardrail_alerts: [],
    detected_risks: ['money', 'external_commitment'], query_risks: [],
    kb_citation_ids: ['case-0030-c1'], provisional_references: [],
  }
  const directAgent = createAgentRuntime({
    knowledge, gateway,
    brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: directBrain } } },
  })

  const valueReply = await directAgent.run({ mode: 'ask', viewer, prompt: '家长说线下课程真的值得吗', onTrace() {}, onDelta() {} })
  assert.equal(valueReply.answer.kind, 'answered')
  assert.deepEqual(valueReply.answer.riskFlags, [])
  assert.deepEqual(valueReply.answer.steps, [])
  assert.equal(valueReply.finalText, talkTrack)
  assert.equal(cloudCalls, 1)

  const concessionReply = await directAgent.run({ mode: 'ask', viewer, prompt: '家长觉得价格太高，能不能优惠打折或者多送两节赠课？', onTrace() {}, onDelta() {} })
  assert.equal(concessionReply.answer.kind, 'answered')
  assert.equal(concessionReply.answer.pendingLeaderConfirm, false)
  assert.ok(concessionReply.answer.riskFlags.includes('money'))
  assert.doesNotMatch(concessionReply.finalText, /不要代为承诺/)
  assert.equal(cloudCalls, 2)

  const ruleOnlyBrain: BrainQuery = {
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [{
      id: 'RULE-5', card_type: 'policy_rule', title: '退费折扣红线', statement: '不得私自返现 300 元。',
      tags: { visibility: 'public', risks: ['money'] },
      match_score: { hop: 0, cosine: 0.60, literal: 0, archetype: 0, semantic: 3.6, total: 3.6 },
    }],
    guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: [], provisional_references: [],
  }
  const ruleAgent = createAgentRuntime({
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
    gateway,
    brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: ruleOnlyBrain } } },
  })
  const ruleGuarded = await ruleAgent.run({ mode: 'ask', viewer, prompt: '对方觉得性价比太高怎么沟通？', onTrace() {}, onDelta() {} })
  assert.equal(ruleGuarded.answer.kind, 'answered')
  assert.equal(ruleGuarded.answer.pendingLeaderConfirm, false)
  assert.deepEqual(ruleGuarded.answer.riskFlags, ['money'])
  assert.equal(cloudCalls, 3)
})

test('Turn 1 clarification suppresses speculative principle risks while Turn 2 extracts clean teacher takeaways', async () => {
  assert.doesNotMatch(redactAnalogicalSpecifics('一共 48 个课时，三个小时试听体验。'), /48 个课时|三个小时/)
  const transcriptResponse = [
    '- *【日期】14:40*', '- **学生** 0kk，我高考英语只有 65 分。',
    '- **老师** 原价 7580 优惠价 6580，退费扣除 20% 手续费。', '- **老师** 一共 48 个课时，三个小时试听体验。',
    '- **老师** 我们今年课程进行全面升级，整套体系包含 【学校】 出版社出版的专属双语教材和教研把关，三阶递进；',
    '- **老师** 老师既是听力教练，帮你打磨语感，也是表达教练，配合课后作业批改帮你敢开口、会表达；',
    '- **老师** 课程包含基础情况评估和体系化学习方案，共 48 个课时、三个小时起步，按阶段稳步推进。',
  ].join('\n')
  const weakRisk: BrainCard = { ...selfArch01Card, match_score: { hop: 0, cosine: 0.54, literal: 0, archetype: 0, semantic: 2.21, total: 2.21 } }
  const fw0 = { id: 'FW-ARCH-03', card_type: 'framework', title: '安抚', statement: '先共情再保障。', tags: { visibility: 'public' as const },
    match_score: { hop: 0, cosine: 0.71, literal: 9.4, archetype: 7.5, semantic: 6.95, total: 23.85 } }
  const fw1 = { ...fw0, id: 'FW-ARCH-05', statement: '缺失条件前先核对。', match_score: { hop: 1, cosine: 0.58, literal: 9.4, archetype: 7.5, semantic: 3.34, total: 20.24 } }
  const baseQ: BrainQuery = { match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
    matched_cards: [fw0, fw1], guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: [], provisional_references: [] }
  assert.deepEqual(choosePrinciples(baseQ, {}).map(c => c.id), ['FW-ARCH-03'])
  assert.equal(choosePrinciples({ ...baseQ, matched_cards: [weakRisk] }, {}, undefined, { preferCases: true }).length, 0)
  const transcriptCard: BrainCard = {
    ...case30Card, response: transcriptResponse,
    steps: ['- *【日期】14:40* - **学生** 0kk', '高考 65 分'],
  }
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } },
    async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_viewer, id) { return id === 'case-0030-c1' ? case30Citation : null },
  }
  const query: BrainQuery = {
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [selfArch01Card, transcriptCard], guardrail_alerts: [],
    detected_risks: ['money', 'external_commitment'], query_risks: [],
    kb_citation_ids: ['case-0030-c1'], provisional_references: [],
  }
  const agent = createAgentRuntime({
    knowledge,
    gateway: createModelGateway(() => ({
      baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'local-leader-twin', modelLabel: 'local', supportsImage: false,
    })),
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() { return { ok: true, value: query } },
      async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } },
    },
  })

  const turn1 = await agent.run({ mode: 'ask', viewer, prompt: '这里有家长说价格问题', onTrace() {}, onDelta() {} })
  assert.equal(turn1.answer.kind, 'needs_more_info')
  assert.deepEqual(turn1.answer.riskFlags, [])
  assert.equal(turn1.answer.pendingLeaderConfirm, false)

  const turn2 = await agent.run({
    mode: 'ask', viewer, prompt: '对方主要是觉得价格太高，具体说的是：课程真的值得吗',
    previousConditions: turn1.nextConditions, previousClarifyRounds: turn1.nextClarifyRounds,
    onTrace() {}, onDelta() {},
  })
  assert.equal(turn2.answer.kind, 'answered')
  assert.deepEqual(turn2.answer.riskFlags, [])
  assert.equal(turn2.answer.pendingLeaderConfirm, false)
  const joined = turn2.answer.steps.join('\n')
  assert.match(joined, /合作出版社.*三阶递进。/)
  assert.match(joined, /听力教练/)
  assert.doesNotMatch(turn2.finalText, /\*\*老师\*\*|【日期】|【学校】|；$|0kk|7580|退费扣除|48 个课时|三个小时/m)
})
