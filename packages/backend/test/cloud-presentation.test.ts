import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAgentRuntime, createModelGateway, createModelSettingsStore, LOCAL_FALLBACK_MODEL_ID, type ModelGatewayConfig } from '../src/agent/index.js'
import { cloudBusinessReply } from '../src/agent/cloud-presentation.js'
import { redactCloudQuestion } from '../src/agent/cloud-question.js'
import { createBrainBridge, type BrainQuery } from '../src/brain-bridge/index.js'

const brain: BrainQuery = {
  match_mode: 'analogical', recommended_confidence: 'medium', matched_skills: [], private_cards: [],
  matched_cards: [{ id: 'LOCAL-1', card_type: 'judgment', title: '不外发卡片标题', statement: '先核对责任人和已有记录。',
    tags: { visibility: 'public' } }], guardrail_alerts: [], detected_risks: [], kb_citation_ids: [], provisional_references: [],
}
const endpoint = 'https://api.deepseek.com/v1'
const localConfig = { baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'local-model', modelLabel: 'local-model', supportsImage: false }
const saved = { provider: 'deepseek', apiKey: 'fixture-key-123', baseUrl: endpoint, modelId: 'deepseek-flash' }

test('saved HTTPS model hot reloads for greetings and grounded presentation without sending private context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leader-cloud-chat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'workspace.db')
  createModelSettingsStore({ dbPath }).save(saved)
  const store = createModelSettingsStore({ dbPath })
  const requests: Array<{ dest: string; model: string; messages: Array<{ content: string }> }> = []
  let result: string | Error = '早上好，你想先聊哪件事？'
  const fallbackReasons: string[] = []
  const gateway = createModelGateway(() => store.getGatewayConfig(), async (url, init, local) => {
    assert.equal(local, false)
    assert.equal(init.headers?.Authorization, 'Bearer fixture-key-123')
    requests.push({ dest: url, ...JSON.parse(String(init.body)) })
    if (result instanceof Error) throw result
    return Response.json({ choices: [{ message: { content: result } }] })
  })
  const queries: string[] = []
  const agent = createAgentRuntime({ gateway,
    brain: { ...createBrainBridge({ enabled: true }), async query({ query }) { queries.push(query); return { ok: true, value: brain } },
      async artifacts() { assert.fail('cloud presentation must not load private or employee Brain artifacts') } },
    knowledge: { async retrieve() { return { citations: [] } }, async preview() { return { status: 'not_found' } } },
  })
  const prompt = '转岗交接时，手机１３８００１３８０００、姓名：张三，怎么减少重复询问？'
  const ask = (text: string, modelId?: string) => {
    const deltas: string[] = []
    return agent.run({ mode: 'ask', viewer: { userId: 'user-secret', role: 'leader' }, prompt: text, modelId,
      historyTurns: [{ role: 'asker', content: 'history-secret' }],
      previousConditions: { scenario: 'handover', pendingQuestion: '交接 active-task-secret' },
      onTrace(phase, details) {
        const reason = details && Reflect.get(details, 'modelFallbackReason')
        if (phase === 'composing' && typeof reason === 'string') fallbackReasons.push(reason)
      }, onDelta(value) { deltas.push(value) } }).then(answer => {
      assert.equal(deltas.join(''), answer.finalText)
      return answer
    })
  }

  assert.equal(store.getView().cloudChatEnabled, true)
  const social = await ask('早上好！')
  assert.equal(social.finalText, '早上好，你想先聊哪件事？')
  assert.deepEqual(queries, [])
  assert.deepEqual(JSON.parse(requests[0]!.messages[1]!.content), { intent: 'morning' })
  result = JSON.stringify({ conclusion: '这次可以借鉴相似的交接做法。', steps: ['⟦SOURCE_1⟧'] })
  const business = await ask(prompt, 'untrusted-client-model')
  assert.equal(business.answer.confidence, 'medium')
  assert.match(business.finalText, /^这次可以借鉴相似的交接做法。/)
  assert.equal(business.answer.conclusion, '这次可以借鉴相似的交接做法。')
  assert.deepEqual(business.answer.steps, ['先核对责任人和已有记录。'])
  assert.match(queries[0]!, /active-task-secret/)
  assert.deepEqual(JSON.parse(requests[1]!.messages[1]!.content), {
    question: '转岗交接时,手机[手机号]、[姓名],怎么减少重复询问?',
    basis: 'analogy', answerStyle: 'steps', lockedAnswer: {
      conclusion: '没有可以直接套用的原案，可以参考类似情况的处理方式。', steps: ['⟦SOURCE_1⟧'],
    },
  })
  assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /13800138000|张三|user-secret|history-secret|active-task-secret|LOCAL-1|不外发卡片标题|核对责任人/)
  assert.deepEqual(requests.map(({ dest, model }) => [dest, model]), Array(2).fill([`${endpoint}/chat/completions`, saved.modelId]))

  result = '先别急着答应退款，结合现行书面标准核实情况后再答复家长。'
  await ask('交接时能先给客户承诺退款吗？')
  await ask('早上好', LOCAL_FALLBACK_MODEL_ID)
  await ask('我有个问题')
  assert.equal(requests.length, 3)

  for (const unsafe of ['可以直接承诺退款。', '会在 3 天内完成。', '按 SKILL-101 操作。']) {
    result = JSON.stringify({ conclusion: '可以参考一下。', steps: [unsafe] })
    const rejected = await ask(prompt)
    assert.equal(rejected.finalText.split('\n')[0], '没有可以直接套用的原案，可以参考类似情况的处理方式。')
    assert.equal(rejected.finalText.includes(unsafe), false)
  }
  result = new Error('unreachable')
  assert.equal((await ask('收到')).finalText, '好的，有需要再说。')
  assert.deepEqual(fallbackReasons, ['gate_rejected', 'gate_rejected', 'gate_rejected', 'network_error'])

  assert.throws(() => store.save({ ...saved, baseUrl: 'http://api.deepseek.com/v1' }), /HTTPS/)
  store.save({ provider: 'fallback' })
  assert.equal(store.getView().cloudChatEnabled, false)
  assert.equal((await ask('早上好')).finalText, '早上好！今天有什么想问的？')
  await ask(prompt)
  assert.equal(requests.length, 7)
})

