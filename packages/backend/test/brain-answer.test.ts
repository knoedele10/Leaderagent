import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type TextStreamParams } from '../src/agent/index.js'
import { createBrainBridge, type BrainQuery, type BrainRole } from '../src/brain-bridge/index.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'

const analogical: BrainQuery = {
  match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
  matched_cards: [{ id: 'LOCAL-1', card_type: 'judgment', title: '交接判断', statement: '先核对责任人和已有记录。',
    tags: { visibility: 'public' } }], guardrail_alerts: [], detected_risks: [], kb_citation_ids: ['unverified'],
  provisional_references: [],
}

function runtimeFor(result: BrainQuery, options: { loopback?: boolean;
  streamText?: (params: TextStreamParams) => Promise<string | null> } = {}) {
  const { loopback = false, streamText } = options
  const roles: BrainRole[] = []
  let modelCalls = 0
  let streamCalls = 0
  const bridge = createBrainBridge({ enabled: true })
  const agent = createAgentRuntime({ knowledge: { ...createMockKnowledgePort(), async retrieve() { return { citations: [] } } },
    brain: { ...bridge, async query({ viewerRole }) { roles.push(viewerRole); return { ok: true, value: result } },
      async artifacts(role) { roles.push(role); return { ok: true, value: { version: 'v',
        prompt: role === 'employee' ? 'STYLE-0001: 短句先说结论' : '领导私密示例', skills: ['交接 Skill SOP'] } } } },
    gateway: { isRemoteConfigured: () => true, canUseLocalModel: () => loopback,
      getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
      async completeJson<T>() { modelCalls++; return { order: [0] } as T },
      async streamText(params) { streamCalls++; return streamText ? streamText(params) : null } },
  })
  return { agent, roles, calls: () => modelCalls, streamCalls: () => streamCalls }
}

const request = { mode: 'ask', viewer: { userId: 'u', role: 'admin' },
  prompt: '升班换新班主任，家长抱怨两边重复问同一个问题怎么办？', onTrace() {}, onDelta() {} } as const

test('ordinary analogy uses confirmed judgment without invented citations or cloud calls', async () => {
  const { agent, roles, calls } = runtimeFor(analogical)
  const got = await agent.run(request)
  assert.equal(got.answer.confidence, 'medium')
  assert.match(got.finalText, /责任人/)
  assert.equal(got.answer.pendingLeaderConfirm, false)
  assert.deepEqual(got.answer.citations, [])
  assert.deepEqual(roles, ['employee'])
  assert.equal(calls(), 0)
})

const handover = '新同事刚转岗接手，两边重复核对同一份资料怎么办？'

test('workplace analogies need no family keyword and preserve structural numbers', async () => {
  const result = { ...analogical, matched_cards: [{ ...analogical.matched_cards[0]!,
    statement: 'Step 1 按 3 步结构核对 4 要素，不套用 24 小时、两节课或第 12 条。' }] }
  const got = await runtimeFor(result).agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'medium')
  assert.equal(got.nextClarifyRounds, 0)
  assert.match(got.finalText, /Step 1 按 3 步结构核对 4 要素/)
  assert.doesNotMatch(got.finalText, /24 小时|两节课|第 12 条/)
  for (const prompt of ['公司正式制度里，转岗交接核对资料的规定是什么？', '家长咨询报销标准是什么？']) {
    const official = await runtimeFor(result).agent.run({ ...request, prompt })
    assert.equal(official.answer.confidence, 'low')
    assert.doesNotMatch(official.finalText, /3 步结构/)
    assert.match(official.finalText, /书面依据|制度原文/)
  }
})

test('high risk is guarded before any model call, and decisive conditions cap clarification', async () => {
  const risky = runtimeFor({ ...analogical, detected_risks: ['money'] }, { loopback: true })
  const result = await risky.agent.run(request)
  assert.equal(result.answer.confidence, 'low')
  assert.equal(result.answer.pendingLeaderConfirm, true)
  assert.match(result.finalText, /不要代为承诺/)
  assert.equal(risky.calls(), 0)
  assert.equal(risky.streamCalls(), 0)
  const scoped = runtimeFor({ ...analogical, missing_conditions: ['format'] })
  const round = await scoped.agent.run({ ...request, previousClarifyRounds: 4 })
  assert.equal(round.nextClarifyRounds, 5)
  const capped = await scoped.agent.run({ ...request, previousClarifyRounds: 5 })
  assert.equal(capped.nextClarifyRounds, 0)
  assert.equal(capped.answer.pendingLeaderConfirm, true)
})

