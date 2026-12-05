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

test('Legacy open clarification sends only the redacted current question, never evidence or carried-over context', async () => {
  const earlierQuestion = '家长对收费标准有疑问'
  const prompt = '这里有家长说价格问题，联系方式13800138000，怎么办？'
  const refinement = {
    followUp: '家长是在问收费标准，还是想了解费用包含哪些服务？',
    clarifications: [
      { label: '说明收费项目', fill: '家长提到的收费项目是：' },
      { label: '了解收费标准', fill: '我想了解课程的收费标准。' },
    ],
  }
  for (const local of [false, true]) {
    const calls: Array<{ userPrompt: string; route: string; localOnly?: boolean }> = []
    const agent = createAgentRuntime({
      gateway: { ...baseGateway, isRemoteConfigured: () => true, canUseLocalModel: () => local,
        async completeJson<T>(params) {
          calls.push({ route: 'local', userPrompt: params.userPrompt, localOnly: params.localOnly })
          return refinement as T
        },
        async completeCloudText(params) {
          calls.push({ route: 'cloud', userPrompt: params.userPrompt })
          return JSON.stringify(refinement)
        },
        async streamText() { assert.fail('clarification must not stream through a model') } },
      knowledge: {
        async retrieve({ query, conditions }) {
          assert.ok(query.includes(earlierQuestion))
          assert.equal(conditions?.courseType, 'history-course-fixture')
          return {
            citations: [{ citationId: 'p', title: '公开收费制度', snippet: '公开依据校验词。', kind: 'policy', visibility: 'public' }],
            leaderTrace: { privateItems: [{ citationId: 'p2', title: '私密校验词', kind: 'judgment', visibility: 'private' }], blockedItems: [] },
          }
        },
        async preview() { return { status: 'not_found' } },
      },
    })
    const result = await agent.run({ mode: 'ask', viewer, prompt, onTrace, onDelta,
      previousConditions: { activeQuestion: earlierQuestion, pendingQuestion: earlierQuestion, format: 'offline', courseType: 'history-course-fixture' },
      historyTurns: [{ role: 'asker', content: earlierQuestion }, { role: 'twin', content: 'history-fixture' }],
    })
    assert.equal(result.answer.kind, 'needs_more_info')
    assert.equal(result.finalText, refinement.followUp)
    assert.deepEqual(result.answer.citations, [])
    assert.equal(result.answer.leaderTrace?.privateItems[0]?.title, '私密校验词')
    assert.deepEqual(calls.map(({ userPrompt, ...call }) => ({ ...call, data: JSON.parse(userPrompt) })), [{
      route: local ? 'local' : 'cloud', ...(local ? { localOnly: undefined } : {}),
      data: { question: '这里有家长说价格问题,联系方式[手机号],怎么办?' },
    }])
  }
})
