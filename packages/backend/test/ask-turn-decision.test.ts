import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConversationTurn, RunTraceStep } from '@leader/shared'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID, type AgentRunResult } from '../src/agent/index.js'
import { replayAskTurn } from '../src/agent/ask-turn-replay.js'
import { advanceAskTurn, decideAskTurn } from '../src/agent/ask-turn.js'
import type { KnowledgeRetrieveInput } from '../src/knowledge-adapter/port.js'

const viewer = { role: 'employee', userId: 'fixture' } as const

test('the stored conversation replays the same query and conditions as live ask after an aside', async () => {
  const retrieved: KnowledgeRetrieveInput[] = []
  const agent = createAgentRuntime({ knowledge: {
    async retrieve(params) { retrieved.push(params); return { citations: [], missingConditions: ['format'] } },
    async preview() { return { status: 'not_found' } },
  }, gateway: {
    isRemoteConfigured: () => false, getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
    async completeJson() { assert.fail('must not call local model') }, async streamText() { assert.fail('must not stream') },
  } })
  const turns: ConversationTurn[] = []
  let previous: AgentRunResult | undefined
  for (const [i, text] of ['试听课预约怎么走流程？', '谢谢', '那线上呢？'].entries()) {
    const trace: RunTraceStep[] = []
    const result = await agent.run({ viewer, mode: 'ask', prompt: text,
      previousConditions: previous?.nextConditions, previousClarifyRounds: previous?.nextClarifyRounds, onDelta() {},
      onTrace(phase, knowledge) { trace.push({ stepIndex: trace.length, phase, at: '', ...(knowledge ? { knowledge } : {}) }) },
    })
    const id = `twin-${i}`
    turns.push({ id: `ask-${i}`, role: 'asker', content: text, createdAt: '' },
      { id, role: 'twin', content: result.finalText, createdAt: '', run: {
        id: `run-${i}`, turnId: id, conversationId: 'fixture', status: 'completed', text: result.finalText, sequence: 0, trace, answer: result.answer,
      } })
    previous = result
  }
  assert.equal(retrieved.length, 2)
  assert.equal(replayAskTurn(turns, 'run-1'), null)
  assert.deepEqual(replayAskTurn(turns, 'run-2'), { query: retrieved[1]!.query, conditions: retrieved[1]!.conditions })
  assert.match(retrieved[1]!.query, /试听课预约怎么走流程/)
  assert.deepEqual(retrieved[1]!.conditions, { scenario: 'trial', format: 'online' })
  assert.equal(previous?.nextClarifyRounds, 0)
})

test('the shared decision protects clarification state and keeps learner records out of reusable context', () => {
  const prior = { scenario: 'refund', activeQuestion: '这笔退款要交哪些材料？', pendingQuestion: '这笔退款要交哪些材料？' }
  const state = { previousConditions: prior, previousClarifyRounds: 3 }
  const aside = decideAskTurn({ ...state, prompt: '我有问题' })
  assert.equal(aside.route, 'contextless')
  assert.deepEqual(advanceAskTurn(aside, 'needs_more_info'), { nextConditions: prior, nextClarifyRounds: 3 })
  const learner = decideAskTurn({ ...state, prompt: '帮我查一下张明同学昨天下午到校的签到截图' })
  assert.equal(learner.route, 'realtime')
  assert.equal(learner.recordId, undefined)
  assert.deepEqual(advanceAskTurn(learner, 'needs_verification'), { nextConditions: {}, nextClarifyRounds: 0 })
})

const oldRefund = { scenario: 'refund', activeQuestion: '这位家长要求全额退费，我能先答应吗？',
  pendingQuestion: '这位家长要求全额退费，我能先答应吗？', campus: '上海徐汇校区' }
const newIntro = '如果另一个家长是老学员推荐来的，怎么先开场打招呼？'

test('a dismissed refund clause is not evidence or a risk in the new referral question', () => {
  const turn = decideAskTurn({ prompt: `先不管退费了，${newIntro}`, previousConditions: oldRefund, previousClarifyRounds: 3 })
  assert.equal(turn.route, 'knowledge')
  assert.equal(turn.currentQuestion, newIntro)
  assert.equal(turn.effectiveQuery, newIntro)
  assert.equal(turn.understanding.scenario, 'referral')
  assert.equal(turn.understanding.purpose, 'case')
  assert.deepEqual(turn.understanding.riskFlags, [])
  assert.equal(turn.retrievalConditions.campus, undefined)
  assert.equal(turn.activeClarifyRounds, 0)
  assert.equal(advanceAskTurn(turn, 'answered').nextConditions.activeQuestion, newIntro)

  const abandon = decideAskTurn({ prompt: '先不管退费了。', previousConditions: oldRefund, previousClarifyRounds: 3 })
  assert.equal(abandon.route, 'contextless')
  assert.deepEqual(advanceAskTurn(abandon, 'needs_more_info'), { nextConditions: {}, nextClarifyRounds: 0 })

  const continueRefund = decideAskTurn({ prompt: '那这笔退款要交哪些材料呢？', previousConditions: oldRefund })
  assert.equal(continueRefund.understanding.scenario, 'refund')
  assert.match(continueRefund.effectiveQuery, /要求全额退费/)
  assert.equal(continueRefund.retrievalConditions.campus, '上海徐汇校区')
  assert.ok(continueRefund.understanding.riskFlags.includes('money'))

  const quoted = decideAskTurn({ prompt: '家长说“先不管退费了”，但那笔退款到账了吗？', previousConditions: oldRefund })
  assert.equal(quoted.route, 'realtime')
  assert.equal(quoted.understanding.realtimeKind, 'refund_status')
})

test('the payment how-to is a new generic task; specific order status still needs a live record', () => {
  const payment = { scenario: 'payment', activeQuestion: '帮我看看王小二昨天是否缴费成功？', campus: '上海徐汇校区' }
  const text = '那系统里怎么看一名学员有没有缴费成功，步骤是什么？'
  const howTo = decideAskTurn({ prompt: text, previousConditions: payment, previousClarifyRounds: 3 })
  assert.equal(howTo.route, 'knowledge')
  assert.equal(howTo.effectiveQuery, text)
  assert.equal(howTo.understanding.scenario, 'payment')
  assert.equal(howTo.understanding.purpose, 'policy')
  assert.equal(howTo.retrievalConditions.campus, undefined)
  assert.equal(howTo.activeClarifyRounds, 0)

  assert.equal(decideAskTurn({ prompt: '怎么查是否缴费成功？', previousConditions: payment }).route, 'knowledge')
  for (const prompt of ['系统里怎么看王小二昨天有没有缴费成功，步骤是什么？', '系统里怎么看王小二缴费成功没有？',
    '系统里怎么看这单有没有缴费成功？', '那他到账了吗？']) {
    const lookup = decideAskTurn({ prompt, previousConditions: payment })
    assert.equal(lookup.route, 'realtime', prompt)
    assert.equal(lookup.understanding.realtimeKind, 'payment_order', prompt)
  }
  const numbered = decideAskTurn({ prompt: '系统里怎样查订单号 ORD-100 是否付款成功？', previousConditions: payment })
  assert.equal(numbered.route, 'realtime')
  assert.equal(numbered.recordId, 'ORD-100')
  const mixed = decideAskTurn({ prompt: '系统里怎么看是否缴费成功，可以直接提交退款吗？' })
  assert.ok(mixed.understanding.riskFlags.includes('money'))
})
