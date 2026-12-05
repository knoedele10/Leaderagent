import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CitationItem } from '@leader/shared'
import { createAgentRuntime, type ModelGateway } from '../src/agent/index.js'
import { generateGroundedModelReply } from '../src/agent/model-reply.js'
import { createBrainBridge, type BrainCard, type BrainQuery } from '../src/brain-bridge/index.js'

const emptyBrain: BrainQuery = {
  match_mode: 'none', recommended_confidence: 'low', matched_cards: [],
  matched_skills: [], private_cards: [], kb_citation_ids: [],
  detected_risks: [], guardrail_alerts: [], provisional_references: [],
}

const run = { mode: 'ask', viewer: { userId: 'emp-1', role: 'employee' }, onTrace() {}, onDelta() {} } as const

test('short price objection triggers direct talk-track reply via LLM, never fixed format or Tai Chi clarification', async () => {
  const seen: string[] = []
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      seen.push(params.userPrompt)
      return '对方嫌贵可以先按两种情况回：\n“预算压力：我们这套包含课后一对一纠音和长期打卡带学，可以先来试听感受值不值。”'
    },
    async streamText() { return null },
  }

  for (const useBrain of [true, false]) {
    const agent = createAgentRuntime({
      gateway,
      knowledge: {
        async retrieve() {
          return {
            citations: [],
            missingConditions: ['format'],
            evidence: { case: { status: 'missing_conditions', missingConditions: ['format'] } },
          }
        },
        async preview() { return { status: 'not_found' } },
      },
      brain: useBrain ? { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: emptyBrain } } } : undefined,
    })
    const reply = await agent.run({ ...run, modelId: 'deepseek-flash', prompt: '这里有人觉得有点贵' })
    assert.equal(reply.answer.kind, 'answered')
    assert.deepEqual(reply.answer.steps, [])
    assert.doesNotMatch(reply.finalText, /线上还是线下|先别急着拍板|你是 A 还是 B/)
    assert.ok(!reply.answer.clarifications?.some(c => c.id.startsWith('clarify-format')))
    assert.match(reply.finalText, /预算|试听/)
  }
  assert.equal(seen.length, 2)
})

test('high-risk and realtime queries go to selected LLM with public refs only and zero private leaks', async () => {
  const outbound: string[] = []
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      outbound.push(`${params.systemPrompt}\n${params.userPrompt}`)
      return '退款需要先看学员目前是否已开课，目前知识库里公开的规则显示已开课与未开课核算方式不同；具体单据请在系统核实后再给家长准确答复。'
    },
    async streamText() { return null },
  }

  const publicDoc: CitationItem = {
    citationId: 'doc:pub-refund:v1:p1', kind: 'policy', visibility: 'public',
    title: '退费说明', snippet: '未开课前退费须按书面申请核对。',
  }
  const privateDoc: CitationItem = {
    citationId: 'doc:priv-secret:v1:p1', kind: 'policy', visibility: 'private',
    title: '内部高管底线', snippet: 'SECRET_INTERNAL_BOTTOMLINE_NEVER_LEAK',
  }
  const publicCard: BrainCard = {
    id: 'RULE-PUB', card_type: 'policy_rule', title: publicDoc.title,
    statement: publicDoc.snippet!, kb_citation_ids: [publicDoc.citationId],
    tags: { visibility: 'public', risks: ['money', 'irreversible'] },
  }
  const privateCard: BrainCard = {
    id: 'RULE-PRIV', card_type: 'policy_rule', title: privateDoc.title,
    statement: privateDoc.snippet!, kb_citation_ids: [privateDoc.citationId],
    tags: { visibility: 'private', risks: ['money'] },
  }

  for (const prompt of ['退款问题', '我可以承诺保过吗？', '帮我看下王小二昨天缴费到账没']) {
    const agent = createAgentRuntime({
      gateway,
      knowledge: {
        async retrieve() { return { citations: [publicDoc, privateDoc], missingConditions: ['refundStage'] } },
        async resolveForAnswer(_v, id) { return id === publicDoc.citationId ? publicDoc : null },
        async preview() { return { status: 'not_found' } },
      },
      brain: {
        ...createBrainBridge({ enabled: true }),
        async query() {
          return {
            ok: true,
            value: {
              ...emptyBrain,
              match_mode: 'direct',
              recommended_confidence: 'low',
              matched_cards: [publicCard, privateCard],
              private_cards: [privateCard],
              detected_risks: ['money'],
              missing_conditions: ['refundStage'],
            },
          }
        },
      },
    })
    const reply = await agent.run({ ...run, modelId: 'deepseek-flash', prompt })
    assert.equal(reply.answer.kind, 'answered')
    assert.equal(reply.answer.pendingLeaderConfirm, false)
    assert.doesNotMatch(reply.finalText, /不要代为承诺|把具体诉求.*整理清楚|SECRET_INTERNAL_BOTTOMLINE_NEVER_LEAK/)
  }

  assert.equal(outbound.length, 3)
  assert.ok(outbound.every(text => !text.includes('SECRET_INTERNAL_BOTTOMLINE_NEVER_LEAK')))
})

