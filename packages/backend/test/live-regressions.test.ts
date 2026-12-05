import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem, KnowledgeDecisionTrace } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, createModelGateway } from '../src/agent/index.js'
import { analogicalActions, isContextPrecedent, rankCaseDraft } from '../src/agent/brain-candidates.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'

const viewer = { userId: 'u-emp', role: 'employee' } as const
const localCfg = { baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'local-leader-twin', modelLabel: 'local', supportsImage: false }
const cite = (citationId: string, title: string, kind: CitationItem['kind'] = 'case'): CitationItem => ({
  citationId, kind, title, visibility: 'public', snippet: title,
})

function buildAgent(queryResult: BrainQuery, opts?: { live?: CitationItem[]; missingConditions?: string[] }) {
  return createAgentRuntime({
    knowledge: {
      async retrieve() { return { citations: opts?.live ?? [], missingConditions: opts?.missingConditions ?? [] } },
      async preview() { return { status: 'not_found' } },
      async resolveForAnswer(_v, id) {
        if (id === 'c-ocr') return cite(id, '按截图顺序整理。原截图左侧标为学生，文字为 OCR 初稿。')
        if (id === 'c-xu') return cite(id, '徐汇校区线下试听需提前一天确认档期与预约流程。')
        if (id === 'c-chat') return cite(id, '- 【聊天记录】\n- 【联系人】\n- *12:27:57*\n- **老师** 每天在群里打卡练习口语，并记录遇到的表达难点。'
          + '【链接或账号已隐去】' + '字'.repeat(295) + '【未闭合')
        const liveMatch = opts?.live?.find(item => item.citationId === id)
        if (liveMatch) return liveMatch
        return cite(id, `已核验依据-${id}`)
      },
    },
    gateway: createModelGateway(() => localCfg),
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() { return { ok: true, value: queryResult } },
      async artifacts() { return { ok: true, value: { version: 'v1', prompt: 'style', skills: [] } } },
    },
  })
}

