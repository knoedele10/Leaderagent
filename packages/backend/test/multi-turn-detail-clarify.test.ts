import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem, TurnRole } from '@leader/shared'
import { createAgentRuntime, type ModelGateway } from '../src/agent/index.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'

const viewer = { userId: 'emp-detail', role: 'employee' } as const

const caseCard: BrainCard = {
  id: 'CASE-TRIAL-VAL',
  card_type: 'case_summary',
  title: '价格异议转试听体验',
  statement: '家长嫌总价高时先了解具体顾虑，邀请孩子先上一节试听课感受节奏。',
  steps: ['先了解是预算问题还是对效果没底，再邀请先预约试听体验课。'],
  kb_citation_ids: ['doc:case-val:v1:p1'],
  tags: { visibility: 'public' },
  match_score: { hop: 0, cosine: 0.78, literal: 2, archetype: 0, semantic: 4, total: 9 },
}

const caseCit: CitationItem = {
  citationId: 'doc:case-val:v1:p1',
  kind: 'case',
  visibility: 'public',
  title: '试听成交案例',
  snippet: '家长嫌总价高时先了解具体顾虑，再安排试听体验课。',
}

test('multi-turn detail clarify reads user answer, crosses scenario if short answer, redacts PII, and stops cleanly on ready=true', async () => {
  const openPayloads: Array<Record<string, unknown>> = []
  const replyPayloads: Array<Record<string, unknown>> = []

  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      const parsed = JSON.parse(params.userPrompt) as Record<string, unknown>
      if (Array.isArray(parsed.references)) {
        replyPayloads.push(parsed)
        return '“理解您担心预算，其实孩子还没试听过，咱们先约一节试听课感受下节奏，再决定完全不迟。”'
      }
      openPayloads.push(parsed)
      if (!parsed.dialogue) {
        return JSON.stringify({
          followUp: '家长嫌贵主要是觉得总价超出预算，还是拿我们和别家比价？',
          clarifications: [
            { label: '超出预算', fill: '主要卡在总价：' },
            { label: '对比别家', fill: '家长也在比别家：' },
          ],
        })
      }
      if (String(parsed.latestAnswer ?? '').includes('没试听过')) {
        return JSON.stringify({
          ready: false,
          followUp: '既然还没试听过，对方是担心孩子跟不上进度，还是怕时间不好安排？',
          clarifications: [
            { label: '担心跟不上', fill: '家长主要怕孩子跟不上：' },
            { label: '时间难安排', fill: '主要是时间不好凑：' },
          ],
        })
      }
      return JSON.stringify({ ready: true })
    },
    async streamText() { return null },
  }

  const brainData: BrainQuery = {
    match_mode: 'analogical',
    recommended_confidence: 'medium',
    matched_cards: [caseCard],
    matched_skills: [],
    private_cards: [],
    kb_citation_ids: [caseCit.citationId],
    detected_risks: [],
    guardrail_alerts: [],
    provisional_references: [],
  }

  const agent = createAgentRuntime({
    gateway,
    knowledge: {
      async retrieve() { return { citations: [caseCit] } },
      async resolveForAnswer(_v, id) { return id === caseCit.citationId ? caseCit : null },
      async preview() { return { status: 'not_found' } },
    },
    brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: brainData } } },
  })

  const history: Array<{ role: TurnRole; content: string }> = []
  // Round 1: vague short price prompt -> asks round 1 detail question
  const r1 = await agent.run({ mode: 'ask', viewer, modelId: 'deepseek-flash', prompt: '家长嫌太贵怎么办', onTrace() {}, onDelta() {} })
  assert.equal(r1.answer.kind, 'needs_more_info')
  assert.equal(r1.nextClarifyRounds, 1)
  assert.match(r1.finalText, /超出预算/)
  history.push({ role: 'asker', content: '家长嫌太贵怎么办' }, { role: 'twin', content: r1.finalText })

  // Round 2: short non-question answer crossing scenario ("trial") with phone PII -> stays continuing, redacts phone, asks Round 2 based on answer
  const r2 = await agent.run({
    mode: 'ask', viewer, modelId: 'deepseek-flash',
    prompt: '还没试听过，电话13800138000',
    historyTurns: [...history],
    previousConditions: r1.nextConditions,
    previousClarifyRounds: r1.nextClarifyRounds,
    onTrace() {}, onDelta() {},
  })
  assert.equal(r2.answer.kind, 'needs_more_info')
  assert.equal(r2.nextClarifyRounds, 2)
  assert.match(r2.finalText, /还没试听过/)
  assert.equal(openPayloads.length, 2)
  assert.equal(openPayloads[1]?.round, 2)
  assert.equal(openPayloads[1]?.latestAnswer, '还没试听过,电话[手机号]')
  assert.doesNotMatch(JSON.stringify(openPayloads[1]), /13800138000/)
  assert.ok(Array.isArray(openPayloads[1]?.dialogue) && (openPayloads[1]?.dialogue as unknown[]).length === 2)
  history.push({ role: 'asker', content: '还没试听过，电话13800138000' }, { role: 'twin', content: r2.finalText })

  // Round 3: concrete follow-up -> open-clarification returns { ready: true } -> immediately produces grounded answer
  const r3 = await agent.run({
    mode: 'ask', viewer, modelId: 'deepseek-flash',
    prompt: '主要还是觉得贵怕白花钱',
    historyTurns: [...history],
    previousConditions: r2.nextConditions,
    previousClarifyRounds: r2.nextClarifyRounds,
    onTrace() {}, onDelta() {},
  })
  assert.equal(r3.answer.kind, 'answered')
  assert.equal(r3.nextClarifyRounds, 0)
  assert.equal(replyPayloads.length, 1)
  assert.match(r3.finalText, /试听课/)

  // Also test vague refund triggers Round 1 clarification on online LLM
  const refund1 = await agent.run({ mode: 'ask', viewer, modelId: 'deepseek-flash', prompt: '家长想退费怎么办', onTrace() {}, onDelta() {} })
  assert.equal(refund1.answer.kind, 'needs_more_info')
  assert.equal(refund1.answer.pendingLeaderConfirm, false)

  // Explicit direct prompts still bypass clarification immediately
  for (const directPrompt of ['这里有人觉得有点贵', '直接给话术，家长嫌太贵', '比如说家长嫌太贵']) {
    const direct = await agent.run({ mode: 'ask', viewer, modelId: 'deepseek-flash', prompt: directPrompt, onTrace() {}, onDelta() {} })
    assert.equal(direct.answer.kind, 'answered', `Expected direct answer for ${directPrompt}`)
  }
})
