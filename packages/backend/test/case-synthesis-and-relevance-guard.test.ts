import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { analogicalActions } from '../src/agent/brain-candidates.js'
import { acceptSynthesizedCase } from '../src/agent/case-synthesis.js'
import { createAgentRuntime, type ModelGateway } from '../src/agent/index.js'
import { createBrainBridge, type BrainCard } from '../src/brain-bridge/index.js'

const gateway: ModelGateway = {
  isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: '' }),
  async completeJson() { return null },
  async streamText() { return null },
}
const run = { mode: 'ask', viewer: { userId: 'fixture', role: 'employee' }, onTrace() {}, onDelta() {} } as const

test('case-synthesis allows ordinary paraphrases while blocking fabricated commitments', () => {
  const source = [
    '先签电子协议再办理缴费，使用官方支付码。',
    '确认家长支持且学生能保证课后练习时间，并约定可上课时段。',
  ]
  const valid = {
    conclusion: '可以先引导签署电子协议，再通过官方缴费渠道付款，并提前确定上课时间。',
    steps: [
      '引导家长先签电子协议，再使用官方支付码完成缴费。',
      '确认学生能够保证课后练习，并确定后续可上课时间。',
    ],
  }
  assert.deepEqual(acceptSynthesizedCase(JSON.stringify(valid), source), valid)

  for (const bad of [
    '可以确定赠送配套训练营。',
    '保证考过目标水平后再付款。',
    '报名时可申请八折优惠价格。',
  ]) {
    assert.equal(acceptSynthesizedCase(JSON.stringify({ ...valid, steps: [bad] }), source), undefined)
  }

  const leaveOnly = ['请假需提前一天联系带班老师协调。']
  assert.equal(acceptSynthesizedCase(JSON.stringify({
    conclusion: '提前联系老师即可。',
    steps: ['先通过官方缴费渠道付款再协调。'],
  }), leaveOnly), undefined)
})

test('case-actions preserves payment and agreement evidence plus trailing schedule clauses', () => {
  const card: BrainCard = {
    id: 'CASE-PAY-SCHED',
    card_type: 'case_summary',
    title: '线上报名案例',
    statement: '使用官方支付码并签署电子协议。',
    steps: [
      '先签电子协议，再使用官方支付码缴费，原价 7580 优惠价 6580，退费扣除 20% 手续费。',
      '要求家长确认知晓，按全款缴费锁定名额，按报名顺序和空闲时间排班。',
    ],
    tags: { visibility: 'public' },
  }

  const payActions = analogicalActions(card, {
    query: '官方缴费渠道安全吗，怎么答？',
    scenario: 'payment',
    stripPricingTerms: true,
  })
  assert.deepEqual(payActions, ['先签电子协议，再使用官方支付码缴费。'])

  const schedActions = analogicalActions(card, {
    query: '试听之后打算转成线上正式班，一周大概排几次、怎么定时间？',
    scenario: 'trial',
    stripPricingTerms: true,
  })
  assert.deepEqual(schedActions, ['要求家长确认知晓，按报名顺序和空闲时间排班。'])

  const bookingCard: BrainCard = {
    id: 'CASE-BOOK-STRIP',
    card_type: 'case_summary',
    title: '试听沟通',
    statement: '先发试听申请表。',
    steps: ['先发试听申请表，全款缴费后锁定名额。'],
    tags: { visibility: 'public' },
  }
  assert.deepEqual(analogicalActions(bookingCard, {
    query: '试听课预约怎么走流程？',
    scenario: 'trial',
    stripPricingTerms: true,
  }), ['先发试听申请表。'])
})

test('payment predicate scenario enforces lexical support while trial metaphors still qualify', () => {
  const unrelated: BrainCard = {
    id: 'CASE-UNRELATED-PAY',
    card_type: 'case_summary',
    title: '线上报名成功 · 聊天截图转录',
    statement: '先了解英语基础与口语目标，再填写试听申请表，使用官方支付码。',
    steps: ['先了解英语基础与口语目标，再填写试听申请表。', '按约定使用官方支付码完成支付。'],
    case_distilled: true,
    tags: { visibility: 'public' },
    match_score: { literal: 0, archetype: 0, cosine: 0.62, semantic: 4.4, hop: 0, total: 4.4 },
  }
  assert.deepEqual(analogicalActions(unrelated, {
    query: '那系统里怎么看一名学员有没有缴费成功，步骤是什么？',
    scenario: 'payment',
    stripPricingTerms: true,
  }), [])
  assert.deepEqual(analogicalActions(unrelated, {
    query: '那如果是老学员续费也走官方码吗？',
    scenario: 'payment',
    stripPricingTerms: true,
  }), [])

  const booking: BrainCard = {
    id: 'CASE-TRIAL-META',
    card_type: 'case_summary',
    title: '线下报名成功 · 聊天截图转录',
    statement: '按流程填写试听申请表并预约时段。',
    steps: ['按流程填写试听申请表，并确认可试听时段。'],
    case_distilled: true,
    tags: { visibility: 'public' },
    match_score: { literal: 0, archetype: 0, cosine: 0.61, semantic: 4.2, hop: 0, total: 4.2 },
  }
  assert.deepEqual(analogicalActions(booking, {
    query: '如果家长想先让孩子感受一节看看合不合适，咱们怎么跟进安排？',
    scenario: 'trial',
    stripPricingTerms: true,
  }), ['按流程填写试听申请表，并确认可试听时段。'])
})

test('chat-transcript case citations never leak raw snippets when case_distilled is false', async () => {
  const citation: CitationItem = {
    citationId: 'document:raw-chat-fixture:v1:p1',
    kind: 'case',
    title: '线上未报名成功 · 聊天截图转录',
    snippet: '老师:需要先了解一下你的基础情况哟，再带你报名',
    visibility: 'public',
  }
  const card: BrainCard = {
    id: 'CASE-RAW-TRANSCRIPT',
    card_type: 'case_summary',
    title: citation.title,
    statement: '先了解学习基础与目标，再沟通报名安排。',
    steps: ['先了解学习基础与目标，再跟进试听报名安排。'],
    response: citation.snippet,
    case_distilled: false,
    kb_citation_ids: [citation.citationId],
    tags: { visibility: 'public' },
  }
  const agent = createAgentRuntime({
    gateway,
    knowledge: {
      async retrieve() { return { citations: [citation] } },
      async resolveForAnswer() { return citation },
      async preview() { assert.fail('raw snippet preview must not run') },
    },
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query() {
        return {
          ok: true as const,
          value: {
            match_mode: 'direct' as const,
            recommended_confidence: 'medium' as const,
            matched_cards: [card],
            direct_seed_ids: [card.id],
            matched_skills: [],
            private_cards: [],
            kb_citation_ids: [citation.citationId],
            detected_risks: [],
            guardrail_alerts: [],
            provisional_references: [],
          },
        }
      },
    },
  })
  const reply = await agent.run({ ...run, prompt: '线上试听排课前一般怎么沟通？' })
  assert.doesNotMatch(reply.finalText, /先按以下已核验的依据处理|基础情况哟|带你报名/)
  assert.notEqual(reply.answer.kind, 'answered')
})