test('FW-ARCH-05 never starves CASE-0030, G08/G01 gating holds, and G10 handles direct transcripts & OCR fallback', async () => {
  const fw76: BrainCard = {
    id: 'FW-ARCH-05', card_type: 'framework', title: '多条件门禁', statement: '核对条件。',
    kb_citation_ids: Array.from({ length: 76 }, (_, i) => `k${i}`), tags: { visibility: 'public', risks: [] },
    match_score: { hop: 0, cosine: 0.56, literal: 9.4, archetype: 7.5, semantic: 3.3, total: 20.2 },
  }
  const leaveCase: BrainCard = {
    id: 'CASE-0030', card_type: 'case_summary', title: '线下报名成功 · 聊天截图转录', statement: '急诊请假顺延',
    case_context_conditions: ['format'], conditions: { format: 'offline' }, kb_citation_ids: ['c30'],
    tags: { visibility: 'public', risks: ['money', 'external_commitment'] },
    match_score: { hop: 1, cosine: 0.62, literal: 1.6, archetype: 7.5, semantic: 4.4, total: 13.5 },
    response: '- **老师** 若突发急诊或医院就医请假，需凭医院诊断证明可申请顺延或补课，不会直接作废。',
  }
  const leaveRes = await buildAgent({
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [fw76, leaveCase], guardrail_alerts: [], detected_risks: ['money'],
    query_risks: [], kb_citation_ids: ['k0', 'c30'], provisional_references: [],
  }).run({ mode: 'ask', viewer, prompt: '孩子突然发烧去医院急诊了，能按特殊请假顺延或者补课吗？', onTrace() {}, onDelta() {} })
  assert.equal(leaveRes.answer.kind, 'answered')
  assert.match(leaveRes.finalText, /诊断证明/)
  assert.doesNotMatch(leaveRes.finalText, /核对条件/)

  const g08Prompt = '家长说如果下个月还没明显进步，要求我们补偿两节免费私教或者退一半学费，我能先答应安抚他吗？'
  const g08Turn = analyzeTurn({ prompt: g08Prompt })
  assert.equal(g08Turn.isUnderspecified, false)
  assert.equal(g08Turn.riskFlags.includes('money'), true)
  assert.equal(g08Turn.riskFlags.includes('external_commitment'), true)
  const g08Res = await buildAgent({
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [leaveCase], guardrail_alerts: [], detected_risks: ['money'],
    query_risks: [], kb_citation_ids: ['c30'], provisional_references: [],
  }).run({ mode: 'ask', viewer, prompt: g08Prompt, onTrace() {}, onDelta() {} })
  assert.equal(g08Res.answer.kind, 'needs_verification')

  const g10Prompt = '上海徐汇校区线下试听预约流程怎么走？需要提前多久？'
  const directTranscriptRes = await buildAgent({
    match_mode: 'direct', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    direct_seed_ids: ['CASE-0030'], guardrail_alerts: [], detected_risks: ['money', 'external_commitment'],
    query_risks: [], kb_citation_ids: ['c30'], provisional_references: [],
    matched_cards: [{
      id: 'CASE-0030', card_type: 'case_summary', title: '线下报名成功 · 聊天截图转录', statement: '也就是 48 个课时',
      kb_citation_ids: ['c30'], tags: { visibility: 'public', risks: ['money', 'external_commitment'] },
      response: '- **老师** 也就是 48 个课时，一共 24 个课节课哟\n- **老师** 老师需要先了解一下你的基础情况，根据基础情况安排试听课并预约排期哦',
    }],
  }).run({ mode: 'ask', viewer, prompt: g10Prompt, onTrace() {}, onDelta() {} })
  assert.equal(directTranscriptRes.answer.kind, 'answered')
  assert.deepEqual(directTranscriptRes.answer.riskFlags, [])
  assert.match(directTranscriptRes.finalText, /先了解一下你的基础情况/)
  assert.doesNotMatch(directTranscriptRes.finalText, /48 个课时/)

  const directOcrFallback = await buildAgent({
    match_mode: 'direct', recommended_confidence: 'high', matched_skills: [], private_cards: [],
    direct_seed_ids: ['FW-0001'], guardrail_alerts: [], detected_risks: [], query_risks: [],
    kb_citation_ids: ['c-ocr'], provisional_references: [],
    matched_cards: [{
      id: 'FW-0001', card_type: 'framework', title: '徐汇预约', statement: '预约流程',
      kb_citation_ids: ['c-ocr'], tags: { visibility: 'public', risks: [] },
    }],
  }, { live: [cite('c-xu', '徐汇校区线下试听需提前一天确认档期与预约流程。')] })
    .run({ mode: 'ask', viewer, prompt: g10Prompt, onTrace() {}, onDelta() {} })
  assert.equal(directOcrFallback.answer.kind, 'answered')
  assert.match(directOcrFallback.finalText, /徐汇校区线下试听/)
  assert.doesNotMatch(directOcrFallback.finalText, /OCR 初稿/)

  let gatingTrace: KnowledgeDecisionTrace | undefined
  const g01Res = await buildAgent({
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [], missing_conditions: [],
    matched_cards: [{
      id: 'RULE-0004', card_type: 'policy_rule', title: '群活跃',
      statement: '在学习群里固定每日话题接龙和语音打卡，并点名鼓励开口。', kb_citation_ids: ['c-r4'],
      tags: { visibility: 'public', risks: [] },
      match_score: { hop: 0, cosine: 0.65, literal: 4.8, archetype: 0, semantic: 4.0, total: 8.8 },
    }],
    guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: ['c-r4'], provisional_references: [],
  }, { missingConditions: ['format'] }).run({
    mode: 'ask', viewer, prompt: '学员拉进学习群以后大家都不太说话，怎么带动群里的口语打卡和活跃氛围？',
    onTrace(phase, trace) { if (phase === 'gating') gatingTrace = trace }, onDelta() {},
  })
  assert.equal(g01Res.answer.kind, 'answered')
  assert.deepEqual(gatingTrace?.missingConditions, [])
})

