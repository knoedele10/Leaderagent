import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgentRuntime, type AgentRunResult, type ModelGateway } from '../src/agent/index.js'
import { createBrainBridge, type BrainQuery } from '../src/brain-bridge/index.js'

const baseGateway: ModelGateway = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: 'local-leader-twin' }),
  async completeJson() { return null }, async streamText() { return null },
}
const viewer = { userId: 'u', role: 'leader' } as const
const onTrace = () => {}, onDelta = () => {}

test('Brain switches the active task before it combines a follow-up with stored context', async () => {
  const queries: string[] = []
  const known: BrainQuery = { match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
    matched_cards: [{ id: 'LOCAL-1', card_type: 'judgment', title: '交接判断', statement: '先核对责任人和已有记录。',
      tags: { visibility: 'public' } }], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [],
  }
  const agent = createAgentRuntime({ gateway: baseGateway,
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
    brain: { ...createBrainBridge({ enabled: true }), async query({ query }) { queries.push(query); return { ok: true, value: known } } },
  })
  const ask = (prompt: string, prev?: AgentRunResult) => agent.run({ mode: 'ask', viewer, prompt, onTrace, onDelta,
    previousConditions: prev?.nextConditions, previousClarifyRounds: prev?.nextClarifyRounds })
  const refund = await ask('这笔退款能退多少？')
  const handover = await ask('转岗交接时怎样减少信息重复？', refund)
  assert.equal(handover.nextConditions.activeQuestion, '转岗交接时怎样减少信息重复？')
  const followup = await ask('那如果原负责人不在呢？', handover)
  assert.match(queries[2]!, /转岗交接/)
  assert.doesNotMatch(queries[2]!, /退款/)
  assert.equal(followup.answer.riskFlags.includes('money'), false)

  const vague = await ask('家长不满意怎么办')
  assert.equal(vague.answer.kind, 'needs_more_info')
  const beforeAside = queries.length
  const aside = await ask('你好，请问我有个问题', vague)
  assert.deepEqual(aside.nextConditions, vague.nextConditions)
  assert.equal(aside.nextClarifyRounds, vague.nextClarifyRounds)
  assert.match(aside.finalText, /接着补充/)
  const hello = await ask('早上好~ 👋', aside)
  assert.equal(hello.answer.kind, 'conversation')
  assert.equal(queries.length, beforeAside)
})

test('legacy calls include leader-only hints only on the local model path', async () => {
  for (const local of [false, true]) {
    const agent = createAgentRuntime({
      gateway: { ...baseGateway, isRemoteConfigured: () => true, canUseLocalModel: () => local,
        async completeJson(params) {
          assert.equal(params.userPrompt.includes('私密校验词'), local)
          assert.equal(Boolean(params.localOnly), local)
          return null
        } },
      knowledge: { async retrieve() { return { citations: [{ citationId: 'p', title: '公开流程', kind: 'policy', visibility: 'public' }],
        leaderTrace: { privateItems: [{ citationId: 'p2', title: '私密校验词', kind: 'judgment', visibility: 'private' }], blockedItems: [] },
      } }, async preview() { return { status: 'not_found' } } },
    })
    await agent.run({ mode: 'ask', viewer, prompt: '转岗交接的制度是什么？', onTrace, onDelta })
  }
})
