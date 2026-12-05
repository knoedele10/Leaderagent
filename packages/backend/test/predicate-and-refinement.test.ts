import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeTurn, createAgentRuntime, createModelGateway, LOCAL_FALLBACK_MODEL_ID } from '../src/agent/index.js'
import { decideAskTurn } from '../src/agent/ask-turn.js'
import { generateOpenClarification } from '../src/agent/open-clarification.js'

const viewer = { userId: 'fixture', role: 'employee' } as const
const local: Parameters<typeof createAgentRuntime>[0]['gateway'] = { isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
  async completeJson() { return null }, async streamText() { return null },
}

test('the requested action outranks the noun it operates on, and trial metaphors still route to trial', () => {
  assert.equal(analyzeTurn({ prompt: '离职交接前要先核对试听线索，应该怎么做？' }).scenario, 'handover')
  assert.equal(analyzeTurn({ prompt: '接手这个班级前先核对试听报名记录，流程是什么？' }).scenario, 'handover')
  assert.equal(analyzeTurn({ prompt: '家长想先试听一节再决定，怎么安排？' }).scenario, 'trial')
  assert.equal(analyzeTurn({ prompt: '想让孩子先感受一节看看合不合适' }).scenario, 'trial')
  assert.equal(analyzeTurn({ prompt: '家长退费前要不要核对试听记录？' }).scenario, 'refund')
  assert.equal(analyzeTurn({ prompt: '试听后一直没报名的未成交线索，常见的卡点是什么？' }).purpose, 'mixed')
})

test('open clarification carries the merged question and only shareable condition labels', async () => {
  const payloads: Array<Record<string, unknown>> = []
  const gateway = createModelGateway(() => ({ baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-flash',
    modelLabel: 'fixture', supportsImage: false, apiKey: 'fixture-key', savedByAdmin: true }), async (_url, options) => {
    const { messages } = JSON.parse(options.body!)
    payloads.push(JSON.parse(messages[1].content))
    return Response.json({ choices: [{ message: { content: JSON.stringify({ followUp: '是排期没定，还是想先了解流程？',
      clarifications: [{ label: '了解流程', fill: '我想先了解流程：' }, { label: '时间没定', fill: '时间还没定，想先问：' }] }) } }] })
  })
  const run = { prompt: '线上直播，初一的', modelId: 'deepseek-flash', gateway }
  const result = await generateOpenClarification(run, { query: '试听怎么预约\n补充背景：线上直播，初一的',
    conditions: { format: 'online', learnerGroup: '新生', campus: '上海徐汇校区' } })
  assert.equal(result.value?.followUp, '是排期没定，还是想先了解流程？')
  assert.deepEqual(payloads[0], { question: '试听怎么预约\n补充背景:线上直播,初一的',
    known: ['format=online', 'learnerGroup=新生'] })
  assert.doesNotMatch(JSON.stringify(payloads[0]), /上海徐汇|13800/)
  assert.doesNotMatch(JSON.stringify(payloads[0]), /退费|退款/)
})

test('a follow-up that fills a structured condition does not ask again just because it is short', async () => {
  const turn = decideAskTurn({ prompt: '线上直播，初一的', previousClarifyRounds: 1,
    previousConditions: { pendingQuestion: '这个流程怎么走？', activeQuestion: '这个流程怎么走？' } })
  assert.equal(turn.continuing, true)
  assert.equal(turn.refined, true)
  assert.equal(turn.retrievalConditions.format, 'online')
  const short = decideAskTurn({ prompt: '线上直播，初一的' })
  assert.equal(short.refined, false)

  const citation = { citationId: 'trial-1', kind: 'policy' as const, title: '线上试听预约流程',
    snippet: '线上试听请先在系统提交预约，再等教务确认时段。', visibility: 'public' as const }
  const agent = createAgentRuntime({ gateway: local, knowledge: {
    async retrieve() { return { citations: [citation] } }, async preview() { return { status: 'not_found' } as const } } })
  const refined = await agent.run({ mode: 'ask', viewer, prompt: '线上直播，初一的', onDelta() {}, onTrace() {},
    previousConditions: { pendingQuestion: '这个流程怎么走？', activeQuestion: '这个流程怎么走？' }, previousClarifyRounds: 1 })
  assert.equal(refined.answer.kind, 'answered')
  assert.deepEqual(refined.answer.citations.map(item => item.citationId), ['trial-1'])
  assert.equal(refined.nextClarifyRounds, 0)

  const fresh = await agent.run({ mode: 'ask', viewer, prompt: '线上直播，初一的', onDelta() {}, onTrace() {} })
  assert.equal(fresh.answer.kind, 'needs_more_info')
})

test('a referential fragment adding placement continues the open trial task instead of re-asking', () => {
  const previous = { scenario: 'trial', activeQuestion: '如果家长想先让孩子感受一节看看合不合适，咱们怎么跟进安排？' }
  const turn = decideAskTurn({ prompt: '他目前住在徐汇附近，倾向线下过去看看', previousConditions: previous })
  assert.equal(turn.continuing, true)
  assert.equal(turn.refined, true)
  assert.equal(turn.understanding.scenario, 'trial')
  assert.equal(turn.retrievalConditions.campus, '上海徐汇校区')
  assert.equal(turn.retrievalConditions.format, 'offline')
  assert.equal(turn.route, 'knowledge')
  assert.match(turn.effectiveQuery, /补充背景/)

  const newTopic = decideAskTurn({ prompt: '上海徐汇的家长想报名怎么弄？', previousConditions: previous })
  assert.equal(newTopic.continuing, false)
  const newScenario = decideAskTurn({ prompt: '他问的是退费怎么算？', previousConditions: previous })
  assert.equal(newScenario.continuing, false)
})

test('a complete new question inside the same scenario does not inherit a pending clarification', () => {
  const pending = { scenario: 'trial', pendingQuestion: '为什么正式约试听前还要填申请表？',
    activeQuestion: '为什么正式约试听前还要填申请表？' }
  const standalone = decideAskTurn({ prompt: '试听后一直没报名的未成交线索，常见的卡点是什么？', previousConditions: pending, previousClarifyRounds: 2 })
  assert.equal(standalone.continuing, false)
  assert.equal(standalone.activeClarifyRounds, 0)
  assert.equal(standalone.effectiveQuery, '试听后一直没报名的未成交线索，常见的卡点是什么？')
  assert.equal(standalone.understanding.purpose, 'mixed')

  for (const prompt of ['还是试听课预约怎么弄', '就是试听课', '那线上呢？']) {
    assert.equal(decideAskTurn({ prompt, previousConditions: pending }).continuing, true, prompt)
  }
})
