import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type TextStreamParams } from '../src/agent/index.js'
import { createBrainBridge, type BrainQuery, type BrainRole } from '../src/brain-bridge/index.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'
import type { KnowledgePort } from '../src/knowledge-adapter/port.js'

const analogical: BrainQuery = {
  match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
  matched_cards: [{ id: 'LOCAL-1', card_type: 'judgment', title: '交接判断', statement: '先核对责任人和已有记录。',
    tags: { visibility: 'public' } }], guardrail_alerts: [], detected_risks: [], kb_citation_ids: ['unverified'],
  provisional_references: [],
}

function runtimeFor(result: BrainQuery, options: { loopback?: boolean; knowledge?: KnowledgePort;
  streamText?: (params: TextStreamParams) => Promise<string | null> } = {}) {
  const { loopback = false, streamText } = options
  const roles: BrainRole[] = []
  let modelCalls = 0
  let streamCalls = 0
  const bridge = createBrainBridge({ enabled: true })
  const agent = createAgentRuntime({ knowledge: options.knowledge
    ?? { ...createMockKnowledgePort(), async retrieve() { return { citations: [] } } },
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

test('contextless openings ask once without any retrieval, then a new concrete turn can use Brain', async () => {
  const queries: string[] = []
  const { agent, roles, calls, streamCalls } = runtimeFor(analogical, {
    loopback: true,
    knowledge: { ...createMockKnowledgePort(), async retrieve({ query }) {
      queries.push(query)
      return { citations: [] }
    } },
  })
  const prior = { scenario: 'refund', pendingQuestion: '这笔退款能退多少？' }
  for (const prompt of ['我有问题', '能帮我看看吗？', '换个问题，我想问一下。', '你好，我有个问题！', '在吗？我有个问题']) {
    const got = await agent.run({ ...request, prompt,
      ...(prompt.startsWith('换个') ? { previousConditions: prior, previousClarifyRounds: 4 } : {}) })
    assert.equal(got.answer.kind, 'needs_more_info')
    assert.match(got.finalText, /^你想问的是什么事[？?]$/)
    assert.deepEqual(got.answer.citations, [])
    assert.deepEqual(got.answer.steps, [])
    assert.equal(got.answer.clarifications, undefined)
    assert.deepEqual(got.nextConditions, {})
    assert.equal(got.nextClarifyRounds, 0)
  }
  assert.deepEqual(queries, [])
  assert.deepEqual(roles, [])
  assert.equal(calls(), 0)
  assert.equal(streamCalls(), 0)

  const opening = await agent.run({ ...request, prompt: '帮我看看' })
  const unfamiliar = '客户临时变更验收口径'
  await agent.run({ ...request, prompt: unfamiliar, previousConditions: opening.nextConditions })
  await agent.run({ ...request, prompt: '帮我看看，' + handover, previousConditions: opening.nextConditions })
  assert.deepEqual(queries, [unfamiliar, '帮我看看，' + handover])
})

test('vector-only precedent falls back to sanitized actions but never outranks an applicable mother card', async () => {
  const example = { ...analogical.matched_cards[0]!, id: 'CASE-ANALOGY', card_type: 'case_summary',
    match_score: { hop: 0, cosine: 0.58, literal: 0, archetype: 0, semantic: 3.32, total: 3.32 },
    steps: ['先到星河校区核实责任分工。', '2026 年 8 月 3 日 18:20 前反馈，原案补偿 300 元和两节课。'] }
  const irrelevantMother = { ...analogical.matched_cards[0]!, match_score: {
    hop: 1, cosine: .2, literal: 0, archetype: 0, semantic: 0, total: 0,
  } }
  const got = await runtimeFor({ ...analogical, matched_cards: [example, irrelevantMother] })
    .agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'medium')
  assert.equal(got.answer.pendingLeaderConfirm, false)
  assert.match(got.finalText, /对应校区核实责任分工/)
  assert.doesNotMatch(got.finalText, /星河校区|2026|18:20|300 元|两节课/)
  const mother = await runtimeFor({ ...analogical, matched_cards: [example, ...analogical.matched_cards] })
    .agent.run({ ...request, prompt: handover })
  assert.match(mother.finalText, /已有记录/)
  assert.doesNotMatch(mother.finalText, /责任分工/)
  const guarded = await runtimeFor({ ...analogical, matched_cards: [example], detected_risks: ['money'] })
    .agent.run({ ...request, prompt: handover })
  assert.equal(guarded.answer.confidence, 'low')
  assert.equal(guarded.answer.pendingLeaderConfirm, true)
  assert.doesNotMatch(guarded.finalText, /责任分工|300 元/)
})

test('analogy only cites the precedent actually used; a historical preview cannot authorize stale guidance', async () => {
  const current = { citationId: 'current', title: '当前原案', kind: 'case', visibility: 'public', snippet: '原案 30 元' } as const
  const historical = { ...current, citationId: 'historical', title: '旧案仍可预览' }
  const indirect = { ...current, citationId: 'indirect', title: '图邻居' }
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } },
    async preview() { return { status: 'ok', detail: { ...historical, content: historical.snippet } } },
    async resolveForAnswer(_viewer, id) { return id === 'current' ? current : id === 'indirect' ? indirect : null },
  }
  const flags = { hop: 0, cosine: .62, literal: 0, archetype: 0, semantic: 4.44, total: 4.44 }
  const staleMother = { ...analogical.matched_cards[0]!, statement: '过时雪豹流程', kb_citation_ids: ['historical'] }
  const caseCard = { ...staleMother, id: 'CASE-NEW', card_type: 'case_summary', statement: '先核实来源表。',
    kb_citation_ids: ['current'], match_score: flags }
  const got = await runtimeFor({ ...analogical, matched_cards: [staleMother, caseCard],
    kb_citation_ids: ['current', 'historical', 'indirect'] }, { knowledge }).agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'medium')
  assert.match(got.finalText, /来源表/)
  assert.doesNotMatch(got.finalText, /雪豹/)
  assert.deepEqual(got.answer.citations.map(c => c.citationId), ['current'])
  assert.equal(got.answer.citations[0]?.snippet, undefined)
})

