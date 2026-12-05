import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { buildContextualClarifications } from '../src/agent/ask-clarify.js'
import { analogicalActions, rankCaseDraft } from '../src/agent/brain-candidates.js'
import { acceptSynthesizedCase } from '../src/agent/case-synthesis.js'
import { createAgentRuntime, type ModelGateway } from '../src/agent/index.js'
import { createBrainBridge, type BrainCard } from '../src/brain-bridge/index.js'
import type { KnowledgePort } from '../src/knowledge-adapter/port.js'

const gateway: ModelGateway = { isRemoteConfigured: () => false, getCatalog: () => ({ models: [], defaultModelId: '' }),
  async completeJson() { return null }, async streamText() { return null } }
const run = { mode: 'ask', viewer: { userId: 'fixture', role: 'employee' }, onTrace() {}, onDelta() {} } as const

test('greetings and confusion do not retrieve, and only substantive pending tasks survive', async () => {
  const knowledge: KnowledgePort = { async retrieve() { assert.fail('no retrieval for a contextless turn') },
    async preview() { assert.fail('no citation preview') } }
  const agent = createAgentRuntime({ gateway, knowledge })
  for (const prompt of ['hi', 'Hello!', 'THANK YOU!', 'ok']) {
    const response = await agent.run({ ...run, prompt })
    assert.notEqual(response.answer.kind, 'needs_more_info')
    assert.deepEqual(response.nextConditions, {})
  }
  const stale = await agent.run({ ...run, prompt: '我有问题', previousConditions: { pendingQuestion: 'hi' } })
  assert.equal(stale.finalText, '你想问的是什么事？')
  assert.deepEqual(stale.nextConditions, {})
  const pending = { scenario: 'refund', pendingQuestion: '这笔退款需要交什么材料？' }
  const confusion = await agent.run({ ...run, prompt: '什莫意思', previousConditions: pending, previousClarifyRounds: 2 })
  assert.equal(confusion.answer.clarifications, undefined)
  assert.doesNotMatch(confusion.finalText, /上海徐汇|线上|线下/)
  assert.deepEqual(confusion.nextConditions, pending)
  assert.equal(confusion.nextClarifyRounds, 2)
})

test('transcript citation fallback never pastes raw chat, even when no Brain card was scored', async () => {
  const prompt = '怎么跟家长沟通预约时间？'
  const citation: CitationItem = { kind: 'case', visibility: 'public', citationId: 'case-local-fallback', title: '沟通案例',
    snippet: ['老师:你好，你已添加了，以上是打招呼的消息。', '家长:今天先不用联系我。',
      '老师:对了，先核对预约时间，再跟家长确认方便联系的时段呀。', '老师:您是来咨询还是想预约呀？'].join('\n') }
  const knowledge: KnowledgePort = { async retrieve() { return { citations: [citation] } },
    async preview() { return { status: 'ok', detail: { ...citation, content: citation.snippet! } } } }
  for (const useBrain of [false, true]) {
    const brain = useBrain ? { ...createBrainBridge({ enabled: true }), async query() { return { ok: true as const, value: {
      match_mode: 'direct' as const, recommended_confidence: 'medium' as const, matched_cards: [],
      matched_skills: [], private_cards: [], kb_citation_ids: [], detected_risks: [], guardrail_alerts: [], provisional_references: [],
    } } } } : undefined
    const agent = createAgentRuntime({ gateway, knowledge, brain })
    const answer = await agent.run({ ...run, prompt })
    assert.deepEqual(answer.answer.steps, ['先核对预约时间，再跟家长确认方便联系的时段。'])
    assert.deepEqual(answer.answer.citations.map(c => c.citationId), [citation.citationId])
    assert.doesNotMatch(answer.finalText, /打招呼|家长:|老师:|对了|时段呀|您是来咨询/)
  }
})

