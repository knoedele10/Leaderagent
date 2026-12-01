import assert from 'node:assert/strict'
import test from 'node:test'
import {
  KnowledgeService,
  KnowledgeStore,
  openDatabase,
  type SaveMemoryDraftInput,
} from '../src/index.js'

const leader = { userId: 'lead-1', role: 'leader' } as const
const employee = { userId: 'employee-1', role: 'employee' } as const
const admin = { userId: 'admin-1', role: 'admin' } as const
const sourceId = 'document:handoff:1:p1'
const topic = '特殊转交待核实清单'

function seed(store: KnowledgeStore, status = 'reviewed', version = 1, extraHeader = 'kind: policy') {
  return store.importMarkdown(`---
id: handoff
version: ${version}
title: 教务试听交接
source: 独立测试用的合成资料
status: ${status}
${extraHeader}
---

## 试听交接材料

交接时交代约定时段、处理进度和负责岗位。
`)
}

function draft(overrides: Partial<SaveMemoryDraftInput> = {}): SaveMemoryDraftInput {
  return {
    actor: leader,
    requestId: 'save-1',
    kind: 'principle',
    title: topic,
    conclusion: '换班后请接手教务确认待核实事项。',
    applicability: '交接班次发生变化。',
    exceptions: '场次尚未确认时按现行流程记录。',
    sourceCitationIds: [sourceId],
    visibility: 'public',
    ...overrides,
  }
}

test('reviewed retrieval preserves document references and excludes sample evidence', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    seed(store, 'sample')
    assert.equal(store.search('试听交接')[0]?.status, 'sample')
    assert.deepEqual(service.retrieve({ viewer: employee, query: '试听交接' }), {
      documents: [], memories: [], matchStatus: 'no_match', missingConditions: [],
    })
    assert.deepEqual(service.preview(employee, sourceId), { status: 'not_found' })

    seed(store, 'reviewed', 2)
    assert.deepEqual(store.searchSamples('试听交接'), [])
    const result = service.retrieve({ viewer: employee, query: '试听交接' })
    assert.equal(result.matchStatus, 'candidates')
    assert.equal(result.documents[0]?.kind, 'policy')
    assert.equal(result.documents[0]?.citationId, 'document:handoff:2:p1')
    const citation = service.preview(employee, 'document:handoff:2:p1')
    assert.equal(citation.status, 'ok')
    if (citation.status === 'ok') {
      assert.equal(citation.detail.text, result.documents[0]?.text)
      assert.equal(citation.detail.source, '独立测试用的合成资料')
    }
  } finally {
    db.close()
  }
})

test('draft, release, revision, source preview and withdrawal keep citations consistent', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    seed(store)
    const service = new KnowledgeService(db)
    const first = service.saveMemoryDraft(draft())
    const retrieve = () => service.retrieve({ viewer: employee, query: topic }).memories
    assert.deepEqual(retrieve(), [])
    assert.deepEqual(service.preview(leader, `memory:${first.memoryId}:1`), { status: 'not_found' })
    assert.deepEqual(service.saveMemoryDraft(draft()), first)
    assert.throws(() => service.saveMemoryDraft(draft({ conclusion: '不同的结论' })),
      { code: 'conflict' })
    const publish = { actor: leader, requestId: 'publish-1', memoryId: first.memoryId, revision: first.revision }
    const published = service.publishMemory(publish)
    assert.deepEqual(service.publishMemory(publish), published)
    assert.equal(retrieve()[0]?.citationId, published.citationId)
    assert.equal(retrieve()[0]?.kind, 'judgment')
    const evidence = service.preview(employee, published.citationId)
    assert.equal(evidence.status, 'ok')
    if (evidence.status === 'ok') {
      assert.deepEqual(evidence.detail.sourceCitationIds, [sourceId])
      assert.match(evidence.detail.text, /适用条件：交接班次发生变化/)
      assert.match(evidence.detail.text, /例外：场次尚未确认/)
    }
    assert.equal(service.preview(employee, sourceId).status, 'ok')

    const second = service.saveMemoryDraft(draft({
      requestId: 'save-2', memoryId: first.memoryId, expectedRevision: 1, kind: 'case',
    }))
    assert.equal(retrieve()[0]?.citationId, published.citationId)
    const editedDraft = service.saveMemoryDraft(draft({
      requestId: 'save-3', memoryId: first.memoryId, expectedRevision: second.revision, kind: 'case',
    }))
    assert.throws(() => service.publishMemory({ ...publish, requestId: 'stale', revision: second.revision }),
      { code: 'conflict' })
    const latest = service.publishMemory({ ...publish, requestId: 'publish-3', revision: editedDraft.revision })
    assert.equal(retrieve().length, 1)
    assert.equal(retrieve()[0]?.kind, 'case')
    assert.equal(retrieve()[0]?.citationId, latest.citationId)
    assert.equal(service.preview(employee, published.citationId).status, 'ok')

    const withdraw = {
      actor: leader, requestId: 'withdraw-3', memoryId: latest.memoryId, expectedRevision: latest.revision,
      reason: '流程已变更',
    }
    const withdrawn = service.withdrawMemory(withdraw)
    assert.deepEqual(service.withdrawMemory(withdraw), withdrawn)
    assert.deepEqual(retrieve(), [])
    assert.equal(service.preview(leader, published.citationId).status, 'not_found')
    assert.equal(service.preview(employee, latest.citationId).status, 'not_found')
    assert.equal(service.preview(employee, sourceId).status, 'ok')
  } finally {
    db.close()
  }
})

