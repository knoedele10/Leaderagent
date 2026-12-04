import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import type { CitationDetail, ModelCatalogResponse, TracePhase } from '@leader/shared'
import { createAgentRuntime, type ModelGateway } from '../src/agent/index.js'
import { MAX_CLARIFY_ROUNDS } from '../src/agent/ask-pipeline.js'
import {
  LOCAL_FALLBACK_MODEL_ID,
  createModelGateway,
  createThinkTagStreamFilter,
  extractJsonObject,
} from '../src/agent/model-gateway.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'
import { createKnowledgeServicePort } from '../src/knowledge-adapter/service-bridge.js'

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

  // Turn 1: asks about trial booking without campus/format
  const traces1: TracePhase[] = []
  const chunks1: string[] = []
  const turn1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '试听课预约怎么走流程？',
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
  assert.ok(turn1.answer.steps.length >= 1)
  assert.equal(turn1.answer.confidence, 'low')
  assert.equal(turn1.answer.kind, 'needs_more_info')
  assert.deepEqual(turn1.answer.citations, [])

  // Rounds 3 & 5 (previousClarifyRounds = 2 / 4) still continue clarifying before hitting the 5-round limit
  const turnRound3 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '还是试听课预约怎么弄',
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
    prompt: '试听课预约怎么走流程？',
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

  // Hard cap: when already clarified 5 rounds without providing missing condition, stop asking clarifications
  const turnCapped = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '还是试听课预约怎么弄',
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

test('ChatAgent T09 + Role Isolation: conflicting promo cases refuse commitment and isolate private trace from employees', async () => {
  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: createFakeLocalGateway(),
  })

  const empResult = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '老家长想多要两节赠课，我能先口头答应吗？',
    onTrace: () => {},
    onDelta: () => {},
  })

  assert.equal(empResult.answer.confidence, 'low')
  assert.equal(empResult.answer.pendingLeaderConfirm, true)
  assert.ok(empResult.answer.riskFlags.includes('external_commitment'))
  assert.equal(empResult.answer.leaderTrace, undefined)
  assert.ok(empResult.answer.citations.every((c) => c.visibility === 'public'))
  assert.match(empResult.answer.conclusion, /严禁|不得|不要/)

  const leaderResult = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-lead', role: 'leader' },
    prompt: '老家长想多要两节赠课，顾问能先答应吗？',
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.ok(leaderResult.answer.leaderTrace)
  assert.ok(leaderResult.answer.leaderTrace.privateItems.some((p) => p.citationId === 'mock-judgment-private-002'))
  assert.ok(leaderResult.answer.citations.every((c) => c.visibility === 'public'))
})

test('ChatAgent Two-Step LLM Gateway verifies citationIds against retrieved pool and preserves true streaming', async () => {
  let step1SystemSawPrompt = false
  const remoteGateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: (): ModelCatalogResponse => ({
      models: [{ id: 'mock-deepseek', label: 'DeepSeek Mock', supportsImage: false }],
      defaultModelId: 'mock-deepseek',
    }),
    completeJson: async <T>(params: { systemPrompt: string; userPrompt: string }) => {
      step1SystemSawPrompt = params.systemPrompt.includes('Step 1')
      return {
        conclusion: '已确认交付优先级规则：已书面承诺客户履约优先。',
        steps: ['优先保障已书面承诺交付的客户节点', '内部探索需求顺延一周复议'],
        confidence: 'high',
        // Deliberately inject private/hallucinated IDs alongside valid public ID
        selectedCitationIds: ['mock-policy-001', 'mock-judgment-private-001', 'hallucinated-999'],
        riskFlags: [],
      } as T
    },
    streamText: async (params) => {
      await params.onDelta('先保已书面承诺的客户，')
      await params.onDelta('内部需求顺延排期。')
      return '先保已书面承诺的客户，内部需求顺延排期。'
    },
  }

  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: remoteGateway,
  })

  const deltas: string[] = []
  const result = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '重点客户交付和内部需求资源冲突怎么排期？',
    onTrace: () => {},
    onDelta: (chunk) => {
      deltas.push(chunk)
    },
  })

  assert.equal(step1SystemSawPrompt, true)
  assert.deepEqual(deltas, ['先保已书面承诺的客户，', '内部需求顺延排期。'])
  assert.equal(result.finalText, '先保已书面承诺的客户，内部需求顺延排期。')
  assert.deepEqual(
    result.answer.citations.map((c) => c.citationId),
    ['mock-policy-001'],
  )
  assert.equal(result.answer.leaderTrace, undefined)
})

