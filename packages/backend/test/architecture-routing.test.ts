import assert from 'node:assert/strict'
import test from 'node:test'
import type { CitationItem, KnowledgeDecisionTrace } from '@leader/shared'
import { analyzeTurn, createAgentRuntime, type AgentRunResult, type ModelGateway } from '../src/agent/index.js'
import type { KnowledgePort, KnowledgeRetrieveInput } from '../src/knowledge-adapter/port.js'

const employee = { userId: 'architecture-check', role: 'employee' } as const
const localGateway: ModelGateway = {
  isRemoteConfigured: () => false,
  getCatalog: () => ({ models: [], defaultModelId: 'fixture' }),
  completeJson: async () => null,
  streamText: async () => null,
}

function citation(citationId: string, kind: CitationItem['kind'] = 'policy'): CitationItem {
  return {
    citationId,
    kind,
    title: '合成测试依据',
    version: '2',
    snippet: '合成原文，仅验证检索和答复边界。',
    context: '合成制度的上级适用条件。',
    visibility: 'public',
  }
}

function setup(retrieve: KnowledgePort['retrieve'], gateway = localGateway) {
  const agent = createAgentRuntime({
    knowledge: { retrieve, preview: async () => ({ status: 'not_found' }) },
    gateway,
  })
  return (prompt: string, previous?: AgentRunResult, answerStyle?: 'brief' | 'steps') =>
    agent.run({
      viewer: employee,
      mode: 'ask',
      prompt,
      previousConditions: previous?.nextConditions,
      previousClarifyRounds: previous?.nextClarifyRounds,
      answerStyle,
      onTrace: () => {},
      onDelta: () => {},
    })
}

test('knowledge routing distinguishes procedure, facts, wording, and realtime status', () => {
  assert.equal(analyzeTurn({ prompt: '家长要开发票，需要哪些材料？' }).purpose, 'policy')
  assert.equal(analyzeTurn({ prompt: '家长要开发票，需要哪些材料？' }).scenario, 'invoice')
  assert.equal(analyzeTurn({ prompt: '教具借还登记' }).purpose, 'fact')
  assert.equal(analyzeTurn({ prompt: '教具借还登记' }).scenario, 'inventory')
  assert.equal(analyzeTurn({ prompt: '家长质疑课堂效果，怎么回复？' }).purpose, 'case')
  assert.equal(analyzeTurn({ prompt: '付款截图需要怎么保存归档？' }).intent, 'policy')
  assert.equal(analyzeTurn({ prompt: '这笔退款进度到哪一步了？' }).realtimeKind, 'refund_status')
  assert.equal(analyzeTurn({ prompt: '这周六还能塞一个孩子进去吗？' }).realtimeKind, 'schedule_slots')
})

test('social turns answer by intent without retrieval or disturbing a pending task', async () => {
  const run = setup(async () => assert.fail('social turns must not retrieve'))
  const prior: AgentRunResult = { ...await run('在吗'), nextConditions: {
    scenario: 'trial', pendingQuestion: '试听预约怎么走流程？', activeQuestion: '试听预约怎么走流程？',
  }, nextClarifyRounds: 3 }
  const outputs = new Set<string>()
  for (const [prompt, reply] of [['早上好', /早上好/], ['谢谢！', /不客气/], ['收到。', /好/], ['在吗？', /在/]] as const) {
    const got = await run(prompt, prior)
    assert.equal(got.answer.kind, 'conversation')
    assert.match(got.finalText, reply)
    assert.deepEqual(got.answer.citations, [])
    assert.deepEqual(got.nextConditions, prior.nextConditions)
    assert.equal(got.nextClarifyRounds, 3)
    outputs.add(got.finalText)
  }
  assert.equal(outputs.size, 4)
})

