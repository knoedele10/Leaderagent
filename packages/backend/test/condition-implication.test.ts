import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KnowledgeDecisionTrace } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from '../src/agent/index.js'
import { cardApplies } from '../src/agent/brain-candidates.js'
import { conditionImplied, dropImpliedConditions } from '../src/agent/condition-implication.js'
import type { BrainCard, BrainQuery } from '../src/brain-bridge/index.js'

const viewer = { userId: 'fixture', role: 'employee' } as const
const noModel: ModelGateway = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
  async completeJson() { assert.fail('no model call expected') }, async streamText() { assert.fail('no stream expected') },
}
const emptyBrain: BrainQuery = { match_mode: 'none', recommended_confidence: 'low', matched_cards: [],
  matched_skills: [], private_cards: [], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [],
}

test('remote-led delivery is online, hybrid 线上面授 included; a paired choice stays open', () => {
  assert.equal(analyzeTurn({ prompt: '线上面授直播试听怎么预约？' }).conditions.format, 'online')
  assert.equal(analyzeTurn({ prompt: '网课和直播课怎么安排？' }).conditions.format, 'online')
  assert.equal(analyzeTurn({ prompt: '线下到店面授怎么约？' }).conditions.format, 'offline')
  assert.equal(analyzeTurn({ prompt: '线上还是线下？' }).conditions.format, undefined)
})

test('campus is implied away only for an online delivery the evidence does not scope to a campus', () => {
  const framework = { conditions: {}, decisive_conditions: ['campus', 'format'] }
  assert.equal(conditionImplied('campus', { format: 'online' }, [framework]), true)
  assert.equal(conditionImplied('campus', {}, [framework]), false)
  assert.equal(conditionImplied('format', { format: 'online' }, [framework]), false)
  const scoped = { conditions: { format: 'online', campus: ['上海徐汇校区'] }, decisive_conditions: ['campus'] }
  assert.equal(conditionImplied('campus', { format: 'online' }, [scoped]), false)
  assert.deepEqual(dropImpliedConditions(['campus', 'format', 'campus'], { format: 'online' }, [framework]), ['format'])

  const campusDecisive: BrainCard = { id: 'FW-ONLINE', card_type: 'framework', title: '线上试听核对',
    statement: '先核对交付方式。', conditions: {}, decisive_conditions: ['campus', 'format'], tags: { visibility: 'public' } }
  assert.equal(cardApplies(campusDecisive, { format: 'online' }), true)
  assert.equal(cardApplies(campusDecisive, {}), false)
  const campusBound = { ...campusDecisive, conditions: { format: 'online', campus: ['上海徐汇校区'] } }
  assert.equal(cardApplies(campusBound, { format: 'online' }), false)
  assert.equal(cardApplies(campusBound, { format: 'online', campus: '上海徐汇校区' }), true)
})

test('an online question keeps campus out of the clarification gate end to end', async () => {
  const traces: KnowledgeDecisionTrace[] = []
  const agent = createAgentRuntime({ gateway: noModel, knowledge: {
    async retrieve() { return { citations: [], missingConditions: ['campus'] } }, async preview() { return { status: 'not_found' } },
  }, brain: { ...createBrainBridgeStub(), async query() { return { ok: true, value: emptyBrain } } } })
  const run = (prompt: string) => agent.run({ mode: 'ask', viewer, prompt, onDelta() {},
    onTrace(phase, trace) { if (phase === 'gating' && trace) traces.push(trace) } })
  const online = await run('线上直播试听怎么预约？')
  assert.deepEqual(traces.at(-1)?.missingConditions, [])
  assert.ok(!online.answer.followUp?.includes('校区'), online.answer.followUp)
  const control = await run('试听怎么预约？')
  assert.deepEqual(traces.at(-1)?.missingConditions, [])
  assert.ok(!control.answer.followUp?.includes('校区'), control.answer.followUp)
})

function createBrainBridgeStub() {
  return { enabled: true, async artifacts() { return { ok: true as const, value: { version: 'fixture', prompt: '', skills: [] } } } }
}