test('offline local-leader-twin fallback still never emits fixed format or campus prompts', async () => {
  const gateway: ModelGateway = {
    isRemoteConfigured: () => false,
    getCatalog: () => ({ models: [], defaultModelId: 'local-leader-twin' }),
    async completeJson() { return null },
    async streamText() { return null },
  }
  const agent = createAgentRuntime({
    gateway,
    knowledge: {
      async retrieve() { return { citations: [], missingConditions: ['format', 'campus'] } },
      async preview() { return { status: 'not_found' } },
    },
    brain: { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: emptyBrain } } },
  })
  const reply = await agent.run({ ...run, prompt: '这里有人觉得有点贵' })
  assert.doesNotMatch(reply.finalText, /线上还是线下|哪个校区|先别急着拍板/)
})

test('fact chat transcripts and redaction placeholders never hijack vague price objections into raw excerpts', async () => {
  let modelCalls = 0
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      modelCalls++
      const payload = JSON.parse(params.userPrompt)
      assert.doesNotMatch(JSON.stringify(payload.references), /一样|已隐去/)
      return '可以先回：“理解您对价格的考虑，咱们把五维服务和课后答疑一起算进去，您先带孩子来感受一节再定。”'
    },
    async streamText() { return null },
  }
  const factDocs: CitationItem[] = [
    { citationId: 'doc:pyq:v1:p3', kind: 'fact', visibility: 'public', title: '朋友圈培训 · 聊天截图转录',
      snippet: '对，但是我看大家发的又有点一样，又有点不一样。' },
    { citationId: 'doc:base:v1:p11', kind: 'fact', visibility: 'public', title: '基础资料 · 聊天截图转录',
      snippet: '【前部聊天里有一段名单，姓名已隐去。】' },
  ]
  for (const useBrain of [true, false]) {
    const agent = createAgentRuntime({
      gateway,
      knowledge: {
        async retrieve() { return { citations: factDocs } },
        async resolveForAnswer(_v, id) { return factDocs.find(c => c.citationId === id) ?? null },
        async preview() { return { status: 'not_found' } },
      },
      brain: useBrain ? { ...createBrainBridge({ enabled: true }), async query() { return { ok: true, value: emptyBrain } } } : undefined,
    })
    const reply = await agent.run({ ...run, modelId: 'deepseek-flash', prompt: '这里有人觉得有点贵' })
    assert.equal(reply.answer.kind, 'answered')
    assert.deepEqual(reply.answer.steps, [])
    assert.doesNotMatch(reply.finalText, /一样|已隐去|线上还是线下/)
  }
  assert.equal(modelCalls, 2)
})

test('generateGroundedModelReply allows ordinary 内部原则 prose while blocking internal markers and 领导内部原则', async () => {
  let replyText = '按内部原则先核对条款和排期承诺，避免临时掉单。'
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText() { return replyText },
    async streamText() { return null },
  }
  const baseRun = { gateway, modelId: 'deepseek-flash', historyTurns: [] }
  const ok = await generateGroundedModelReply(baseRun, { query: '背后有哪些内部经验判断？', references: [] })
  assert.equal(ok.value, replyText)

  for (const blocked of ['请参考领导内部原则决定。', '该条来自 SELF-ARCH-01 的规则。']) {
    replyText = blocked
    const rejected = await generateGroundedModelReply(baseRun, { query: '背后有哪些内部经验判断？', references: [] })
    assert.equal(rejected.value, undefined)
    assert.equal(rejected.reason, 'gate_rejected')
  }
})