test('service-bridge maps KnowledgeService-compatible duck type cleanly and strips private items for non-leaders', async () => {
  const pubItem: CitationDetail = {
    citationId: 'svc-doc-1',
    kind: 'policy',
    title: '公开规范',
    snippet: '公开摘要',
    visibility: 'public',
    content: '公开正文',
  }
  const privItem: CitationDetail = {
    citationId: 'svc-mem-priv',
    kind: 'judgment',
    title: '私密判断',
    snippet: '私密摘要',
    visibility: 'private',
    content: '私密正文',
  }

  const bridge = createKnowledgeServicePort({
    retrieve() {
      return {
        documents: [
          { citationId: pubItem.citationId, kind: pubItem.kind, title: pubItem.title, visibility: 'public' },
        ],
        memories: [
          { citationId: privItem.citationId, kind: privItem.kind, title: privItem.title, visibility: 'private' },
        ],
        matchStatus: 'candidates',
      }
    },
    preview(_viewer, citationId) {
      if (citationId === privItem.citationId) return { status: 'ok', detail: privItem }
      if (citationId === pubItem.citationId) return { status: 'ok', detail: pubItem }
      return { status: 'not_found' }
    },
  })

  const empRes = await bridge.retrieve({ viewer: { userId: 'u1', role: 'employee' }, query: '规范' })
  assert.equal(empRes.citations.length, 1)
  assert.equal(empRes.leaderTrace, undefined)

  const empPreview = await bridge.preview({ userId: 'u1', role: 'employee' }, privItem.citationId)
  assert.deepEqual(empPreview, { status: 'forbidden' })

  const leaderRes = await bridge.retrieve({ viewer: { userId: 'u2', role: 'leader' }, query: '规范' })
  assert.equal(leaderRes.leaderTrace?.privateItems.length, 1)
})

