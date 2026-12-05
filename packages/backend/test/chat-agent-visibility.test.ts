import assert from 'node:assert/strict'
import test from 'node:test'
import type { CitationDetail } from '@leader/shared'
import { createAgentRuntime, LOCAL_FALLBACK_MODEL_ID } from '../src/agent/index.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'
import { createKnowledgeServicePort } from '../src/knowledge-adapter/service-bridge.js'

test('ChatAgent T09 + Role Isolation: conflicting promo cases refuse commitment and isolate private trace from employees', async () => {
  const agent = createAgentRuntime({
    knowledge: createMockKnowledgePort(),
    gateway: {
      isRemoteConfigured: () => false,
      getCatalog: () => ({ models: [], defaultModelId: LOCAL_FALLBACK_MODEL_ID }),
      completeJson: async () => null,
      streamText: async () => null,
    },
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
