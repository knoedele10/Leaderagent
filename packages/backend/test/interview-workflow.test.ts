import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type {
  ConfirmInterviewSummaryResponse,
  ConversationDetail,
  RunSnapshot,
  SendMessageResponse,
  SummarizeInterviewResponse,
} from '@leader/shared'
import type { ModelGateway } from '../src/agent/index.js'
import { startWorkbenchServer } from '../src/app.js'
import { createBrainBridge } from '../src/brain-bridge/index.js'

const pythonDir = fileURLToPath(new URL('../python/', import.meta.url))

async function login(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

async function waitRun(baseUrl: string, cookie: string, runId: string): Promise<RunSnapshot> {
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${baseUrl}/api/runs/${runId}`, { headers: { Cookie: cookie } })
    assert.equal(res.status, 200)
    const snap = (await res.json()) as RunSnapshot
    if (snap.status !== 'running') return snap
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Run ${runId} timed out`)
}

function seedBaselineBrain(brainDir: string): void {
  const script = `
from pathlib import Path
from analysis_agent.brain_projection import refresh_brain
from analysis_agent.brain_store import BrainStore
from analysis_agent.models import BrainCard, CardTags

root = Path(${JSON.stringify(brainDir)})
with BrainStore.locked(root) as store:
    store.initialize()
    policy = BrainCard(
        id="RULE-REFUND-01", card_type="policy_rule", title="退费扣费制度",
        statement="试听报名后退费一律按标准阶梯规则扣除手续费。",
        cue="家长要求退费时", response="按标准阶梯规则办理退费。",
        tags=CardTags(category="制度规定", visibility="public", topics=["退费"]),
        status="confirmed", confidence=0.95,
    ).validate_and_normalize()
    old_judg = BrainCard(
        id="JUDG-OLD-01", card_type="judgment", title="家长抱怨嫌贵旧口径",
        statement="家长抱怨太贵或催促时不要多解释，直接发书面说明即可。",
        cue="家长嫌贵或催促时", response="直接发书面价目表。",
        tags=CardTags(category="决策原则", visibility="public", topics=["家长沟通"]),
        status="confirmed", confidence=0.86,
    ).validate_and_normalize()
    store.set_baseline([policy, old_judg], {}, {"kb_source_mode": "local"})
    store.save()
    refresh_brain(store, mode="rule")
`
  const out = spawnSync('python', ['-c', script], { cwd: pythonDir, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
}

test('leader interview end-to-end: RBAC, multi-turn SSE, conflict guard, Brain-only persistence & employee absorption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leader-int-e2e-'))
  const dbPath = join(dir, 'workbench.sqlite')
  const knowledgeDbPath = join(dir, 'knowledge.sqlite')
  const brainDir = join(dir, 'brain')
  seedBaselineBrain(brainDir)

  const seenPrompts: string[] = []
  const gateway: ModelGateway = {
    isRemoteConfigured: () => true,
    getCatalog: () => ({ models: [{ id: 'deepseek-test', label: 'Test', supportsImage: false }], defaultModelId: 'deepseek-test' }),
    async completeJson() { return null },
    async completeCloudText(params) {
      seenPrompts.push(params.userPrompt)
      if (params.systemPrompt.includes('深聊访谈助手')) {
        return '记下了这条做法。那通常家长说到什么程度时你才用这招？是以后一贯这么做还是特例？'
      }
      return '遇到家长觉得价格偏高时，你可以这样回复：\n“我理解您看重投入产出，咱们先把孩子当前卡点测清楚再看值不值得报。”\n具体收费口径仍以现行书面标准为准。'
    },
    async streamText() { return null },
  }

  const brain = createBrainBridge({ brainDir, refreshEmbeddings: false })
  const srv = await startWorkbenchServer({ dbPath, knowledgeDbPath, brain, gateway, port: 0 })

  try {
    const empCookie = await login(srv.baseUrl, 'employee', 'Employee@123456')
    const adminCookie = await login(srv.baseUrl, 'admin', 'Admin@123456')
    const leaderCookie = await login(srv.baseUrl, 'leader', 'Leader@123456')

    // 1. RBAC: employee/admin forbidden from interview endpoints
    assert.equal((await fetch(`${srv.baseUrl}/api/interviews/conv-x/summarize`, {
      method: 'POST', headers: { Cookie: empCookie },
    })).status, 403)
    assert.equal((await fetch(`${srv.baseUrl}/api/interviews/conv-x/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ items: [] }),
    })).status, 403)

    // 2. Leader creates interview session
    const createRes = await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ id: 'conv-int-e2e', mode: 'interview', direction: 'playbook', topic: '家长嫌贵沟通用法' }),
    })
    assert.equal(createRes.status, 201)
    const created = (await createRes.json()) as ConversationDetail
    assert.equal(created.interview?.roundCode, 'R01')
    assert.equal(created.interview?.status, 'in_progress')
    assert.equal(created.turns[0]?.role, 'interviewer')

    // 3. Leader sends utterances and receives AI interviewer follow-up via SSE/run
    const msg1 = await fetch(`${srv.baseUrl}/api/conversations/conv-int-e2e/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ requestId: 'int-msg-1', content: '家长抱怨太贵或嫌贵的时候不要只发价目表，要先共情再讲孩子测评匹配，这作为一贯原则。' }),
    })
    assert.equal(msg1.status, 202)
    const { runId: run1 } = (await msg1.json()) as SendMessageResponse
    const snap1 = await waitRun(srv.baseUrl, leaderCookie, run1)
    assert.equal(snap1.status, 'completed')
    assert.match(snap1.text, /记下了|一贯/)

    const msg2 = await fetch(`${srv.baseUrl}/api/conversations/conv-int-e2e/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ requestId: 'int-msg-2', content: '对外回复话术保持短句少官话，一句不超过二十字；另外张顾问特别擅长安抚老客户犹豫。' }),
    })
    assert.equal(msg2.status, 202)
    await waitRun(srv.baseUrl, leaderCookie, ((await msg2.json()) as SendMessageResponse).runId)

    // 4. Summarize extracts leader utterances + highlights conflicts (never interviewer text)
    const sumRes = await fetch(`${srv.baseUrl}/api/interviews/conv-int-e2e/summarize`, {
      method: 'POST', headers: { Cookie: leaderCookie },
    })
    assert.equal(sumRes.status, 200)
    const sumBody = (await sumRes.json()) as SummarizeInterviewResponse
    assert.ok(sumBody.items.length >= 2)
    for (const item of sumBody.items) {
      assert.doesNotMatch(item.leaderQuote, /记下了这条做法/)
    }
    const pricingItem = sumBody.items.find(i => i.response.includes('共情'))!
    assert.ok(pricingItem?.conflicts?.some(c => c.cardId === 'JUDG-OLD-01'))

    // 5. Attempting to supersede an official policy_rule returns 400
    const badConfirm = await fetch(`${srv.baseUrl}/api/interviews/conv-int-e2e/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({
        items: [{
          id: 'bad-1', leaderQuote: '老学员生病退费不扣手续费', cue: '退费', response: '不扣手续费全额退',
          disposition: 'principle', targetType: 'judgment', visibility: 'public',
          conflictResolution: 'supersede', conflictTargetId: 'RULE-REFUND-01',
        }],
      }),
    })
    assert.equal(badConfirm.status, 400)

    // 6. Valid confirm: public judgment (superseding JUDG-OLD-01), public case_summary, public style, private entity, discard
    const validItems = [
      {
        id: 'ok-judg', title: '家长嫌贵先共情拆解', leaderQuote: pricingItem.leaderQuote,
        cue: '家长反馈太贵或抱怨价格', response: '先共情家长对投入产出比谨慎，再带看孩子当前诊断短板。',
        disposition: 'principle' as const, targetType: 'judgment' as const, visibility: 'public' as const,
        conflictResolution: 'supersede' as const, conflictTargetId: 'JUDG-OLD-01',
      },
      {
        id: 'ok-case', title: '高客单犹豫先邀请诊断示例', leaderQuote: '上次犹豫时我先带他看一节诊断课',
        cue: '家长觉得贵犹豫是否报名', response: '先约诊断测评让孩子露一手能力短板，家长看到匹配度后再谈方案。',
        disposition: 'case_only' as const, targetType: 'case_summary' as const, visibility: 'public' as const,
      },
      {
        id: 'ok-style', title: '短句直给少官话', leaderQuote: '对外回复短句不超过二十字',
        cue: '对外回复语气', response: '短句直给，先承接情绪再给方案，不用官方套话。',
        disposition: 'principle' as const, targetType: 'style' as const, visibility: 'public' as const,
      },
      {
        id: 'ok-entity', title: '张顾问安抚能力', leaderQuote: '张顾问擅长安抚焦虑家长',
        cue: '家长焦虑安抚分工', response: '张顾问抗压好，适合跟进疑难犹豫家长。',
        disposition: 'principle' as const, targetType: 'entity' as const, visibility: 'public' as const,
      },
      {
        id: 'ok-discard', leaderQuote: '顺口一提', cue: '无效', response: '忽略',
        disposition: 'discard' as const,
      },
    ]

    const confirmRes = await fetch(`${srv.baseUrl}/api/interviews/conv-int-e2e/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ items: validItems }),
    })
    assert.equal(confirmRes.status, 200)
    const confirmed = (await confirmRes.json()) as ConfirmInterviewSummaryResponse
    assert.equal(confirmed.principleCount, 1)
    assert.equal(confirmed.caseCount, 1)
    assert.equal(confirmed.styleCount, 1)
    assert.equal(confirmed.entityCount, 1)
    assert.equal(confirmed.supersededCount, 1)
    assert.equal(confirmed.discardedCount, 1)
    assert.equal(confirmed.cardIds?.length, 4)

    // Idempotent replay succeeds with same cardIds; sending message after archive returns 409
    const replayConfirm = await fetch(`${srv.baseUrl}/api/interviews/conv-int-e2e/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ items: validItems }),
    })
    assert.equal(replayConfirm.status, 200)
    assert.deepEqual(((await replayConfirm.json()) as ConfirmInterviewSummaryResponse).cardIds, confirmed.cardIds)

    assert.equal((await fetch(`${srv.baseUrl}/api/conversations/conv-int-e2e/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ requestId: 'int-msg-after', content: '归档后再补一句' }),
    })).status, 409)

    // 7. Verify @leader/knowledge remains completely untouched (A1: Brain-only, no KB writes)
    const catalog = await (await fetch(`${srv.baseUrl}/api/knowledge/catalog`, { headers: { Cookie: leaderCookie } })).json() as {
      documents: unknown[]; scenarios: unknown[]
    }
    assert.equal(catalog.documents.length, 0)

    // 8. Employee asks about price objection -> absorbs interview principle + style, ZERO citations & ZERO private entity leak
    seenPrompts.length = 0
    await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ id: 'conv-emp-after-int' }),
    })
    const empMsg = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-after-int/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ requestId: 'emp-q-1', content: '家长抱怨太贵了不敢报名怎么办' }),
    })
    assert.equal(empMsg.status, 202)
    const empSnap = await waitRun(srv.baseUrl, empCookie, ((await empMsg.json()) as SendMessageResponse).runId)
    assert.equal(empSnap.status, 'completed')
    assert.equal(empSnap.answer?.citations.length, 0)
    assert.equal(empSnap.answer?.leaderTrace, undefined)
    const combinedPrompt = seenPrompts.join('\n')
    assert.match(combinedPrompt, /共情|诊断/)
    assert.match(combinedPrompt, /leaderStyle.*短句直给/)
    assert.doesNotMatch(combinedPrompt, /张顾问/)
    assert.doesNotMatch(combinedPrompt, /LOCAL-INT-/)

    // 9. Employee asking directly about private entity must never receive private details
    seenPrompts.length = 0
    const privMsg = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-after-int/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ requestId: 'emp-q-2', content: '张顾问适合安抚焦虑家长吗' }),
    })
    const privSnap = await waitRun(srv.baseUrl, empCookie, ((await privMsg.json()) as SendMessageResponse).runId)
    assert.equal(privSnap.answer?.citations.length, 0)
    assert.doesNotMatch(seenPrompts.join('\n'), /抗压好/)
    assert.doesNotMatch(privSnap.text, /抗压好/)
  } finally {
    await srv.close()
    brain.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