test('context follows an actual follow-up and clears when the user changes topics', async () => {
  const requests: KnowledgeRetrieveInput[] = []
  const run = setup(async (request) => {
    requests.push(request)
    if (request.scenario === 'trial' && !request.conditions?.format) {
      return { citations: [], missingConditions: ['format'] }
    }
    return { citations: [citation('active-policy')] }
  })

  const trial = await run('上海徐汇校区线下试听怎么预约？')
  assert.equal(trial.nextConditions.campus, '上海徐汇校区')
  await run('那线上呢？', trial)
  assert.equal(requests.at(-1)?.scenario, 'trial')
  assert.equal(requests.at(-1)?.conditions?.format, 'online')
  assert.match(requests.at(-1)!.query, /线下试听怎么预约/)

  await run('退款申请要交哪些材料？', trial)
  assert.equal(requests.at(-1)?.scenario, 'refund')
  assert.equal(requests.at(-1)?.task, 'materials')
  assert.equal(requests.at(-1)?.conditions?.campus, undefined)
  assert.equal(requests.at(-1)?.conditions?.format, undefined)
  assert.doesNotMatch(requests.at(-1)!.query, /试听|徐汇/)

  const pendingTrial = await run('家长有点嫌贵')
  assert.equal(pendingTrial.answer.kind, 'needs_more_info')
  await run('退款申请要交哪些材料？', pendingTrial)
  assert.equal(requests.at(-1)?.query, '退款申请要交哪些材料？')
})

test('refund clarification checks the requested task and the reviewed rule’s required conditions', async () => {
  const requests: KnowledgeRetrieveInput[] = []
  const run = setup(async (request) => {
    requests.push(request)
    return request.conditions?.refundStage === 'after_start'
      ? { citations: [citation('after-start')], evidence: { policy: { status: 'candidates' } } }
      : { citations: [], evidence: { policy: { status: 'missing_conditions', missingConditions: ['refundStage'] } } }
  })

  const task = await run('这笔退款能退多少？')
  assert.equal(requests.at(-1)?.task, 'amount')
  assert.equal(task.answer.kind, 'insufficient')
  assert.deepEqual(task.answer.citations, [])

  const answered = await run('那如果这位学员已经开课呢？', task)
  assert.equal(requests.at(-1)?.task, 'amount')
  assert.equal(requests.at(-1)?.conditions?.refundStage, 'after_start')
  assert.equal(answered.answer.kind, 'answered')
  assert.deepEqual(answered.answer.citations.map(c => c.citationId), ['after-start'])

  const courseTypeFollowUp = analyzeTurn({ prompt: '班型：暑期班', previousConditions: task.nextConditions })
  assert.equal(courseTypeFollowUp.scenario, 'refund')
  assert.equal(courseTypeFollowUp.conditions.courseType, '暑期班')

  const count = requests.length
  const realtime = await run('这笔退款进度到哪一步了？', answered)
  assert.equal(realtime.answer.kind, 'needs_verification')
  assert.equal(requests.length, count)
  assert.match(realtime.answer.conclusion, /实时记录/)
})

test('different evidence outcomes cannot be turned into an authoritative answer by unrelated citations', async () => {
  const unsupported = setup(async () => ({
    citations: [citation('case', 'case')],
    evidence: { policy: { status: 'no_match' } },
  }))
  const result = await unsupported('家长要开发票，需要哪些材料？')
  assert.equal(result.answer.kind, 'insufficient')
  assert.deepEqual(result.answer.citations, [])
  assert.equal(result.answer.confidence, 'low')

  const conflict = setup(async () => ({
    citations: [citation('conflict')],
    evidence: { policy: { status: 'conflict' } },
  }))
  const conflictResult = await conflict('退款需要交什么材料？')
  assert.equal(conflictResult.answer.kind, 'needs_verification')
  assert.deepEqual(conflictResult.answer.citations, [])
  assert.match(conflictResult.answer.conclusion, /口径有冲突/)
})

test('Legacy streams the exact formal excerpt without routing the answer through any model', async () => {
  const calls: string[] = []
  const snippet = '仅在核对付款记录后开票；资料未齐不得承诺开票时间。'
  const source = { ...citation('active'), snippet }
  const agent = createAgentRuntime({
    knowledge: { retrieve: async () => ({ citations: [source], evidence: { policy: { status: 'candidates' } } }),
      preview: async () => ({ status: 'not_found' }) },
    gateway: {
      ...localGateway,
      isRemoteConfigured: () => true,
      completeJson: async <T>() => {
        calls.push('completeJson')
        return { conclusion: '无需核对付款记录。', steps: ['直接承诺开票时间。'], selectedCitationIds: ['active'] } as T
      },
      completeCloudText: async () => { calls.push('completeCloudText'); return null },
      streamText: async () => { calls.push('streamText'); return '直接承诺开票时间。' },
    },
  })
  const chunks: string[] = []
  const result = await agent.run({ viewer: employee, mode: 'ask', prompt: '家长要开发票，需要哪些材料？',
    answerStyle: 'steps', onTrace: () => {}, onDelta: chunk => { chunks.push(chunk) } })
  assert.deepEqual(calls, [])
  assert.equal(result.answer.kind, 'answered')
  assert.equal(result.answer.confidence, 'high')
  assert.deepEqual(result.answer.citations, [source])
  assert.deepEqual(result.answer.steps, [`原文摘录｜${snippet}`])
  assert.equal(result.finalText, `${result.answer.conclusion}\n\n1. 原文摘录｜${snippet}`)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), result.finalText)
})