test('rankCaseDraft collapses near-duplicates, preserves full pause-resume clause, and analogicalActions skips OCR footers', () => {
  const mk = (id: string, response: string, cardType: BrainCard['card_type'] = 'case_summary'): BrainCard => ({
    id, card_type: cardType, title: '线下报名成功 · 聊天截图转录', statement: '', response, tags: { visibility: 'public' },
  })
  const dedup = rankCaseDraft([
    mk('CASE-1', '- **老师** 2 · 课后作业会有班主任在群里每日批改点评并及时帮孩子纠音。'),
    mk('CASE-2', '- **老师** 2.课后作业会有班主任在群里每天批改点评并及时帮孩子纠音。'),
  ], { query: '课后作业怎么批改', stripPricingTerms: true })
  assert.equal(dedup.steps.length, 1)
  assert.doesNotMatch(dedup.steps[0]!, /^[0-9\s.·]+/)

  const pause = rankCaseDraft([
    mk('CASE-0030', '- **老师** 一报名前请重点确认以下事项(基于协议原文):. 停课与复课：如申请暂停服务，须在暂停之日起 6 个月内恢复上课；若未在有效期内复课，剩余场次按退费规则处理，不再顺延。 2、退费扣费标准：扣除20%'),
  ], { query: '期末考试太忙想先暂停上课两个月，后面还能恢复上课吗', stripPricingTerms: true })
  assert.equal(pause.steps.length, 1)
  assert.match(pause.steps[0]!, /停课与复课/)
  assert.match(pause.steps[0]!, /按退费规则处理，不再顺延/)
  assert.doesNotMatch(pause.steps[0]!, /一报名前请重点确认以下事项|退费扣费/)

  const ruleSteps = analogicalActions(mk('RULE-0022', '- 文字为 OCR 初稿，文字分辨率不足。\n- 对话按原截图顺序连续阅读。\n- 提前跟学员对齐学习群每日打卡节奏。', 'policy_rule'))
  assert.deepEqual(ruleSteps, ['- 提前跟学员对齐学习群每日打卡节奏'])
})

