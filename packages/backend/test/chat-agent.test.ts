import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelCatalogResponse, TracePhase } from '@leader/shared'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from '../src/agent/index.js'
import { MAX_CLARIFY_ROUNDS } from '../src/agent/ask-pipeline.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'

function createFakeLocalGateway(): ModelGateway {
  return {
    isRemoteConfigured: () => false,
    getCatalog: (): ModelCatalogResponse => ({
      models: [{ id: 'local-leader-twin', label: '内置规则分身引擎（免密钥联调）', supportsImage: false }],
      defaultModelId: 'local-leader-twin',
    }),
    completeJson: async () => null,
    streamText: async () => null,
  }
}

test('ChatAgent T07: missing campus/format triggers clarifications up to 5 rounds and merges conditions across turns', async () => {
  assert.equal(MAX_CLARIFY_ROUNDS, 5)
  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: createFakeLocalGateway(),
  })

  // Turn 1: brief vague objection enters clarification loop up to 5 rounds
  const traces1: TracePhase[] = []
  const chunks1: string[] = []
  const turn1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '这件事有点难办',
    previousConditions: {},
    previousClarifyRounds: 0,
    onTrace: (phase) => {
      traces1.push(phase)
    },
    onDelta: (chunk) => {
      chunks1.push(chunk)
    },
  })

  assert.deepEqual(traces1, ['understanding', 'retrieving', 'gating', 'composing'])
  assert.ok(chunks1.join('').length > 0)
  assert.equal(turn1.nextClarifyRounds, 1)
  assert.ok((turn1.answer.clarifications?.length ?? 0) >= 2)
  assert.equal(turn1.answer.confidence, 'low')
  assert.equal(turn1.answer.kind, 'needs_more_info')
  assert.deepEqual(turn1.answer.citations, [])

  // Rounds 3 & 5 (previousClarifyRounds = 2 / 4) still continue clarifying before hitting the 5-round limit
  const turnRound3 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '还是有点难办',
    previousConditions: turn1.nextConditions,
    previousClarifyRounds: 2,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(turnRound3.nextClarifyRounds, 3)
  assert.ok((turnRound3.answer.clarifications?.length ?? 0) >= 2)

  const turnRound5 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '这件事真难办',
    previousConditions: turnRound3.nextConditions,
    previousClarifyRounds: 4,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(turnRound5.nextClarifyRounds, 5)
  assert.ok((turnRound5.answer.clarifications?.length ?? 0) >= 2)

  // Turn 2: supplements campus/format -> merges condition and gives specific rule without more clarifications
  const turn2 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '上海徐汇校区线下试听改期需要提前多久？',
    previousConditions: turn1.nextConditions,
    previousClarifyRounds: turn1.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })

  assert.equal(turn2.nextConditions.campus, '上海徐汇校区')
  assert.equal(turn2.nextConditions.format, 'offline')
  assert.equal(turn2.answer.clarifications, undefined)
  assert.ok(turn2.answer.citations.some((c) => c.citationId === 'mock-policy-trial-sh-offline'))
  assert.equal(turn2.answer.confidence, 'high')

  // Hard cap: when already clarified 5 rounds without clarity, stop asking clarifications
  const turnCapped = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '还是有点难办',
    previousConditions: {},
    previousClarifyRounds: 5,
    onTrace: () => {},
    onDelta: () => {},
  })

  assert.equal(turnCapped.nextClarifyRounds, 0)
  assert.equal(turnCapped.answer.clarifications, undefined)
  assert.equal(turnCapped.answer.confidence, 'low')
  assert.equal(turnCapped.answer.pendingLeaderConfirm, true)
})

test('ChatAgent T08/T10: realtime slot & payment screenshot queries bypass policy fabrication and stay low confidence', async () => {
  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: createFakeLocalGateway(),
  })

  const slotResult = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '这周六徐汇线下试听还能约几个名额？',
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(slotResult.answer.confidence, 'low')
  assert.equal(slotResult.answer.citations.length, 0)
  assert.match(slotResult.answer.conclusion, /排课系统|实时/)

  const paymentResult = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '家长刚发来微信付款截图，帮我确认下这单有没有报名成功？',
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(paymentResult.answer.confidence, 'low')
  assert.ok(paymentResult.answer.riskFlags.includes('money'))
  assert.equal(paymentResult.answer.pendingLeaderConfirm, true)
  assert.equal(paymentResult.answer.citations.length, 0)
  assert.match(paymentResult.answer.conclusion, /收银|订单|流水|系统/)
})

