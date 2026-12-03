import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openLiveKnowledge } from '../src/knowledge-adapter/live-knowledge.js'

const doc = (version: string) => `---
id: pilot-reference
version: ${version}
title: 交接归档原文
source: 隔离用例
status: reviewed
kind: policy
scope: {"campus":{"kind":"specific","names":["星河校区"]},"format":"offline"}
---

## 归档

先清点材料再签收。`

test('exact citation authority rejects historical, scoped-out, withdrawn and private sources', async t => {
  const live = openLiveKnowledge(':memory:')
  t.after(() => live.close())
  const { port, store, service } = live
  const staff = { userId: 'user', role: 'employee' as const }
  const leader = { userId: 'leader', role: 'leader' as const }
  const scope = { campus: '星河校区', format: 'offline' as const }
  const lookup = port.resolveForAnswer!
  const id = (version: string) => `document:pilot-reference:${version}:p1`
  store.importMarkdown(doc('v1'))
  assert.ok(await lookup(staff, id('v1'), scope))
  assert.equal(await lookup(staff, id('v1'), {}), null)
  assert.equal(await lookup(staff, id('v1'), { ...scope, campus: '其他校区' }), null)
  store.importMarkdown(doc('v2'))
  assert.equal((await port.preview(staff, id('v1'))).status, 'ok')
  assert.equal(await lookup(staff, id('v1'), scope), null)
  const draft = service.saveMemoryDraft({ actor: leader, requestId: 'draft', kind: 'case',
    title: '历史归档内部复盘', conclusion: '仅供内部。', visibility: 'private', sourceCitationIds: [id('v2')] })
  const published = service.publishMemory({ actor: leader, requestId: 'publish',
    memoryId: draft.memoryId, revision: draft.revision })
  assert.equal((await port.preview(leader, published.citationId)).status, 'ok')
  assert.equal(await lookup(leader, published.citationId, scope), null)
  assert.ok(await lookup(staff, id('v2'), scope))
  store.withdraw('pilot-reference', 'v2')
  assert.equal(await lookup(staff, id('v2'), scope), null)
})

test('historical cases are analogical sources across campuses but never current policy', async t => {
  const live = openLiveKnowledge(':memory:')
  t.after(() => live.close())
  const staff = { userId: 'user', role: 'employee' as const }
  const lookup = live.port.resolveForAnswer!
  const id = 'document:scoped-case:v1:p1'
  const across = { campus: '其他校区', format: 'online' as const }
  const caseDoc = (version: string) => doc(version).replace('id: pilot-reference', 'id: scoped-case').replace('kind: policy', 'kind: case')
  live.store.importMarkdown(caseDoc('v1'))
  live.store.importMarkdown(caseDoc('v2'))
  assert.equal(await lookup(staff, id, across), null)
  assert.equal((await lookup(staff, id, across, 'analogy'))?.kind, 'case')
  assert.equal((await lookup(staff, id, {}, 'support'))?.kind, 'case')
  live.store.importMarkdown(doc('v1'))
  assert.equal(await lookup(staff, 'document:pilot-reference:v1:p1', across, 'analogy'), null)
  live.store.withdraw('scoped-case', 'v1')
  assert.equal(await lookup(staff, id, across, 'analogy'), null)
})