test('a synthesized mother stays usable across campuses but only cites valid sources', async () => {
  const current = { citationId: 'wuhan', title: '武汉原案', kind: 'case', visibility: 'public' } as const
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [], missingConditions: ['campus'],
      evidence: { case: { status: 'missing_conditions', missingConditions: ['campus'] } } } },
    async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_viewer, id, _conditions, mode) {
      return id === 'wuhan' && (mode === 'analogy' || mode === 'support') ? current : null
    },
  }
  const mother = { ...analogical.matched_cards[0]!, id: 'SELF-ARCH-04', statement: '先核实工作交接的待办清单。',
    kb_citation_ids: ['wuhan', 'withdrawn-xuhui'] }
  const result = { ...analogical, matched_cards: [mother] }
  const got = await runtimeFor(result, { knowledge }).agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'medium')
  assert.equal(got.nextClarifyRounds, 0)
  assert.deepEqual(got.answer.citations.map(c => c.citationId), ['wuhan'])
  const withdrawn = await runtimeFor(result, { knowledge: { ...knowledge, async resolveForAnswer() { return null } } })
    .agent.run({ ...request, prompt: handover })
  assert.equal(withdrawn.answer.confidence, 'low')
  assert.doesNotMatch(withdrawn.finalText, /待办清单/)
})

test('risk follows the selected usable card and catches fallback after stale-mother rejection', async () => {
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } },
    async resolveForAnswer() { return null },
  }
  const mother = { ...analogical.matched_cards[0]!, id: 'SELF-ARCH-02', kb_citation_ids: ['withdrawn'] }
  const risky = { ...analogical.matched_cards[0]!, id: 'RULE-5', card_type: 'policy_rule',
    tags: { visibility: 'public' as const, risks: ['money' as const] },
    match_score: { hop: 0, cosine: .588, literal: 0, archetype: 0, semantic: 3.544, total: 3.544 },
    statement: '向对方返还 300 元。' }
  const result: BrainQuery = { ...analogical, query_risks: [], matched_cards: [mother, risky], detected_risks: ['money'] }
  const fallback = await runtimeFor(result, { knowledge }).agent.run({ ...request, prompt: handover })
  assert.equal(fallback.answer.confidence, 'low')
  assert.equal(fallback.answer.pendingLeaderConfirm, true)
  assert.deepEqual(fallback.answer.riskFlags, ['money'])
  assert.doesNotMatch(fallback.finalText, /300 元/)
  const active = { ...result, matched_cards: [{ ...mother, kb_citation_ids: [] }, risky] }
  const normal = await runtimeFor(active, { knowledge }).agent.run({ ...request, prompt: handover })
  assert.equal(normal.answer.confidence, 'medium')
  assert.deepEqual(normal.answer.riskFlags, [])
  const explicit = await runtimeFor(active, { knowledge }).agent.run({ ...request, prompt: '交接时可以答应对方退费吗？' })
  assert.equal(explicit.answer.confidence, 'low')
  assert.equal(explicit.answer.pendingLeaderConfirm, true)
})

test('an applicable mother wins over a scoped case, while a usable scoped case remains eligible', async () => {
  const current = { citationId: 'wuhan', title: '原案', kind: 'case', visibility: 'public' } as const
  const knowledge: KnowledgePort = {
    async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } },
    async resolveForAnswer(_viewer, id, _conditions, use) { return use === 'analogy' ? current : null },
  }
  const mother = { ...analogical.matched_cards[0]!, id: 'SELF-ARCH-02', kb_citation_ids: [] }
  const caseCard = { ...mother, id: 'CASE-11', card_type: 'case_summary', case_context_conditions: ['campus'],
    kb_citation_ids: ['wuhan'], statement: '先核对历史资料和接手人。',
    conditions: { campus: ['武汉校区'] }, decisive_conditions: ['campus'] }
  const got = await runtimeFor({ ...analogical, matched_cards: [mother, caseCard] }, { knowledge })
    .agent.run({ ...request, prompt: handover })
  assert.equal(got.answer.confidence, 'medium')
  assert.match(got.finalText, /已有记录/)
})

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