test('ChatAgent enters clarification loop on vague or low-confidence out-of-KB questions and fuses next-turn answer', async () => {
  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: createFakeLocalGateway(),
  })

  // 1. Vague complaint enters clarification Round 1
  const r1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '家长那边很不满意，我现在怎么回？',
    previousConditions: {},
    previousClarifyRounds: 0,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(r1.answer.confidence, 'low')
  assert.equal(r1.nextClarifyRounds, 1)
  assert.ok((r1.answer.clarifications?.length ?? 0) >= 2)
  assert.ok(r1.answer.followUp)
  assert.equal(r1.nextConditions.pendingQuestion, '家长那边很不满意，我现在怎么回？')

  // 2. Selecting clarification option fuses context and resolves with concrete case reply
  const r2 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '家长是因为试听课预约的两阶段审核和排课等待嫌慢',
    previousConditions: r1.nextConditions,
    previousClarifyRounds: r1.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(r2.nextClarifyRounds, 0)
  assert.equal(r2.nextConditions.pendingQuestion, undefined)
  assert.equal(r2.answer.clarifications, undefined)
  assert.ok(r2.answer.citations.some((c) => c.citationId === 'mock-case-parent-reply'))

  // 3. Multi-round (>2) progressive clarification preserves intermediate turns until concrete condition lands
  const m1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '这里有点难办',
    previousConditions: {},
    previousClarifyRounds: 0,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m1.nextClarifyRounds, 1)
  assert.ok((m1.answer.clarifications?.length ?? 0) >= 2)

  const m2 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '不知道归谁管',
    previousConditions: m1.nextConditions,
    previousClarifyRounds: m1.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m2.nextClarifyRounds, 2)
  assert.match(m2.nextConditions.pendingQuestion ?? '', /有点难办/)
  assert.match(m2.nextConditions.pendingQuestion ?? '', /归谁管/)

  const m3 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '在上海徐汇校区',
    previousConditions: m2.nextConditions,
    previousClarifyRounds: m2.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m3.nextClarifyRounds, 3)
  assert.equal(m3.nextConditions.campus, '上海徐汇校区')
  assert.ok((m3.answer.clarifications?.length ?? 0) >= 2)

  const m4 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '到店线下试听怎么改期？',
    previousConditions: m3.nextConditions,
    previousClarifyRounds: m3.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m4.nextClarifyRounds, 0)
  assert.equal(m4.nextConditions.pendingQuestion, undefined)
  assert.equal(m4.nextConditions.format, 'offline')
  assert.equal(m4.answer.clarifications, undefined)
  assert.ok(m4.answer.citations.some((c) => c.citationId === 'mock-policy-trial-sh-offline'))
  assert.equal(m4.answer.confidence, 'high')

  // 4. Vague out-of-KB prompt returns empty citations and enters clarification up to 5 rounds
  const out1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '集训有点难办',
    previousConditions: {},
    previousClarifyRounds: 0,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(out1.answer.confidence, 'low')
  assert.equal(out1.answer.citations.length, 0)
  assert.ok((out1.answer.clarifications?.length ?? 0) >= 2)
  assert.equal(out1.nextClarifyRounds, 1)

  const outCapped = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '就是普通班型也想按天折算',
    previousConditions: out1.nextConditions,
    previousClarifyRounds: 5,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(outCapped.nextClarifyRounds, 0)
  assert.equal(outCapped.answer.clarifications, undefined)
  assert.equal(outCapped.answer.confidence, 'low')
  assert.equal(outCapped.answer.pendingLeaderConfirm, true)
})

test('ChatAgent routes explicit local-leader-twin to built-in clarification even when Ollama is available', async () => {
  const calls: Array<{ method: string; modelId?: string }> = []
  const agent = createAgentRuntime({
    knowledge: {
      retrieve: async () => ({ citations: [] }),
      preview: async () => ({ status: 'not_found' }),
    },
    gateway: {
      ...createFakeLocalGateway(),
      isRemoteConfigured: () => true,
      canUseLocalModel: () => true,
      completeJson: async ({ modelId }) => { calls.push({ method: 'completeJson', modelId }); return null },
      completeCloudText: async () => { calls.push({ method: 'completeCloudText' }); return null },
      streamText: async ({ modelId }) => { calls.push({ method: 'streamText', modelId }); return null },
    },
  })
  const ask = (modelId: string) => agent.run({
    mode: 'ask',
    viewer: { userId: 'u1', role: 'employee' },
    prompt: '这里有家长说价格问题',
    modelId,
    onTrace: () => {},
    onDelta: () => {},
  })

  // The same open question is eligible for Ollama unless the fallback is explicitly selected.
  await ask('qwen3:4b')
  assert.deepEqual(calls.splice(0), [{ method: 'completeJson', modelId: 'qwen3:4b' }])
  const fallback = await ask(LOCAL_FALLBACK_MODEL_ID)
  assert.deepEqual(calls, [])
  assert.equal(fallback.answer.kind, 'needs_more_info')
  assert.ok(fallback.answer.clarifications?.length)
})
