import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAgentRuntime, createModelGateway, createModelSettingsStore, type AgentRunRequest, type ModelGateway } from '../src/agent/index.js'
import { startWorkbenchServer } from '../src/app.js'
import { resolveSeedAccounts } from '../src/auth/index.js'
import { createBrainBridge, type BrainQuery } from '../src/brain-bridge/index.js'

const priceQuestion = '这里有家长说价格问题'
const viewer = { userId: 'fixture-user', role: 'admin' } as const
const emptyBrain: BrainQuery = { match_mode: 'none', recommended_confidence: 'low', matched_cards: [],
  matched_skills: [], private_cards: [], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [] }
const localFallback: ModelGateway = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: 'local-leader-twin' }),
  async completeJson() { return null }, async streamText() { return null },
}
const generic = [
  { id: 'clarify-open-goal', label: '说明具体诉求', fill: '当前具体情况和诉求是：' },
  { id: 'clarify-open-scope', label: '补充适用范围', fill: '涉及的校区、课程或对象是：' },
  { id: 'clarify-open-blocker', label: '说明顾虑或卡点', fill: '目前卡在的环节或需要确认的是：' },
]

type Route = 'brain' | 'legacy' | 'unavailable-brain'
function ask(route: Route, gateway: ModelGateway = localFallback, options: { brain?: BrainQuery } = {}) {
  const agent = createAgentRuntime({ gateway,
    brain: route === 'legacy' ? undefined : { ...createBrainBridge({ enabled: true }),
      async query() { return route === 'brain' ? { ok: true, value: options.brain ?? emptyBrain } : { ok: false, reason: 'unavailable' } },
      async artifacts() { assert.fail('an open clarification never loads Brain artifacts') } },
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
  })
  return (input: Partial<AgentRunRequest> = {}) => agent.run({ mode: 'ask', viewer, prompt: priceQuestion, onTrace() {}, onDelta() {}, ...input })
}

test('an open price question receives the same three generic options on Brain and Legacy', async () => {
  for (const route of ['brain', 'legacy', 'unavailable-brain'] as const) {
    const answer = await ask(route)()
    assert.equal(answer.answer.kind, 'needs_more_info')
    assert.deepEqual(answer.answer.clarifications, generic)
    assert.deepEqual(answer.answer.riskFlags, [])
    assert.equal(answer.nextClarifyRounds, 1)
  }
  for (const route of ['brain', 'legacy'] as const) {
    const concession = await ask(route)({ prompt: '这里有家长要求优惠打折，怎么办？' })
    assert.deepEqual(concession.answer.riskFlags, ['money'])
    assert.equal(concession.answer.pendingLeaderConfirm, true)
  }
})

const valid = {
  followUp: '家长是在问收费标准，还是想了解费用包含哪些服务？',
  clarifications: [
    { label: '说明收费项目', fill: '家长提到的收费项目是：' },
    { label: '了解收费标准', fill: '我想了解课程的收费标准。' },
  ],
}

test('saved HTTPS settings enable open clarification on both routes, sending only the redacted current question', async () => {
  const store = createModelSettingsStore()
  store.save({ provider: 'deepseek', apiKey: 'fixture-key-only', modelId: 'deepseek-flash' })
  const payloads: string[] = []
  const gateway = createModelGateway(() => store.getGatewayConfig(), async (url, opts, isLocal) => {
    assert.equal(url, 'https://api.deepseek.com/v1/chat/completions')
    assert.equal(isLocal, false)
    const { model, messages } = JSON.parse(opts.body!)
    assert.equal(model, 'deepseek-flash')
    payloads.push(messages[1].content)
    assert.doesNotMatch(opts.body!, /history-fixture|pending-fixture|previous-fixture|fixture-user|13800138000/)
    return Response.json({ choices: [{ message: { content: JSON.stringify(valid) } }] })
  })
  const prompt = '这里有家长说价格问题，联系方式13800138000，怎么办？'
  for (const route of ['brain', 'legacy', 'unavailable-brain'] as const) {
    const deltas: string[] = []
    const answer = await ask(route, gateway)({ prompt, historyTurns: [{ role: 'asker', content: 'history-fixture' }],
      previousConditions: { pendingQuestion: 'pending-fixture', note: 'previous-fixture' }, onDelta(chunk) { deltas.push(chunk) } })
    assert.equal(answer.answer.kind, 'needs_more_info')
    assert.equal(answer.answer.followUp, valid.followUp)
    assert.equal(answer.finalText, valid.followUp)
    assert.doesNotMatch(answer.finalText, /目前的信息还不足以确定适用办法|补齐关键信息后/)
    assert.deepEqual(answer.answer.clarifications?.map(({ label, fill }) => ({ label, fill })), valid.clarifications)
    assert.equal(answer.answer.pendingLeaderConfirm, false)
    assert.equal(deltas.join(''), answer.finalText)
  }
  assert.equal(payloads.length, 3)
  for (const payload of payloads) assert.deepEqual(JSON.parse(payload), { question: '这里有家长说价格问题,联系方式[手机号],怎么办?' })
})

test('unsafe, malformed, or factual auto-send choices reject the entire proposal and trace the fallback', async () => {
  for (const route of ['brain', 'legacy'] as const) {
    for (const unsafe of ['收费是300元：', '可以直接承诺优惠：', '参照 SKILL-1 补充：', '家长已经答应价格了。']) {
      const gateway: ModelGateway = { ...localFallback,
        async completeCloudText() { return JSON.stringify({ ...valid, clarifications: [valid.clarifications[0], { label: '补充', fill: unsafe }] }) },
      }
      const trace: Array<[string, unknown]> = []
      const answer = await ask(route, gateway)({ onTrace(phase, details) { trace.push([phase, details && Reflect.get(details, 'modelFallbackReason')]) } })
      assert.deepEqual(answer.answer.clarifications, generic)
      assert.notEqual(answer.answer.followUp, valid.followUp)
      assert.deepEqual(trace.filter(([phase]) => phase === 'composing'), [['composing', 'gate_rejected']])
      assert.ok(!answer.finalText.includes(unsafe))
    }
  }
})