test('personal style affects presentation while trace and evidence use the same decision', async () => {
  const traces: KnowledgeDecisionTrace[] = []
  const composed: KnowledgeDecisionTrace[] = []
  const agent = createAgentRuntime({
    knowledge: {
      retrieve: async () => ({
        citations: [citation('fact', 'fact')],
        evidence: { fact: { status: 'candidates' } },
      }),
      preview: async () => ({ status: 'not_found' }),
    },
    gateway: localGateway,
  })
  const ask = (answerStyle: 'brief' | 'steps') => agent.run({
    viewer: employee,
    mode: 'ask',
    prompt: '教具借还登记',
    answerStyle,
    onTrace: (phase, event) => {
      if (!event) return
      if (phase === 'composing') composed.push(event)
      else traces.push(event)
    },
    onDelta: () => {},
  })
  const brief = await ask('brief')
  const steps = await ask('steps')
  assert.equal(brief.answer.kind, 'answered')
  assert.equal(brief.answer.confidence, steps.answer.confidence)
  assert.deepEqual(brief.answer.citations, steps.answer.citations)
  assert.doesNotMatch(brief.finalText, /^1\./m)
  assert.match(steps.finalText, /^1\./m)
  assert.equal(composed.length, 2)
  assert.deepEqual(composed[0]?.references, composed[1]?.references)
  assert.deepEqual(traces.map(event => ({
    scenario: event.scenario, candidateCount: event.candidateCount, citations: event.citations,
  })), [
    { scenario: 'inventory', candidateCount: 1, citations: [{ citationId: 'fact', version: '2' }] },
    { scenario: 'inventory', candidateCount: 1, citations: [{ citationId: 'fact', version: '2' }] },
  ])
})

test('realtime records use only an explicit identifier and a trusted viewer through the injected port', async () => {
  const lookups: Array<{ kind: string; recordId: string; userId: string }> = []
  const knowledge: KnowledgePort = {
    retrieve: async () => { throw new Error('realtime queries must not use the static knowledge base') },
    preview: async () => ({ status: 'not_found' }),
  }
  const agent = createAgentRuntime({
    knowledge,
    businessRecords: {
      lookup: async ({ kind, recordId, viewer }) => {
        lookups.push({ kind, recordId, userId: viewer.userId })
        return viewer.userId === employee.userId && recordId === 'RF-20261203'
          ? { status: 'found', record: { kind: 'refund_status', state: 'under_review' } }
          : { status: 'forbidden' }
      },
    },
    gateway: localGateway,
  })
  const ask = (prompt: string, previous?: AgentRunResult) => agent.run({
    viewer: employee,
    mode: 'ask',
    prompt,
    previousConditions: previous?.nextConditions,
    onTrace: () => {},
    onDelta: () => {},
  })

  const needsRecord = await ask('这笔退款进度现在到哪一步了？')
  assert.equal(needsRecord.answer.kind, 'needs_verification')
  assert.deepEqual(lookups, [])

  const authorized = await ask('退款单号 RF-20261203', needsRecord)
  assert.equal(authorized.answer.kind, 'answered')
  assert.match(authorized.answer.conclusion, /审核中/)
  assert.deepEqual(authorized.answer.citations, [])
  assert.equal(authorized.answer.pendingLeaderConfirm, false)
  assert.deepEqual(lookups, [{ kind: 'refund_status', recordId: 'RF-20261203', userId: employee.userId }])

  const ambiguous = await ask('退款单号 RF-20261203 和退款单号 RF-0000，退款进度如何？')
  assert.equal(ambiguous.answer.kind, 'needs_verification')
  assert.equal(lookups.length, 1)

  const denied = await ask('退款单号 RF-0000，这笔退款到哪一步了？')
  assert.equal(denied.answer.kind, 'needs_verification')
  assert.doesNotMatch(denied.answer.conclusion, /审核中|RF-0000/)
})
