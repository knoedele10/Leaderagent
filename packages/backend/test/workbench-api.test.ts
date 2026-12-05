import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  ApiErrorEnvelope,
  ConversationDetail,
  ModelCatalogResponse,
  RunSnapshot,
  RunSseEvent,
  SendMessageResponse,
  SubmitFeedbackResponse,
} from '@leader/shared'
import { createAgentRuntime, type AgentRuntime } from '../src/agent/index.js'
import { startWorkbenchServer } from '../src/app.js'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'

function parseNamedSseEvents(raw: string): RunSseEvent[] {
  const events: RunSseEvent[] = []
  const blocks = raw.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const trimmed = block.trim()
    if (!trimmed || trimmed.startsWith(':')) continue
    let eventName = 'message'
    const dataLines: string[] = []
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }
    if (dataLines.length === 0) continue
    events.push({
      type: eventName,
      payload: JSON.parse(dataLines.join('\n')),
    } as RunSseEvent)
  }
  return events
}

async function loginAs(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200)
  const setCookie = res.headers.get('set-cookie')
  assert.ok(setCookie)
  return setCookie.split(';')[0]!
}

test('Workbench HTTP + SSE end-to-end: ask run, named SSE events, citation 403/200/404, idempotency, ownership & feedback', async () => {
  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  try {
    // 1. Health & Models
    const healthRes = await fetch(`${srv.baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    const healthBody = (await healthRes.json()) as { ok: boolean; knowledgeMode: string }
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.knowledgeMode, 'mock')

    const empCookie = await loginAs(srv.baseUrl, 'employee', 'Employee@123456')
    const leaderCookie = await loginAs(srv.baseUrl, 'leader', 'Leader@123456')

    const modelsRes = await fetch(`${srv.baseUrl}/api/workbench/models`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(modelsRes.status, 200)
    const modelsBody = (await modelsRes.json()) as ModelCatalogResponse
    assert.ok(modelsBody.models.length >= 1)
    assert.equal(modelsBody.defaultModelId, 'local-leader-twin')

    // 2. Employee cannot create interview conversation (403); leader can create Batch 2 interview session
    const empInterview = await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ id: 'conv-int-1', mode: 'interview' }),
    })
    assert.equal(empInterview.status, 403)

    const leaderInterview = await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ id: 'conv-int-1', mode: 'interview', direction: 'business', topic: '退费权限' }),
    })
    assert.equal(leaderInterview.status, 201)
    const interviewDetail = (await leaderInterview.json()) as ConversationDetail
    assert.equal(interviewDetail.mode, 'interview')
    assert.equal(interviewDetail.interview?.roundCode, 'R01')
    assert.equal(interviewDetail.turns[0]?.role, 'interviewer')

    // 3. Employee creates ask conversation & sends message
    const convCreate = await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ id: 'conv-emp-01' }),
    })
    assert.equal(convCreate.status, 201)

    const sendRes = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({
        requestId: 'req-001',
        content: '重点客户交付和内部探索需求资源冲突怎么排期？',
      }),
    })
    assert.equal(sendRes.status, 202)
    const sendBody = (await sendRes.json()) as SendMessageResponse
    assert.ok(sendBody.runId)
    assert.ok(sendBody.turnId)

    // Idempotent duplicate requestId with same content returns same turnId/runId
    const idempRes = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({
        requestId: 'req-001',
        content: '重点客户交付和内部探索需求资源冲突怎么排期？',
      }),
    })
    assert.equal(idempRes.status, 202)
    assert.deepEqual(await idempRes.json(), sendBody)

    // Conflicting content with same requestId returns 409 REQUEST_CONFLICT
    const conflictRes = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({
        requestId: 'req-001',
        content: '这是恶意篡改后的新问题',
      }),
    })
    assert.equal(conflictRes.status, 409)
    const conflictBody = (await conflictRes.json()) as ApiErrorEnvelope
    assert.equal(conflictBody.error.code, 'REQUEST_CONFLICT')

    // 4. Subscribe to SSE stream until final
    const sseRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(sendBody.runId)}/events`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
    const sseRaw = await sseRes.text()
    const sseEvents = parseNamedSseEvents(sseRaw)
    assert.equal(sseEvents[0]?.type, 'snapshot')
    // Non-admin must NOT receive live trace events or internal trace/modelId
    assert.equal(sseEvents.some((e) => e.type === 'trace'), false)
    const terminal = sseEvents[sseEvents.length - 1]
    assert.equal(terminal?.type, 'final')
    assert.equal(terminal.payload.status, 'completed')
    assert.deepEqual(terminal.payload.trace, [])
    assert.equal(terminal.payload.modelId, undefined)
    assert.ok(terminal.payload.answer)
    assert.equal(terminal.payload.answer.leaderTrace, undefined)

    // Re-attaching SSE after completion must immediately yield snapshot + final and close
    const replayRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(sendBody.runId)}/events`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(replayRes.status, 200)
    const replayEvents = parseNamedSseEvents(await replayRes.text())
    assert.equal(replayEvents[0]?.type, 'snapshot')
    assert.equal(replayEvents[1]?.type, 'final')

    // 5. Cross-user isolation: leader cannot inspect employee's conversation or run (404)
    const otherConv = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01`, {
      headers: { Cookie: leaderCookie },
    })
    assert.equal(otherConv.status, 404)
    const otherRun = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(sendBody.runId)}`, {
      headers: { Cookie: leaderCookie },
    })
    assert.equal(otherRun.status, 404)

    // Own conversation detail includes persisted turn and completed run
    const detailRes = await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(detailRes.status, 200)
    const detailBody = (await detailRes.json()) as ConversationDetail
    assert.equal(detailBody.turns.length, 2)
    assert.equal(detailBody.turns[1]?.run?.status, 'completed')

    // 6. Citation preview permission check
    const pubCite = await fetch(`${srv.baseUrl}/api/citations/mock-policy-001`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(pubCite.status, 200)

    const privCiteEmp = await fetch(`${srv.baseUrl}/api/citations/mock-judgment-private-001`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(privCiteEmp.status, 403)

    const privCiteLeader = await fetch(`${srv.baseUrl}/api/citations/mock-judgment-private-001`, {
      headers: { Cookie: leaderCookie },
    })
    assert.equal(privCiteLeader.status, 200)

    const missingCite = await fetch(`${srv.baseUrl}/api/citations/missing-999`, {
      headers: { Cookie: empCookie },
    })
    assert.equal(missingCite.status, 404)

    // 7. Saved feedback readback: backward compatible when absent
    const answerId = terminal.payload.answer.id
    const runId = sendBody.runId
    const readRunDetail = async (cookie: string) =>
      (await (
        await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}`, { headers: { Cookie: cookie } })
      ).json()) as RunSnapshot
    const beforeFb = await readRunDetail(empCookie)
    assert.equal('feedback' in beforeFb, false)

    // create
    const originalReason = '本周刚调整过优先级，需领导再看一眼'
    const fbRes = await fetch(`${srv.baseUrl}/api/answers/${encodeURIComponent(answerId)}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ reason: originalReason }),
    })
    assert.equal(fbRes.status, 200)
    const fbBody = (await fbRes.json()) as SubmitFeedbackResponse
    assert.ok(fbBody.feedbackId)

    // readback from run detail and from conversation history (owner-scoped)
    assert.deepEqual((await readRunDetail(empCookie)).feedback, {
      feedbackId: fbBody.feedbackId,
      reason: originalReason,
    })
    const detailWithFb = (await (
      await fetch(`${srv.baseUrl}/api/conversations/conv-emp-01`, { headers: { Cookie: empCookie } })
    ).json()) as ConversationDetail
    assert.deepEqual(detailWithFb.turns[1]?.run?.feedback, {
      feedbackId: fbBody.feedbackId,
      reason: originalReason,
    })

    // update reason: POST API unchanged, feedbackId stays stable
    const updatedReason = '复核后确认排期需要调整，请领导关注'
    const fbUpdateRes = await fetch(`${srv.baseUrl}/api/answers/${encodeURIComponent(answerId)}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ reason: updatedReason }),
    })
    assert.equal(fbUpdateRes.status, 200)
    const fbUpdateBody = (await fbUpdateRes.json()) as SubmitFeedbackResponse
    assert.equal(fbUpdateBody.feedbackId, fbBody.feedbackId)
    assert.deepEqual((await readRunDetail(empCookie)).feedback, {
      feedbackId: fbBody.feedbackId,
      reason: updatedReason,
    })

    // account isolation: another account cannot read or overwrite the owner's feedback
    const leaderRunRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}`, {
      headers: { Cookie: leaderCookie },
    })
    assert.equal(leaderRunRes.status, 404)
    const leaderFbRes = await fetch(`${srv.baseUrl}/api/answers/${encodeURIComponent(answerId)}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: leaderCookie },
      body: JSON.stringify({ reason: '越权篡改反馈' }),
    })
    assert.equal(leaderFbRes.status, 404)
    assert.equal(srv.app.store.getFeedbackForAnswer(answerId, 'account-not-owner'), null)
    assert.deepEqual((await readRunDetail(empCookie)).feedback, {
      feedbackId: fbBody.feedbackId,
      reason: updatedReason,
    })
  } finally {
    await srv.close()
  }
})