test('the loopback generator is local-only and does not run for explicit fallback, structured gaps, or capped clarifications', async () => {
  let calls = 0
  const gateway: ModelGateway = { ...localFallback, canUseLocalModel: () => true,
    async completeJson<T>(params) {
      calls++
      assert.equal(params.localOnly, true)
      assert.ok(params.signal)
      assert.deepEqual(JSON.parse(params.userPrompt), { question: priceQuestion })
      return valid as T
    },
    async completeCloudText() { assert.fail('the loopback branch must not call cloud') },
  }
  assert.equal((await ask('brain', gateway)()).answer.followUp, valid.followUp)
  assert.equal((await ask('legacy', gateway)()).answer.followUp, valid.followUp)
  assert.equal(calls, 2)
  assert.deepEqual((await ask('brain', gateway)({ modelId: 'local-leader-twin' })).answer.clarifications, generic)
  const structured = await ask('brain', gateway, { brain: { ...emptyBrain, missing_conditions: ['campus'] } })({ prompt: '线下试听要改期' })
  assert.deepEqual(structured.answer.clarifications?.map(option => option.id), ['clarify-campus-xuhui', 'clarify-campus-other'])
  assert.equal((await ask('brain', gateway)({ previousClarifyRounds: 5 })).answer.kind, 'needs_verification')
  assert.equal((await ask('legacy', gateway)({ previousClarifyRounds: 5 })).answer.kind, 'insufficient')
  assert.equal(calls, 2)
})

test('environment-only cloud settings do not authorize open clarification', async () => {
  const gateway = createModelGateway(() => ({ baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-flash', modelLabel: 'fixture',
    apiKey: 'env-key-only', supportsImage: false }), () => assert.fail('environment-only model must not get the question'))
  assert.deepEqual((await ask('brain', gateway)()).answer.clarifications, generic)
  assert.deepEqual((await ask('legacy', gateway)()).answer.clarifications, generic)
})

test('the six-second clarification timeout falls back without dropping the turn', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('fixture timeout', 'TimeoutError')))
  const gateway: ModelGateway = { ...localFallback, canUseLocalModel: () => true,
    async completeJson(params) { params.signal?.throwIfAborted(); return null },
  }
  const reasons: unknown[] = []
  const answer = await ask('brain', gateway)({ onTrace(phase, details) {
    if (phase === 'composing' && details) reasons.push(Reflect.get(details, 'modelFallbackReason'))
  } })
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [6000])
  assert.deepEqual(answer.answer.clarifications, generic)
  assert.deepEqual(reasons, ['timeout'])
})

test('workbench HTTP shows an open price question and stores only the non-sensitive admin fallback reason', async t => {
  const srv = await startWorkbenchServer({ port: 0, dbPath: ':memory:', knowledgeMode: 'mock',
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
    gateway: { ...localFallback, async completeCloudText() { return '{"followUp":"可以先承诺退款吗？"}' } },
  })
  t.after(() => srv.close())
  const call = (path: string, cookie = '', body?: unknown) => fetch(srv.baseUrl + path, { headers: { Cookie: cookie,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })
  const admin = resolveSeedAccounts().find(account => account.role === 'admin')!
  const signedIn = await call('/api/auth/login', '', { username: admin.username, password: admin.password })
  assert.equal(signedIn.status, 200)
  const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!
  assert.equal((await call('/api/conversations', cookie, { id: 'open-price' })).status, 201)
  const submitted = await call('/api/conversations/open-price/messages', cookie, { requestId: 'open-r1', content: priceQuestion })
  assert.equal(submitted.status, 202)
  const { runId } = await submitted.json()
  await srv.app.runService.waitForIdle()
  const result = await (await call(`/api/runs/${runId}`, cookie)).json()
  assert.equal(result.answer.kind, 'needs_more_info')
  assert.deepEqual(result.answer.clarifications, generic)
  assert.doesNotMatch(JSON.stringify(result), /承诺退款吗|试听预约两步审核嫌慢/)
  assert.equal(result.trace.find((entry: { phase: string }) => entry.phase === 'composing').knowledge.modelFallbackReason, 'gate_rejected')
})

test('cloud open clarification accepts fenced JSON and a brief two-sentence leader follow-up', async () => {
  const natural = {
    followUp: '先别急着回。家长是觉得价格太高，还是在跟同行对比？',
    clarifications: [
      { label: '觉得价格太高', fill: '家长主要是觉得价格太高，具体说的是：' },
      { label: '在跟同行对比', fill: '家长主要是在拿我们跟同行比，具体比的是：' },
    ],
  }
  const gateway: ModelGateway = {
    ...localFallback,
    async completeCloudText() { return `\`\`\`json\n${JSON.stringify(natural)}\n\`\`\`` },
  }
  for (const route of ['brain', 'legacy'] as const) {
    const answer = await ask(route, gateway)()
    assert.equal(answer.answer.kind, 'needs_more_info')
    assert.equal(answer.answer.followUp, natural.followUp)
    assert.equal(answer.finalText, natural.followUp)
    assert.deepEqual(answer.answer.clarifications?.map(({ label, fill }) => ({ label, fill })), natural.clarifications)
  }
})