test('private or inapplicable memories do not leak through search, scope hints or old citations', () => {
  const db = openDatabase(':memory:')
  try {
    seed(new KnowledgeStore(db))
    const service = new KnowledgeService(db)
    const first = service.saveMemoryDraft(draft())
    const initial = service.publishMemory({ actor: leader, requestId: 'p1', ...first })
    const second = service.saveMemoryDraft(draft({
      requestId: 'private-2', memoryId: first.memoryId, expectedRevision: first.revision, visibility: 'private',
      scope: { campus: { kind: 'specific', names: ['武汉校区'] }, format: 'online' },
    }))
    const current = service.publishMemory({ actor: leader, requestId: 'p2', ...second })
    for (const viewer of [employee, admin]) {
      assert.deepEqual(service.retrieve({ viewer, query: topic }).memories, [])
      assert.deepEqual(service.retrieve({ viewer, query: topic }).missingConditions, [])
      assert.equal(service.preview(viewer, current.citationId).status, 'forbidden')
      assert.equal(service.preview(viewer, initial.citationId).status, 'forbidden')
    }
    const missing = service.retrieve({ viewer: leader, query: topic })
    assert.deepEqual(missing.memories, [])
    assert.deepEqual(missing.missingConditions, ['campus', 'format'])
    assert.deepEqual(service.retrieve({ viewer: leader, query: topic, conditions: { campus: '北京校区' } }).missingConditions, [])
    const allowed = service.retrieve({ viewer: leader, query: topic, conditions: { campus: '武汉校区', format: 'online' } })
    assert.equal(allowed.memories[0]?.citationId, current.citationId)
    assert.equal(allowed.memories[0]?.visibility, 'private')
    assert.equal(service.preview(leader, initial.citationId).status, 'ok')
  } finally {
    db.close()
  }
})

test('scoped reviewed documents require the matching campus and format', () => {
  const db = openDatabase(':memory:')
  try {
    seed(new KnowledgeStore(db), 'reviewed', 1,
      'scope: {"campus":{"kind":"specific","names":["武汉校区"]},"format":"online"}')
    const service = new KnowledgeService(db)
    const query = { viewer: employee, query: '试听交接' }
    assert.deepEqual(service.retrieve(query).missingConditions, ['campus', 'format'])
    assert.deepEqual(service.retrieve(query).documents, [])
    assert.deepEqual(service.retrieve({ ...query, conditions: { campus: '武汉校区', format: 'offline' } }).documents, [])
    const allowed = service.retrieve({ ...query, conditions: { campus: ' 武汉校区 ', format: 'online' } })
    assert.equal(allowed.documents[0]?.citationId, sourceId)
  } finally {
    db.close()
  }
})

test('after withdrawing a campus policy, reviewed policies with unknown coverage cannot replace it', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    seed(store, 'reviewed', 1, 'kind: policy\nscope: {"campus":{"kind":"specific","names":["武汉校区"]},"format":"online"}')
    const draftPolicy = (id: string, scope: string, text: string) => store.importMarkdown(`---
id: ${id}
version: 1
title: 试听交接
source: 独立测试用的合成资料
status: reviewed
kind: policy
${scope}
---

## 试听交接

${text}
`)
    draftPolicy('other-campus', 'scope: {"campus":{"kind":"specific","names":["北京校区"]},"format":"online"}', '合成流程：检查备用场次。')
    draftPolicy('unknown-campus', 'scope: {"campus":{"kind":"unknown"},"format":"online"}', '合成流程：核对记录后直接交接。')
    const service = new KnowledgeService(db)
    const request = {
      viewer: employee,
      query: '试听交接',
      conditions: { campus: '武汉校区', format: 'online' as const },
    }
    assert.deepEqual(service.retrieve(request).documents.map(hit => hit.citationId), [sourceId])
    assert.equal(service.preview(employee, sourceId).status, 'ok')

    assert.equal(store.withdraw('handoff', '1'), true)
    const withdrawn = service.retrieve(request)
    assert.equal(withdrawn.matchStatus, 'no_match')
    assert.deepEqual(withdrawn.missingConditions, [])
    assert.equal(service.preview(employee, sourceId).status, 'not_found')
    assert.equal(service.preview(employee, 'document:unknown-campus:1:p1').status, 'ok')

    draftPolicy('common-campus', 'scope: {"campus":{"kind":"all"},"format":"any"}', '合成通用流程：记录交接给谁。')
    assert.deepEqual(service.retrieve(request).documents.map(hit => hit.citationId), ['document:common-campus:1:p1'])
  } finally {
    db.close()
  }
})