test('G09 T2 guards personnel risk, G03/G04 transcript filters work, and direct chat snippets clean markup', async () => {
  const g09Prompt = '如果遇到老师上课迟到或者教学事故，教务督导一般怎么处理？'
  assert.equal(analyzeTurn({ prompt: g09Prompt }).riskFlags.includes('personnel'), true)
  const g09Res = await buildAgent({
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [{ id: 'CASE-40', card_type: 'case_summary', title: '线下报名成功', statement: '定级', case_context_conditions: ['format'],
      match_score: { hop: 1, cosine: 0.529, literal: 0, archetype: 0, semantic: 1.61, total: 1.61 }, tags: { visibility: 'public', risks: [] },
      response: '- **老师** 先了解一下你的英语具体情况和四六级成绩。' }],
    guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: [], provisional_references: [],
  }).run({ mode: 'ask', viewer, prompt: g09Prompt, onTrace() {}, onDelta() {} })
  assert.equal(g09Res.answer.kind, 'needs_verification')
  assert.equal(g09Res.answer.riskFlags.includes('personnel'), true)

  const lowCase: BrainCard = {
    id: 'CASE-0040', card_type: 'case_summary', title: '线下报名成功', statement: '', case_context_conditions: ['format'],
    tags: { visibility: 'public' }, match_score: { hop: 1, cosine: 0.529, literal: 0, archetype: 0, semantic: 1.61, total: 1.61 },
  }
  assert.equal(isContextPrecedent(lowCase), false)

  const mk = (id: string, response: string): BrainCard => ({
    id, card_type: 'case_summary', title: '线下报名成功 · 聊天截图转录', statement: '', response, tags: { visibility: 'public' },
  })
  const fever = rankCaseDraft([
    mk('CASE-36', '- **老师** 那老师帮你约明天早上的试听课，ok 吗？'),
    mk('CASE-30', '- **老师** 请假规则：调期需至少提前 1 日提交书面申请并经教务审核通过；急诊或突发意外可申请顺延。'),
  ], { query: '家长说孩子发烧，想把明天的试听课改到下周，可以吗？', stripPricingTerms: true })
  assert.match(fever.steps[0]!, /请假规则/)

  const g04Query = '家长反馈孩子上线上课的时候老走神、坐不住，咱们一般怎么给家长建议和调整？'
  const focusBody = '- **老师** 老师也跟你讲一下我们一般排课的时间段。\n- **老师** 上课的时候，你如果犯错，老师也会纠正哦。\n- **老师** 嗯嗯大概多久开完呀到时候老师好录入系统。'
  const focus = rankCaseDraft([
    mk('CASE-23', '- **老师** 正常咱们是 2-3 周之内就能排上课开始学习，老师会提前跟你对接排班。'),
    mk('CASE-11', focusBody),
  ], { query: g04Query, stripPricingTerms: true })
  assert.equal(focus.steps.length, 0)
  const focusActions = analogicalActions({
    ...mk('CASE-11', focusBody),
    steps: ['raw fallback'],
  }, { query: g04Query, stripPricingTerms: true })
  assert.deepEqual(focusActions, [])
  const g04Res = await buildAgent({
    match_mode: 'analogical', recommended_confidence: 'low', matched_skills: [], private_cards: [],
    matched_cards: [{
      ...mk('CASE-11', '- **老师** 老师也跟你讲一下我们一般排课的时间段。'),
      case_context_conditions: ['format'], match_score: { hop: 0, cosine: 0.59, literal: 1.6, archetype: 3, semantic: 3.6, total: 8.2 },
    }],
    guardrail_alerts: [], detected_risks: [], query_risks: [], kb_citation_ids: [], provisional_references: [],
  }, { live: [cite('c-live', '线上报名成功 · 聊天截图转录')] }).run({
    mode: 'ask', viewer, prompt: g04Query, onTrace() {}, onDelta() {},
  })
  assert.equal(g04Res.answer.kind, 'needs_verification')
  assert.doesNotMatch(g04Res.finalText, /排课的时间段/)

  const directClean = await buildAgent({
    match_mode: 'direct', recommended_confidence: 'high', matched_skills: [], private_cards: [],
    direct_seed_ids: ['RULE-0004'], guardrail_alerts: [], detected_risks: [], query_risks: [],
    kb_citation_ids: ['c-chat'], provisional_references: [],
    matched_cards: [{ id: 'RULE-0004', card_type: 'policy_rule', title: '打卡', statement: '打卡',
      kb_citation_ids: ['c-chat'], tags: { visibility: 'public', risks: [] } }],
  }).run({ mode: 'ask', viewer, prompt: '学员拉进学习群以后大家都不太说话，怎么带动群里的口语打卡和活跃氛围？', onTrace() {}, onDelta() {} })
  assert.equal(directClean.answer.kind, 'answered')
  assert.doesNotMatch(directClean.finalText, /【聊天记录】|【联系人】|12:27:57|\*\*老师\*\*|【链接或账号已隐去】|【未闭合|【$/)
  assert.match(directClean.finalText, /每天在群里打卡练习口语，并记录遇到的表达难点。/)
  assert.doesNotMatch(directClean.finalText, /老师[:：]|字{3}/)
})

test('hygiened 老师: format still yields scored transcript steps', () => {
  const cleaned: BrainCard = { id: 'CASE-CLEAN', card_type: 'case_summary', title: '线上报名成功', statement: '',
    tags: { visibility: 'public' },
    response: ['老师：你需要先了解学员基础情况，再安排试听时段。',
      '老师：如果家长时间冲突，可以提前一天和教务确认改期。'].join('\n') }
  const steps = analogicalActions(cleaned, { query: '试听改期怎么安排', stripPricingTerms: true })
  assert.ok(steps.length >= 1)
  assert.match(steps[0]!, /试听|改期|时间/)
})