test('Workbench run failure, retry recovery, and startup interrupted-run cleanup', async () => {
  let attemptCount = 0
  const baseKnowledge = createMockKnowledgePort()
  const baseAgent = createAgentRuntime({ knowledge: baseKnowledge })

  const flakyAgent: AgentRuntime = {
    knowledge: baseKnowledge,
    gateway: baseAgent.gateway,
    async run(request) {
      attemptCount += 1
      if (attemptCount === 1) {
        throw new Error('模拟上游模型网络抖动')
      }
      return baseAgent.run(request)
    },
  }

  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0, agent: flakyAgent })
  try {
    const empCookie = await loginAs(srv.baseUrl, 'employee', 'Employee@123456')

    await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ id: 'conv-retry-01' }),
    })

    const sendRes = await fetch(`${srv.baseUrl}/api/conversations/conv-retry-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ requestId: 'req-fail-1', content: '交接班有什么规范？' }),
    })
    assert.equal(sendRes.status, 202)
    const first = (await sendRes.json()) as SendMessageResponse

    await srv.app.runService.waitForIdle()
    const failedSnapRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(first.runId)}`, {
      headers: { Cookie: empCookie },
    })
    const failedSnap = (await failedSnapRes.json()) as RunSnapshot
    assert.equal(failedSnap.status, 'failed')
    assert.equal(failedSnap.error?.code, 'INTERNAL_ERROR')

    // Retry the failed run
    const retryRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(first.runId)}/retry`, {
      method: 'POST',
      headers: { Cookie: empCookie },
    })
    assert.equal(retryRes.status, 202)
    const retried = (await retryRes.json()) as SendMessageResponse
    assert.notEqual(retried.runId, first.runId)
    assert.equal(retried.turnId, first.turnId)

    const retrySse = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(retried.runId)}/events`, {
      headers: { Cookie: empCookie },
    })
    const retryEvents = parseNamedSseEvents(await retrySse.text())
    assert.equal(retryEvents[retryEvents.length - 1]?.type, 'final')

    // Verify recoverInterruptedRuns() turns dangling running runs into failed
    srv.app.store.markRunStatusForTest(retried.runId, 'running')
    const recovered = srv.app.store.recoverInterruptedRuns()
    assert.equal(recovered, 1)
    const recoveredSnap = srv.app.store.getRunById(retried.runId)
    assert.equal(recoveredSnap?.status, 'failed')
    assert.match(recoveredSnap?.error?.message ?? '', /中断/)
  } finally {
    await srv.close()
  }
})