test('only leaders can write and publication requires a valid reviewed source', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    seed(store, 'sample')
    const service = new KnowledgeService(db)
    assert.throws(() => service.saveMemoryDraft(draft({ actor: employee })), { code: 'forbidden' })
    assert.throws(() => service.saveMemoryDraft(draft({ sourceCitationIds: ['missing'] })),
      { code: 'invalid_source' })
    const saved = service.saveMemoryDraft(draft())
    assert.throws(() => service.publishMemory({ actor: admin, requestId: 'p1', ...saved }),
      { code: 'forbidden' })
    assert.throws(() => service.publishMemory({ actor: leader, requestId: 'p1', ...saved }),
      { code: 'invalid_source' })
    assert.throws(() => service.withdrawMemory({
      actor: employee, requestId: 'w1', memoryId: saved.memoryId, expectedRevision: saved.revision, reason: '越权',
    }), { code: 'forbidden' })
  } finally {
    db.close()
  }
})

test('withdrawing an exact source version hides its dependent memories and keeps checks stable across reopen', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    seed(store)
    db.exec('ALTER TABLE knowledge_documents DROP COLUMN kind')
    const service = new KnowledgeService(db)
    const saved = service.saveMemoryDraft(draft())
    const published = service.publishMemory({ actor: leader, requestId: 'p1', ...saved })
    const reopened = new KnowledgeService(db)
    seed(store, 'reviewed', 2)
    assert.equal(reopened.preview(employee, sourceId).status, 'ok')
    assert.equal(reopened.preview(employee, published.citationId).status, 'ok')
    assert.equal(store.withdraw('handoff', '1'), true)
    assert.equal(reopened.preview(employee, sourceId).status, 'not_found')
    assert.equal(reopened.preview(employee, published.citationId).status, 'not_found')
    assert.deepEqual(reopened.retrieve({ viewer: employee, query: topic }).memories, [])
    assert.equal(reopened.preview(employee, 'document:handoff:2:p1').status, 'ok')
  } finally {
    db.close()
  }
})

test('a replaced policy stops driving advice while its historical citation remains readable', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    seed(store)
    const service = new KnowledgeService(db)
    const saved = service.saveMemoryDraft(draft())
    const published = service.publishMemory({ actor: leader, requestId: 'p1', ...saved })
    seed(store, 'reviewed', 2)
    assert.equal(service.preview(employee, published.citationId).status, 'ok')
    assert.deepEqual(service.retrieve({ viewer: employee, query: topic }).memories, [])
    const next = service.saveMemoryDraft(draft({ requestId: 'save-another' }))
    assert.throws(() => service.publishMemory({ actor: leader, requestId: 'p2', ...next }),
      { code: 'invalid_source' })
  } finally {
    db.close()
  }
})

test('failed publication rolls back the index and can be retried with the same request ID', () => {
  const db = openDatabase(':memory:')
  try {
    seed(new KnowledgeStore(db))
    const service = new KnowledgeService(db)
    const saved = service.saveMemoryDraft(draft())
    const publish = { actor: leader, requestId: 'p1', ...saved }
    db.exec(`
      CREATE TRIGGER fail_publish BEFORE INSERT ON knowledge_memory_writes
      WHEN NEW.operation = 'publish' BEGIN SELECT RAISE(ABORT, 'test rollback'); END;
    `)
    assert.throws(() => service.publishMemory(publish), /test rollback/)
    assert.deepEqual(service.retrieve({ viewer: employee, query: topic }).memories, [])
    db.exec('DROP TRIGGER fail_publish')
    const published = service.publishMemory(publish)
    assert.equal(service.retrieve({ viewer: employee, query: topic }).memories[0]?.citationId, published.citationId)
  } finally {
    db.close()
  }
})
