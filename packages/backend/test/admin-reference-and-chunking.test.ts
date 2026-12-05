import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AnswerReferenceItem, KnowledgeDecisionTrace, RunSnapshot } from '@leader/shared'
import type { ModelGateway } from '../src/agent/model-config.js'
import { startWorkbenchServer } from '../src/app.js'
import { resolveSeedAccounts } from '../src/auth/index.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'
import { prepareUiFixture } from './ui-fixture.js'

interface OverviewCard {
  id: string
  card_type: string
  title: string
  statement: string
  relations?: Array<{ relation_type: string; target_id: string }>
  tags?: { category?: string; topics?: string[]; visibility?: string }
}

test('long fact chunks via shared tags, sends structured refs to LLM, and exposes admin trace without private leaks', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'leader-chunk-ref-'))
  const fixture = await prepareUiFixture(temp)
  const prevSync = process.env.WORKBENCH_BRAIN_SYNC_MODE
  process.env.WORKBENCH_BRAIN_SYNC_MODE = 'rule'
  t.after(() => {
    if (prevSync === undefined) delete process.env.WORKBENCH_BRAIN_SYNC_MODE
    else process.env.WORKBENCH_BRAIN_SYNC_MODE = prevSync
  })

  const cloudCalls: Array<{ systemPrompt: string; userPrompt: string }> = []
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    canUseLocalModel: () => false,
    getCatalog: () => ({
      defaultModelId: 'remote-test-model',
      models: [{ id: 'remote-test-model', label: 'Remote Test Model' }],
    }),
    completeJson: async () => null,
    completeCloudText: async params => {
      cloudCalls.push({ systemPrompt: params.systemPrompt, userPrompt: params.userPrompt })
      return '开课前办理退费需先核对原始缴费凭证并按原支付方式申请退回，具体以已签署书面协议为准。'
    },
    streamText: async () => null,
  }

  const srv = await startWorkbenchServer({
    port: 0,
    dbPath: fixture.dbPath,
    knowledgeDbPath: fixture.knowledgeDbPath,
    brain: createBrainBridge({ enabled: true, brainDir: fixture.brainDir }),
    gateway,
  })
  t.after(async () => { await srv.close(); await rm(temp, { recursive: true, force: true }) })

  async function call<T = Record<string, unknown>>(path: string, cookie = '', method = 'GET', data?: unknown) {
    const res = await fetch(srv.baseUrl + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    })
    const raw = await res.text()
    return {
      status: res.status,
      raw,
      data: (res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null) as T,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
    }
  }
  async function login(role: 'employee' | 'admin') {
    const seed = resolveSeedAccounts().find(x => x.role === role)!
    const res = await call('/api/auth/login', '', 'POST', { username: seed.username, password: seed.password })
    assert.equal(res.status, 200)
    return res.cookie!
  }
  const [admin, employee] = await Promise.all([login('admin'), login('employee')])

  const longFactBody = [
    '在正式开课前核对退费条件与缴费凭证时，顾问应先核对学员报名订单号、原始付款渠道以及到账凭据，确认未发生线下物料领用或正式首课签到后，再按原支付方式登记退费申请并提示家长以已签署书面协议约定为准，严禁私自承诺口头补贴或额外赠课。同时在系统内保留原始缴费截图、时间节点与顾问签字说明，确保财务复核与教务销课流程能够逐项对应而不遗漏任何前置凭证细节。',
    '当班主任办理跨班型转班或阶段延学交接时，应同步核验历史沟通记录、已发放教材明细与剩余服务期限，并在内部交接单补全家长最新诉求与特殊注意事项，避免新接手同事重复询问已经确认过的基础报名信息，确保跨岗位协同口径前后统一。若涉及教材拆封或跨期价格差异，须在书面确认单中列明实际已消耗课时与结转余额明细后再提交审批。',
    '针对试听课后暂缓报名的跟进记录事实，顾问需记录家长真实顾虑点、孩子当前薄弱环节以及约定二次联系时间，严禁虚构名额紧张或虚假限时涨价口径，所有公开对外承诺都必须能在公司现行有效价格表与书面条款中找到依据。',
    '在分阶段学情回访与续费沟通事实核验中，教学组与顾问团队须共同核对阶段测评报告、出勤率明细与家长历史反馈记录，提前标注敏感争议事项与已完成兑现的服务清单，避免因为信息断层引起误解或重复沟通消耗家长信任。',
  ].join('\n\n')
  assert.ok(longFactBody.length > 500)

  const uploaded = await call('/api/admin/materials', admin, 'POST', {
    name: '退费与转班实务事实.txt',
    kind: 'kb_fact',
    deferSync: false,
    content: longFactBody,
  })
  assert.equal(uploaded.status, 201, uploaded.raw)

  const overview = await call<{ cards: OverviewCard[] }>('/api/admin/brain', admin)
  assert.equal(overview.status, 200, overview.raw)
  const docTag = '文档·退费与转班实务事实'
  const factChunks = overview.data.cards.filter(card =>
    card.tags?.category === '业务事实' && card.tags?.topics?.includes(docTag),
  )
  assert.ok(factChunks.length >= 2, `Expected >= 2 fact chunks, got ${factChunks.length}`)
  for (const chunk of factChunks) {
    assert.ok(chunk.statement.length <= 120, `Chunk statement too long: ${chunk.statement.length}`)
    assert.equal(chunk.tags?.visibility, 'public')
    assert.ok((chunk.relations ?? []).some(rel => rel.relation_type === 'EXEMPLIFIES'))
  }
  assert.doesNotMatch(overview.raw, /雪豹暗号/)

  assert.equal((await call('/api/conversations', admin, 'POST', { id: 'adm-ref-1' })).status, 201)
  const sent = await call<{ runId: string }>('/api/conversations/adm-ref-1/messages', admin, 'POST', {
    requestId: 'adm-ref-req-1',
    content: '客户在正式开课前提供了缴费凭证申请全额退费，顾问怎么按原支付方式核对办理？',
    modelId: 'remote-test-model',
  })
  assert.equal(sent.status, 202, sent.raw)
  await srv.app.runService.waitForIdle()

  assert.ok(cloudCalls.length >= 1, 'Expected remote gateway completeCloudText to be called')
  const promptCall = cloudCalls.find(c => {
    try {
      const parsed = JSON.parse(c.userPrompt) as { references?: unknown[] }
      return Array.isArray(parsed.references)
    } catch { return false }
  })
  assert.ok(promptCall, 'Expected structured JSON prompt with references array')
  assert.doesNotMatch(promptCall.userPrompt, /雪豹暗号/)
  const promptPayload = JSON.parse(promptCall.userPrompt) as {
    references: Array<{ title: string; tags: string[]; summary: string; points?: string[] }>
  }
  assert.ok(promptPayload.references.length >= 1)
  for (const ref of promptPayload.references) {
    assert.equal(typeof ref.title, 'string')
    assert.ok(Array.isArray(ref.tags))
    assert.equal(typeof ref.summary, 'string')
    assert.ok(ref.summary.length <= 120)
    assert.ok((ref.points ?? []).every(p => typeof p === 'string' && p.length <= 140))
  }

  const adminRun = await call<RunSnapshot>(`/api/runs/${sent.data.runId}`, admin)
  assert.equal(adminRun.status, 200)
  assert.equal(adminRun.data.status, 'completed')
  const composing = adminRun.data.trace.find(s => s.phase === 'composing')
  const traceRefs = (composing?.knowledge as KnowledgeDecisionTrace | undefined)?.references as AnswerReferenceItem[] | undefined
  assert.ok(Array.isArray(traceRefs) && traceRefs.length >= 1, 'Admin run trace should include composing references')
  for (const item of traceRefs!) {
    assert.ok(['policy', 'fact', 'case', 'judgment', 'framework', 'style'].includes(item.kind))
    assert.ok(['knowledge', 'brain', 'interview'].includes(item.source))
    assert.ok(Array.isArray(item.tags))
    assert.ok(Array.isArray(item.points))
    assert.ok(item.summary.length <= 120)
  }
  assert.doesNotMatch(adminRun.raw, /雪豹暗号/)

  assert.equal((await call('/api/conversations', employee, 'POST', { id: 'emp-ref-1' })).status, 201)
  const empSent = await call<{ runId: string }>('/api/conversations/emp-ref-1/messages', employee, 'POST', {
    requestId: 'emp-ref-req-1',
    content: '客户在正式开课前提供了缴费凭证申请全额退费，顾问怎么按原支付方式核对办理？',
    modelId: 'remote-test-model',
  })
  assert.equal(empSent.status, 202, empSent.raw)
  await srv.app.runService.waitForIdle()
  const empRun = await call<RunSnapshot>(`/api/runs/${empSent.data.runId}`, employee)
  assert.equal(empRun.status, 200)
  assert.deepEqual(empRun.data.trace, [])
  assert.doesNotMatch(empRun.raw, /雪豹暗号/)
})