test('local keyless Ollama gateway discovers models cleanly, strips <think> tags, and respects local-leader-twin override', async () => {
  const thinkFiltered = extractJsonObject<{ ok: boolean }>('<think>\n先思考一下\n</think>\n```json\n{"ok": true}\n```')
  assert.deepEqual(thinkFiltered, { ok: true })

  const filter = createThinkTagStreamFilter()
  const out = [
    filter.push('<thi'),
    filter.push('nk>隐藏推理过程</th'),
    filter.push('ink>\n正式回复：'),
    filter.push('第一句。'),
    filter.flush(),
  ].join('')
  assert.equal(out, '正式回复：第一句。')

  // Spin up fake local Ollama server on 127.0.0.1
  let sawNoThink = false
  const fakeOllama = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [{ id: 'qwen2.5:7b' }, { id: 'qwen3:4b' }, { id: 'qwen2.5vl:7b' }, { id: 'bge-m3:latest' }],
        }),
      )
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean
        messages?: Array<{ role: string; content: string }>
      }
      if (body.messages?.[0]?.content.includes('/no_think')) {
        sawNoThink = true
      }
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '<think>内部思考</think>{"conclusion":"按制度先核对","steps":["先查交接记录"],"confidence":"high","selectedCitationIds":["mock-policy-handover-enroll"],"riskFlags":[]}',
                },
              },
            ],
          }),
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"<think>不该输出</think>按规范，"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"交接先看清单。"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => fakeOllama.listen(0, '127.0.0.1', resolve))
  const addr = fakeOllama.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  try {
    const gateway = createModelGateway({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      modelId: 'qwen3:4b',
    })
    assert.equal(gateway.isRemoteConfigured(), true)

    const catalog = await gateway.getCatalog()
    assert.equal(catalog.defaultModelId, 'qwen3:4b')
    assert.equal(catalog.models.some((m) => m.id === 'bge-m3:latest'), false)
    assert.equal(catalog.models.find((m) => m.id === 'qwen2.5vl:7b')?.supportsImage, true)
    assert.equal(catalog.models[catalog.models.length - 1]?.id, LOCAL_FALLBACK_MODEL_ID)

    const agent = createAgentRuntime({
      knowledge: createMockKnowledgePort(),
      gateway,
    })

    const deltas: string[] = []
    const remoteRun = await agent.run({
      mode: 'ask',
      viewer: { userId: 'u1', role: 'employee' },
      prompt: '交接班有什么规范？',
      modelId: 'qwen3:4b',
      onTrace: () => {},
      onDelta: (chunk) => {
        deltas.push(chunk)
      },
    })
    assert.equal(sawNoThink, true)
    assert.equal(deltas.join(''), '按规范，交接先看清单。')
    assert.equal(remoteRun.finalText, '按规范，交接先看清单。')

    // Explicitly choosing local-leader-twin bypasses remote Ollama
    let remoteCalled = false
    const guardGateway: ModelGateway = {
      isRemoteConfigured: () => true,
      getCatalog: () => catalog,
      completeJson: async () => {
        remoteCalled = true
        return null
      },
      streamText: async () => {
        remoteCalled = true
        return null
      },
    }
    const localOnlyAgent = createAgentRuntime({ knowledge: createMockKnowledgePort(), gateway: guardGateway })
    await localOnlyAgent.run({
      mode: 'ask',
      viewer: { userId: 'u1', role: 'employee' },
      prompt: '交接班有什么规范？',
      modelId: LOCAL_FALLBACK_MODEL_ID,
      onTrace: () => {},
      onDelta: () => {},
    })
    assert.equal(remoteCalled, false)
  } finally {
    await new Promise<void>((resolve) => fakeOllama.close(() => resolve()))
  }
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

  // 3. Multi-round (>2) progressive clarification preserves intermediate turns until final condition lands
  const m1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '试听课预约和改期怎么办理？',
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
    prompt: '我想先确认下是归顾问还是教务审核',
    previousConditions: m1.nextConditions,
    previousClarifyRounds: m1.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m2.nextClarifyRounds, 2)
  assert.match(m2.nextConditions.pendingQuestion ?? '', /试听课预约和改期怎么办理/)
  assert.match(m2.nextConditions.pendingQuestion ?? '', /顾问还是教务审核/)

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
    prompt: '到店线下试听',
    previousConditions: m3.nextConditions,
    previousClarifyRounds: m3.nextClarifyRounds,
    onTrace: () => {},
    onDelta: () => {},
  })
  assert.equal(m4.nextClarifyRounds, 0)
  assert.equal(m4.nextConditions.pendingQuestion, undefined)
  assert.equal(m4.nextConditions.campus, '上海徐汇校区')
  assert.equal(m4.nextConditions.format, 'offline')
  assert.equal(m4.answer.clarifications, undefined)
  assert.ok(m4.answer.citations.some((c) => c.citationId === 'mock-policy-trial-sh-offline'))
  assert.equal(m4.answer.confidence, 'high')

  // 4. Out-of-KB question returns empty citations (no fake fallback) and enters clarification up to 5 rounds
  const out1 = await agent.run({
    mode: 'ask',
    viewer: { userId: 'u-emp', role: 'employee' },
    prompt: '暑期集训营学员中途请假一周怎么折算课时？',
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