test('public CASE uses the selected model as natural talk-track, strips IDs, and rejects stale citations', async () => {
  const steps = ['核对预约记录并确认方便联系的时段。', '整理家长当前关注的问题和已有资料。']
  const citation: CitationItem = { citationId: 'document:synthetic-case:v1:p1', title: '预约沟通', snippet: steps[0],
    kind: 'case', visibility: 'public' }
  let current = true
  let response = '联系家长前先核对预约记录，可以直接这样开口：“您好，我这边看到您的预约记录了，看下您今天哪个时段方便对接？”'
  const outbound: string[] = []
  const states: unknown[] = []
  const cards: BrainCard[] = [{ id: 'CASE-SYNTH', card_type: 'case_summary', title: citation.title,
    statement: steps[0]!, steps, tags: { visibility: 'public' }, kb_citation_ids: [citation.citationId] }]
  const agent = createAgentRuntime({ gateway: { ...gateway, async completeCloudText(params) {
    if (!Array.isArray(JSON.parse(params.userPrompt).references)) return null
    outbound.push(params.userPrompt)
    return response
  } }, knowledge: {
    async retrieve() { return { citations: current ? [citation] : [] } },
    async preview() { assert.fail('synthesis needs only the cleaned steps') },
    async resolveForAnswer() { return current ? citation : null },
  }, brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true as const, value: {
    match_mode: 'direct' as const, recommended_confidence: 'medium' as const, matched_cards: cards, direct_seed_ids: ['CASE-SYNTH'],
    matched_skills: [], private_cards: [], kb_citation_ids: [], detected_risks: [], guardrail_alerts: [], provisional_references: [],
  } } } } })
  const ask = () => agent.run({ ...run, prompt: '预约怎么跟家长沟通？', onTrace(phase, data) {
    if (phase === 'composing') states.push(data)
  } })
  const valid = await ask()
  assert.equal(valid.answer.kind, 'answered')
  assert.equal(valid.answer.conclusion, response)
  assert.deepEqual(valid.answer.steps, [])
  assert.deepEqual(valid.answer.citations.map(c => c.citationId), [citation.citationId])
  const sent = JSON.parse(outbound[0]!)
  assert.match([sent.references[0]?.summary, ...(sent.references[0]?.points ?? [])].join(' '), /核对预约记录/)
  assert.match(sent.question, /预约/u)
  assert.doesNotMatch(outbound[0]!, /CASE-SYNTH|synthetic-case/)
  assert.equal((states.at(-1) as { caseSynthesis?: string })?.caseSynthesis, 'applied')
  for (const leaked of ['按 ⟦SOURCE_1⟧ 处理。', '参照 SELF-ARCH-01 决定。', '按领导内部原则走。']) {
    response = leaked
    const rejected = await ask()
    assert.equal(rejected.answer.kind, 'needs_verification')
    assert.deepEqual(rejected.answer.steps, [])
    assert.equal((states.at(-1) as { modelFallbackReason?: string })?.modelFallbackReason, 'gate_rejected')
  }
  const callsWithRefs = outbound.filter(p => JSON.parse(p).references.length > 0).length
  current = false
  await ask()
  assert.equal(outbound.filter(p => JSON.parse(p).references.length > 0).length, callsWithRefs)
  assert.deepEqual(JSON.parse(outbound.at(-1)!).references, [])
})

test('synthesized cases preserve the actual prohibition, including at the end of a step', () => {
  const original = ['先说明请假登记办法。', '未经确认不得补课。', '补课办法以现行书面标准为准。']
  const conclusion = '先把请假登记清楚。'
  const valid = { conclusion, steps: ['登记请假信息，未经确认不得补课。', '补课办法以现行书面标准为准。'] }
  assert.deepEqual(acceptSynthesizedCase(JSON.stringify(valid), original), valid)
  for (const step of ['先做好请假登记。', '不得要求提交资料。', '未经确认不得补课。']) {
    assert.equal(acceptSynthesizedCase(JSON.stringify({ conclusion, steps: [step] }), original), undefined)
  }
  for (const lead of ['登记约在周六上午至，再核对。', '请在１２月初登记请假信息。', '先保留⟦SOURCE_1⟧。', '改走退款流程即可。']) {
    assert.equal(acceptSynthesizedCase(JSON.stringify({ ...valid, conclusion: lead }), original, 'lesson_leave'), undefined)
  }
  const forms = ['说明试听需填写申请表并进行语音审核。', '学员填写试听课申请表，再由机构进行语音审核。']
  const formLead = '预约前要确认申请表。'
  assert.deepEqual(acceptSynthesizedCase(JSON.stringify({ conclusion: formLead, steps: forms }), forms),
    { conclusion: formLead, steps: forms.slice(0, 1) })
  const condition = ['若未在有效期内复课，剩余场次按退费规则处理，不再顺延。']
  const conditioned = { conclusion: '复课超出有效期，剩余场次不再顺延。',
    steps: ['未在有效期内复课，剩余场次按退费规则处理，不再顺延。'] }
  assert.deepEqual(acceptSynthesizedCase(JSON.stringify(conditioned), condition, 'lesson_leave'), conditioned)
  assert.equal(acceptSynthesizedCase(JSON.stringify({ ...conditioned, steps: ['剩余场次按退费规则处理。'] }),
    condition, 'lesson_leave'), undefined)
})