test('case hit answers as talk-track without dumping steps and 7-turn follow-up never loops Tai Chi', async () => {
  const payloads: Array<{ question: string; history?: Array<{ role: string; content: string }>; mode?: string; references: unknown[] }> = []
  const caseCit: CitationItem = {
    citationId: 'document:case-price:v1:p1',
    kind: 'case',
    visibility: 'public',
    title: '线下未报名成功 · 聊天截图转录',
    snippet: '1. 介绍课程形式、学习社群，并提示现金支付限制。',
  }
  const caseCard: BrainCard = {
    id: 'CASE-PRICE-01',
    card_type: 'case_summary',
    title: caseCit.title,
    statement: '介绍课程形式、学习社群，并提示现金支付限制。',
    steps: ['介绍课程形式、上课安排、学习社群及课后练习批改答疑，并提示现金支付限制。'],
    kb_citation_ids: [caseCit.citationId],
    tags: { visibility: 'public' },
    match_score: { hop: 0, cosine: 0.72, literal: 2, archetype: 0, semantic: 4, total: 8 },
  }
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-flash', label: 'DeepSeek', supportsImage: false }], defaultModelId: 'deepseek-flash' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      const p = JSON.parse(params.userPrompt)
      payloads.push(p)
      if (p.question.includes('比如说')) return '比如说对方回“太贵了”，你可以接：“理解，先不急着定，我发您节选片段您和孩子先看节奏适不适合？”'
      if (p.question.includes('怎么开头')) return '开场可以直接发：“王家长您好，咱们先把课程里带学和课后纠音这部分算进来，其实很多家庭一开始也觉得单看总价不低……”'
      if (p.question.includes('探一下态度')) return '想探态度可以轻问：“您这边现在最拿不准的，是预算安排还是不确定孩子能不能坚持？”'
      if (p.question.includes('情绪')) return '别硬顶条款，先共情再落回话术：“您别急，费用这块我先把包含的服务给您对清楚，合不合适咱们试听完再决定。”'
      if (p.question.includes('怎么说') || p.question.includes('话术')) return '“您担心的费用问题我特别理解，咱们把配套的一对一纠音和作业批改算进去后性价比很高，可以先约一节试听看看值不值。”'
      return '对方觉得太贵可以先共情，再把服务价值拉出来说：“理解您比价，我们课后还有专项纠音和学习群跟进，先试听看效果最直观。”'
    },
    async streamText() { return null },
  }
  const agent = createAgentRuntime({
    gateway,
    knowledge: {
      async retrieve() { return { citations: [caseCit] } },
      async resolveForAnswer(_v, id) { return id === caseCit.citationId ? caseCit : null },
      async preview() { return { status: 'not_found' } },
    },
    brain: {
      ...createBrainBridge({ enabled: true }),
      async query({ query }) {
        const useCase = query.includes('太贵')
        return {
          ok: true,
          value: {
            ...emptyBrain,
            match_mode: useCase ? 'analogical' : 'none',
            recommended_confidence: useCase ? 'medium' : 'low',
            matched_cards: useCase ? [caseCard] : [],
            kb_citation_ids: useCase ? [caseCit.citationId] : [],
          },
        }
      },
    },
  })

  const turns = ['这里有人觉得太贵', '比如说', '对，我该怎么开头', '探一下态度', '我怕一开口对方就有情绪', '你教我怎么说', '话术']
  const historyTurns: Array<{ role: 'asker' | 'twin'; content: string }> = []
  let previousConditions: Record<string, string | undefined> | undefined
  let previousClarifyRounds = 0
  for (const [idx, prompt] of turns.entries()) {
    const res = await agent.run({
      ...run,
      modelId: 'deepseek-flash',
      prompt,
      historyTurns: [...historyTurns],
      previousConditions,
      previousClarifyRounds,
    })
    assert.equal(res.answer.kind, 'answered', `turn ${idx + 1} (${prompt}) should not loop into clarification`)
    assert.deepEqual(res.answer.steps, [])
    assert.doesNotMatch(res.finalText, /现金支付限制|先别急.*你是|可以参考这类案例/)
    if (idx === 0) {
      assert.equal(res.answer.citations[0]?.citationId, caseCit.citationId)
      assert.equal(res.answer.citations[0]?.snippet, undefined)
    }
    historyTurns.push({ role: 'asker', content: prompt }, { role: 'twin', content: res.finalText })
    previousConditions = res.nextConditions
    previousClarifyRounds = res.nextClarifyRounds
  }
  assert.equal(payloads.length, 7)
  assert.equal(payloads[0]?.mode, 'talk_track')
  assert.ok((payloads.at(-1)?.history?.length ?? 0) >= 6)
})