test('a public provisional reference is low confidence, non-citeable and stays out of guarded questions', async () => {
  const result: BrainQuery = { ...analogical, match_mode: 'none', matched_cards: [],
    provisional_references: [
      { card_id: 'new', statement: '交接先核对来源表和接手人。', confidence: 'low', citeable: false, visibility: 'public' },
      { card_id: 'private', statement: '不公开的雪豹指令。', confidence: 'low', citeable: false, visibility: 'private' },
    ] }
  const { agent, calls, streamCalls } = runtimeFor(result, { loopback: true })
  const got = await agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'low')
  assert.equal(got.nextClarifyRounds, 0)
  assert.match(got.finalText, /待确认[\s\S]*来源表/)
  assert.doesNotMatch(got.finalText, /雪豹/)
  assert.deepEqual(got.answer.citations, [])
  assert.equal(calls(), 0)
  assert.equal(streamCalls(), 0)
  for (const prompt of ['交接制度规定是什么？', '交接时可以先给客户承诺报销费用吗？']) {
    const restricted = await agent.run({ ...request, prompt })
    assert.doesNotMatch(restricted.finalText, /来源表/)
  }
  const blocked = await runtimeFor({ ...result, guardrail_alerts: [{ edge_type: 'CONFLICTS', source: 'a', target: 'b' }] })
    .agent.run({ ...request, prompt: handover })
  assert.doesNotMatch(blocked.finalText, /来源表/)
})

test('missing campus reuses contextual quick options even if a provisional reference exists', async () => {
  const got = await runtimeFor({ ...analogical, missing_conditions: ['campus'], provisional_references: [
    { card_id: 'p', statement: '用过渡口径。', confidence: 'low', citeable: false, visibility: 'public' },
  ] }).agent.run({ ...request, prompt: '线下试听改期怎么处理？' })
  assert.equal(got.nextClarifyRounds, 1)
  assert.deepEqual(got.answer.clarifications?.map(c => c.id), ['clarify-campus-xuhui', 'clarify-campus-other'])
  assert.doesNotMatch(got.finalText, /过渡口径/)
})

test('low-risk analogy streams with public style and Skill without replacing the grounded answer', async () => {
  const deltas: string[] = []
  const seen: TextStreamParams[] = []
  const { agent } = runtimeFor(analogical, { loopback: true, async streamText(params) {
    seen.push(params)
    await params.onDelta('你先确认接手人。')
    assert.ok(deltas.length, 'sends a complete safe sentence before the model finishes')
    await params.onDelta('再一起看已有记录。')
    return '你先确认接手人。再一起看已有记录。'
  } })
  const got = await agent.run({ ...request, viewer: { userId: 'u', role: 'leader' }, prompt: handover,
    onDelta(chunk) { deltas.push(chunk) } })
  assert.equal(seen.length, 1)
  assert.match(seen[0]!.systemPrompt + seen[0]!.userPrompt, /STYLE-0001[\s\S]*交接 Skill SOP/)
  assert.doesNotMatch(seen[0]!.systemPrompt + seen[0]!.userPrompt, /领导私密示例/)
  assert.equal(got.finalText, '你先确认接手人。再一起看已有记录。')
  assert.equal(deltas.join(''), got.finalText)
  assert.match(got.answer.steps.join(''), /责任人/)
})

test('streaming with unsupported amount split across chunks falls back without emitting it', async () => {
  const deltas: string[] = []
  const { agent } = runtimeFor(analogical, { loopback: true, async streamText(params) {
    await params.onDelta('先确认接手人。可以承诺报销 50')
    await params.onDelta('0 元。')
    return '先确认接手人。可以承诺报销 500 元。'
  } })
  const got = await agent.run({ ...request, prompt: handover, onDelta(chunk) { deltas.push(chunk) } })
  assert.equal(deltas.join(''), got.finalText)
  assert.match(got.finalText, /^先确认接手人。/)
  assert.match(got.finalText, /核对责任人/)
  assert.doesNotMatch(got.finalText, /500 元|承诺报销/)
})