test('cloud polishing receives no excerpts and can only return protected steps in their original order', async () => {
  const original = { conclusion: '按已核对的依据处理。', steps: ['用火烈鸟校验表登记。', '已审批通过的记录存放在蓝鲸柜。'] }
  let steps = ['⟦SOURCE_1⟧', '⟦SOURCE_2⟧']
  const run = { prompt: `流程怎么走？${original.steps[0]}`, gateway: createModelGateway(() => ({ ...localConfig,
    baseUrl: endpoint, apiKey: 'fixture-key', savedByAdmin: true }), async (_url, params) => {
    const { messages } = JSON.parse(params.body!)
    const json = messages[1].content as string
    assert.doesNotMatch(json, /火烈鸟|蓝鲸/)
    assert.deepEqual(JSON.parse(json).lockedAnswer.steps, ['⟦SOURCE_1⟧', '⟦SOURCE_2⟧'])
    return Response.json({ choices: [{ message: { content: JSON.stringify({ conclusion: '可以照下面的依据办。', steps }) } }] })
  }) }
  const good = await cloudBusinessReply(run, 'evidence', original, true)
  assert.deepEqual(good.value, { conclusion: '可以照下面的依据办。', steps: original.steps })
  steps = [...steps].reverse()
  assert.deepEqual(await cloudBusinessReply(run, 'evidence', original, true), { reason: 'gate_rejected' })
})

test('redaction strips recognized identifiers before truncating and keeps unclassified phrasing', () => {
  const input = '琉璃对不上交接表。电话 +86 138-0013-8000，标记 11010519491231002X、订单号 RF-12345、API key:sk-example-secret、地址 demo@example.com、SKILL-5'
  const got = redactCloudQuestion(input)
  assert.doesNotMatch(got, /138-0013|110105|RF-12345|sk-example|example\.com|SKILL-5/)
  assert.match(got, /琉璃对不上交接表/)
  const names = redactCloudQuestion('家长：张伟今天来问。张伟家长说要咨询。微信:demo123、QQ号:123456；怎么回复家长和安抚家长？')
  assert.doesNotMatch(names, /张伟|demo123|123456/)
  assert.match(names, /\[姓名\]今天来问.*\[姓名\]说要咨询.*回复家长和安抚家长/u)
  assert.equal(redactCloudQuestion('学生：李明没来上课'), '[姓名]没来上课')
  assert.equal(redactCloudQuestion('家长：张伟不满意课程，学员：王小红申请退费'), '[姓名]不满意课程,[姓名]申请退费')
  assert.equal(redactCloudQuestion('密码：sample、学生：李明没来'), '[凭据]、[姓名]没来')
  assert.equal(redactCloudQuestion('家长：不满意，学员：已开课'), '家长:不满意,学员:已开课')
  assert.equal(redactCloudQuestion('全部家长、周末家长、高三家长、如何和老家长、白雪家长'),
    '全部家长、周末家长、高三家长、如何和老家长、[姓名]')
  const clipped = redactCloudQuestion('甲'.repeat(1598) + ' 13800138000')
  assert.equal(clipped.length, 1600)
  assert.doesNotMatch(clipped, /\d/)
})

test('environment-only endpoints and local-only requests cannot receive Brain presentation payloads', async () => {
  let config: ModelGatewayConfig = localConfig
  const gateway = createModelGateway(() => config, () => assert.fail('unexpected external call'))
  assert.equal(gateway.canUseLocalModel?.(), true)
  config = { ...localConfig, baseUrl: endpoint, apiKey: 'key' }
  const params = { systemPrompt: 'test', userPrompt: 'test' }
  assert.equal(await gateway.completeCloudText!(params), null)
  assert.equal(await gateway.completeJson({ ...params, localOnly: true }), null)
  assert.equal(await gateway.streamText({ ...params, localOnly: true, onDelta() {} }), null)
})