test('detail after a lengthy opening outranks the overview and stays off the deterministic reply', async () => {
  const detail = '访客授权书遗失时，先登记补领请求，再核对同行人员。'
  const overview = ['先整理邀约记录，再确认预约时间。', '准备好接待时需要的资料。']
  const card: BrainCard = { id: 'CASE-LONG', card_type: 'case_summary', title: '访客接待案例',
    statement: overview[0]!, steps: overview, case_distilled: true,
    response: `老师：${'到访当天介绍接待地点和邀约安排。'.repeat(370)}\n${detail}`,
    kb_citation_ids: ['document:long-case:v1:p1'], tags: { visibility: 'public' },
    match_score: { literal: 5, archetype: 0, cosine: 0.57, semantic: 1, hop: 0, total: 6 } }
  const prompt = '访客授权书遗失时怎么补领，同行人员怎样核对？'
  assert.deepEqual(rankCaseDraft([card], { query: prompt }).synthesisSteps, [detail])
  assert.deepEqual(rankCaseDraft([card], { query: '怎么整理邀约记录和确认预约时间？' }).synthesisSteps, [overview[0]])
  const citation: CitationItem = { citationId: card.kb_citation_ids![0]!, kind: 'case', title: card.title,
    snippet: overview[0], visibility: 'public' }
  const calls: unknown[] = []
  let reply = '“您可以先提交补领申请，并按要求核对同行人员信息，流程按书面规定办。”'
  const agent = createAgentRuntime({ gateway: { ...gateway, async completeCloudText({ userPrompt }) {
    calls.push(JSON.parse(userPrompt))
    return reply
  } }, knowledge: {
    async retrieve() { return { citations: [citation] } },
    async resolveForAnswer() { return citation },
    async preview() { assert.fail('no original citation fetch for synthesis') },
  }, brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: {
    match_mode: 'direct', recommended_confidence: 'medium', direct_seed_ids: [card.id], matched_cards: [card],
    matched_skills: [], private_cards: [], kb_citation_ids: card.kb_citation_ids!, detected_risks: [],
    guardrail_alerts: [], provisional_references: [],
  } } } } })
  const answer = await agent.run({ ...run, prompt })
  assert.equal(calls.length, 1)
  assert.equal((calls[0] as { question?: string }).question, prompt.replace('，', ',').replace('？', '?'))
  assert.ok((calls[0] as { references?: Array<{ summary?: string; points?: string[] }> }).references?.some(r =>
    [r.summary, ...(r.points ?? [])].some(text => text?.includes(detail.replaceAll('，', ',')))))
  assert.equal(answer.answer.conclusion, reply)
  assert.deepEqual(answer.answer.steps, [])
  assert.equal(answer.answer.citations[0]?.citationId, citation.citationId)
  reply = '按 SELF-ARCH-01 决定。'
  const fallback = await agent.run({ ...run, prompt })
  assert.equal(fallback.answer.kind, 'needs_verification')
  assert.deepEqual(fallback.answer.steps, [])
  assert.ok(!fallback.finalText.includes(detail))
})