test('Workbench RUN_ACTIVE conflict and AGENT_TIMEOUT handling', async () => {
  const baseKnowledge = createMockKnowledgePort()
  const baseAgent = createAgentRuntime({ knowledge: baseKnowledge })

  const slowAgent: AgentRuntime = {
    knowledge: baseKnowledge,
    gateway: baseAgent.gateway,
    async run(request) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 250)
        request.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
      return baseAgent.run(request)
    },
  }

  const srv = await startWorkbenchServer({
    dbPath: ':memory:',
    port: 0,
    agent: slowAgent,
    runTimeoutMs: 60,
  })

  try {
    const empCookie = await loginAs(srv.baseUrl, 'employee', 'Employee@123456')
    await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ id: 'conv-timeout-01' }),
    })

    const send1 = await fetch(`${srv.baseUrl}/api/conversations/conv-timeout-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ requestId: 'req-slow-1', content: '交接班规范有哪些？' }),
    })
    assert.equal(send1.status, 202)
    const run1 = (await send1.json()) as SendMessageResponse

    // Concurrent message while run1 is still running must return 409 RUN_ACTIVE
    const send2 = await fetch(`${srv.baseUrl}/api/conversations/conv-timeout-01/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: empCookie },
      body: JSON.stringify({ requestId: 'req-slow-2', content: '第二条抢跑消息' }),
    })
    assert.equal(send2.status, 409)
    const activeErr = (await send2.json()) as ApiErrorEnvelope
    assert.equal(activeErr.error.code, 'RUN_ACTIVE')

    // Wait for run1 timeout via SSE failed terminal event
    const sseRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(run1.runId)}/events`, {
      headers: { Cookie: empCookie },
    })
    const events = parseNamedSseEvents(await sseRes.text())
    const terminal = events[events.length - 1]
    assert.equal(terminal?.type, 'failed')
    assert.equal(terminal.payload.error?.code, 'AGENT_TIMEOUT')
  } finally {
    await srv.close()
  }
})

test('Process visibility isolation: admin sees only non-sensitive diagnostics; employee and leader receive pure view', async () => {
  const srv = await startWorkbenchServer({ dbPath: ':memory:', port: 0 })
  try {
    const adminCookie = await loginAs(srv.baseUrl, 'admin', 'Admin@123456')
    const leaderCookie = await loginAs(srv.baseUrl, 'leader', 'Leader@123456')
    const empCookie = await loginAs(srv.baseUrl, 'employee', 'Employee@123456')

    const runRoleConversation = async (cookie: string, convId: string, prompt: string) => {
      await fetch(`${srv.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ id: convId }),
      })
      const sendRes = await fetch(`${srv.baseUrl}/api/conversations/${convId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ requestId: `req-${convId}`, content: prompt, modelId: 'local-leader-twin' }),
      })
      const { runId } = (await sendRes.json()) as SendMessageResponse
      const sseRaw = await (
        await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/events`, { headers: { Cookie: cookie } })
      ).text()
      const events = parseNamedSseEvents(sseRaw)
      const finalEv = events[events.length - 1]
      const runRes = await (
        await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}`, { headers: { Cookie: cookie } })
      ).json() as RunSnapshot
      return { events, finalPayload: finalEv?.type === 'final' ? finalEv.payload : undefined, runRes }
    }

    // 1. Employee & Leader receive pure conversation view (no trace, no modelId, no leaderTrace, yet keep clarifications)
    for (const [label, cookie] of [
      ['emp', empCookie],
      ['leader', leaderCookie],
    ] as const) {
      const result = await runRoleConversation(cookie, `conv-pure-${label}`, '家长那边很不满意，我现在怎么回？')
      assert.equal(result.events.some((e) => e.type === 'trace'), false)
      assert.deepEqual(result.finalPayload?.trace, [])
      assert.equal(result.finalPayload?.modelId, undefined)
      assert.equal(result.finalPayload?.answer?.leaderTrace, undefined)
      assert.ok((result.finalPayload?.answer?.clarifications?.length ?? 0) >= 2)
      assert.deepEqual(result.runRes.trace, [])
      assert.equal(result.runRes.modelId, undefined)
      assert.equal(result.runRes.answer?.leaderTrace, undefined)
    }

    // 2. Admin sees trace events and modelId, not leader-private reasoning.
    const adminRes = await runRoleConversation(adminCookie, 'conv-admin-proc', '重点客户交付和内部探索需求资源冲突怎么排期？')
    assert.equal(adminRes.finalPayload?.trace.length, 4)
    assert.equal(adminRes.finalPayload?.modelId, 'local-leader-twin')
    assert.equal(adminRes.finalPayload?.answer?.leaderTrace, undefined)
    assert.equal(adminRes.runRes.trace.length, 4)
    assert.equal(adminRes.runRes.modelId, 'local-leader-twin')
    assert.equal(adminRes.runRes.answer?.leaderTrace, undefined)
  } finally {
    await srv.close()
  }
})