test('out-of-scope lexical gate rejects a pure semantic match for either kind of case card', async () => {
  const prompt = '导出服务提示 ERR_EXPORT_500，后台日志应当如何定位错误码？'
  const citation: CitationItem = { citationId: 'case-unrelated', kind: 'case', title: '图书整理',
    snippet: '归还书籍以后把书按馆藏类别放回原来的书架。', visibility: 'public' }
  const incidentalFact: CitationItem = { citationId: 'fact-not-for-export', kind: 'fact', title: '库存列表',
    snippet: '书间的目录列表登记在柜内。', visibility: 'public' }
  for (const distilled of [false, true]) {
    const card: BrainCard = { id: 'CASE-UNRELATED', card_type: 'case_summary', title: citation.title,
      statement: citation.snippet!, response: distilled ? citation.snippet : `老师：${citation.snippet}`,
      steps: [citation.snippet!], case_distilled: distilled, kb_citation_ids: [citation.citationId],
      tags: { visibility: 'public' }, match_score: { literal: 0, archetype: 0, cosine: 0.61, semantic: 4, hop: 0, total: 4 } }
    assert.deepEqual(analogicalActions(card, { query: prompt }), [])
    const agent = createAgentRuntime({ gateway: { ...gateway, async completeCloudText() { assert.fail('no case to send') } },
      knowledge: { async retrieve() { return { citations: [citation, incidentalFact], missingConditions: ['format'] } },
        async resolveForAnswer(_viewer, id) { return id === citation.citationId ? citation : incidentalFact },
        async preview() { return { status: 'not_found' } } },
      brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: {
        match_mode: 'analogical', recommended_confidence: 'medium', matched_cards: [card],
        missing_conditions: ['format'],
        matched_skills: [], private_cards: [], kb_citation_ids: [citation.citationId], detected_risks: [],
        guardrail_alerts: [], provisional_references: [],
      } } } },
    })
    const answer = await agent.run({ ...run, prompt })
    assert.equal(answer.answer.kind, 'needs_verification')
    assert.deepEqual(answer.answer.citations, [])
    assert.doesNotMatch(answer.finalText, /书籍|书架/)
  }
  const incidental: BrainCard = { id: 'CASE-INCIDENTAL', card_type: 'case_summary', title: '企业微信咨询',
    statement: '用企业微信发送试听通知。', steps: ['用企业微信发送试听通知。'], tags: { visibility: 'public' },
    match_score: { literal: 3.2, archetype: 0, cosine: 0.61, semantic: 4, hop: 0, total: 7.2 } }
  assert.deepEqual(analogicalActions(incidental, { query: '企业微信后台导出客户列表报 500 错误码，IT 怎么排查？' }), [])
  const legacy = createAgentRuntime({ gateway, knowledge: {
    async retrieve() { return { citations: [citation], missingConditions: ['format'] } },
    async preview() { return { status: 'not_found' } },
  } })
  const fallback = await legacy.run({ ...run, prompt })
  assert.equal(fallback.answer.kind, 'needs_verification')
  assert.deepEqual(fallback.answer.citations, [])
})

test('trial booking keeps the appointment action and omits a historical payment condition', () => {
  const card: BrainCard = { id: 'CASE-BOOKING', card_type: 'case_summary', title: '试听沟通',
    statement: '先发试听申请表。', tags: { visibility: 'public' },
    steps: ['先发试听申请表，说明全款缴费后锁定名额。', '给学员介绍师资培养体系。',
      '告知试听课时间地点及前台领取姓名牌要求。', '按报名顺序安排固定班级，协调学员可上课时间。',
      '先确认学生近期考试安排和可上课时间，再协调开课时间。'] }
  assert.deepEqual(analogicalActions(card, {
    query: '试听课预约怎么走流程？\n补充背景：走线上形式', stripPricingTerms: true, format: 'online',
  }),
    ['先发试听申请表。'])
})

test('a scoped question can use a relevant case when its first hit describes another action', async () => {
  const actions = ['入班后按报名顺序安排固定班级。', '先发线上试听申请表，再确认预约时段。']
  const cards: BrainCard[] = actions.map((step, i) => ({
    id: `CASE-SCOPE-${i}`, card_type: 'case_summary', title: '线上沟通案例', statement: step,
    response: `老师：${step}`, steps: [step], case_distilled: true, kb_citation_ids: [`scoped-${i}`],
    conditions: { format: 'online' }, tags: { visibility: 'public' },
  }))
  const citations: CitationItem[] = cards.map((c, i) => ({
    citationId: c.kb_citation_ids![0]!, kind: 'case', title: c.title, snippet: actions[i], visibility: 'public',
  }))
  const agent = createAgentRuntime({ gateway, knowledge: {
    async retrieve() { return { citations } },
    async resolveForAnswer(_viewer, id) { return citations.find(c => c.citationId === id) ?? null },
    async preview() { return { status: 'not_found' } },
  }, brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: {
    match_mode: 'direct', recommended_confidence: 'medium', direct_seed_ids: [cards[0]!.id],
    matched_cards: cards, matched_skills: [], private_cards: [], kb_citation_ids: [], detected_risks: [],
    guardrail_alerts: [], provisional_references: [],
  } } } } })
  const answer = await agent.run({ ...run, prompt: '线上试听预约怎么安排？' })
  assert.deepEqual(answer.answer.steps, [actions[1]])
  assert.deepEqual(answer.answer.citations.map(c => c.citationId), ['scoped-1'])
})

test('format and campus quick replies are neutral without verified campus names', () => {
  assert.deepEqual(buildContextualClarifications(['format']), [
    { id: 'clarify-format-online', label: '线上', fill: '走线上形式' },
    { id: 'clarify-format-offline', label: '线下', fill: '走线下形式' },
  ])
  assert.deepEqual(buildContextualClarifications(['campus'], { campuses: ['all', 'any', 'unknown'] }).map(c => c.id),
    ['clarify-campus-specify', 'clarify-campus-online'])
  assert.deepEqual(buildContextualClarifications(['campus'], { format: 'offline', campuses: ['甲校区', '乙校区', '丙校区'] })
    .map(c => c.id), ['clarify-campus-specify'])
})

test('clicking emitted format and verified campus fills continues the same task in Brain and Legacy', async () => {
  const citation: CitationItem = { citationId: 'document:scope-fixture:v1:p1', visibility: 'public', kind: 'policy',
    title: '预约办理办法', snippet: '需要先核对预约申请并登记联系时段。' }
  const card: BrainCard = { id: 'RULE-fixture', card_type: 'policy_rule', title: citation.title,
    statement: citation.snippet!, conditions: { campus: ['星河中心'], format: ['offline'] },
    decisive_conditions: ['campus', 'format'], tags: { visibility: 'public' }, kb_citation_ids: [citation.citationId] }
  for (const useBrain of [true, false]) {
    const queried: Array<Record<string, string | undefined> | undefined> = []
    const knowledge: KnowledgePort = {
      async retrieve({ conditions }) {
        queried.push(conditions)
        const missingConditions = !conditions?.format ? ['format'] : !conditions?.campus ? ['campus'] : []
        return { citations: [citation], missingConditions }
      },
      async preview() { return { status: 'not_found' } },
      async resolveForAnswer(_viewer, id, conditions) {
        return id === citation.citationId && conditions.campus === '星河中心' && conditions.format === 'offline' ? citation : null
      },
      async catalog() { return { documents: [{ documentId: 'scope-fixture', version: 'v1', title: citation.title,
        scope: { campus: { kind: 'specific', names: ['星河中心', '已失效地点'] }, format: 'offline' } }], scenarios: [] } },
    }
    const brain = useBrain ? { ...createBrainBridge({ enabled: true }), async query() { return { ok: true as const, value: {
      match_mode: 'direct' as const, recommended_confidence: 'high' as const, matched_cards: [card,
        { ...card, id: 'private', conditions: { campus: ['私密地点'] }, tags: { visibility: 'private' as const } }],
      direct_seed_ids: [card.id], matched_skills: [], private_cards: [], kb_citation_ids: [],
      detected_risks: [], guardrail_alerts: [], provisional_references: [],
    } } } } : undefined
    const agent = createAgentRuntime({ gateway, knowledge, brain })
    const vague = await agent.run({ ...run, prompt: '家长问这个怎么办？' })
    assert.equal(vague.answer.clarifications?.[0]?.id, 'clarify-open-goal')
    assert.doesNotMatch(vague.finalText, /上海徐汇|线上|线下/)
    queried.length = 0
    const noFixed = await agent.run({ ...run, prompt: '试听预约办理流程是什么？' })
    assert.ok(!noFixed.answer.clarifications?.some(c => c.id.startsWith('clarify-format') || c.id.startsWith('clarify-campus')))
    const directScoped = await agent.run({ ...run, prompt: '在星河中心走线下形式，试听预约办理流程是什么？' })
    assert.equal(directScoped.answer.kind, 'answered')
    assert.deepEqual(queried.at(-1), { scenario: 'trial', format: 'offline', campus: '星河中心' })
  }
})
