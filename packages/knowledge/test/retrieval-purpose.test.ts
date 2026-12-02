import assert from 'node:assert/strict'
import test from 'node:test'
import {
  KnowledgeService,
  KnowledgeStore,
  openDatabase,
  type KnowledgeDocumentKind,
  type KnowledgeScope,
  type SaveMemoryDraftInput,
} from '../src/index.js'

const employee = { userId: 'employee', role: 'employee' } as const
const leader = { userId: 'leader', role: 'leader' } as const
const request = { viewer: employee, query: '试听改期' }

type DocumentOptions = {
  status?: 'sample' | 'reviewed'
  version?: number
  title?: string
  scope?: KnowledgeScope
}

function addDocument(
  store: KnowledgeStore,
  id: string,
  kind: KnowledgeDocumentKind,
  { status = 'reviewed', version = 1, title = '试听改期', scope }: DocumentOptions = {},
) {
  store.importMarkdown([
    '---',
    `id: ${id}`,
    `version: ${version}`,
    `title: ${title}`,
    'source: 分流测试合成资料',
    `status: ${status}`,
    `kind: ${kind}`,
    ...(scope ? [`scope: ${JSON.stringify(scope)}`] : []),
    '---',
    `## ${title}`,
    '讨论试听改期时，按对应的测试情境核对。',
  ].join('\n'))
  return `document:${id}:${version}:p1`
}

function saveMemory(
  service: KnowledgeService,
  requestId: string,
  sourceCitationId: string,
  overrides: Partial<SaveMemoryDraftInput> = {},
) {
  return service.saveMemoryDraft({
    actor: leader,
    requestId,
    kind: 'case',
    title: '试听改期的共享案例',
    conclusion: '用合成记录复盘试听改期的情境。',
    sourceCitationIds: [sourceCitationId],
    visibility: 'public',
    ...overrides,
  })
}

test('purpose selects the requested kinds before the result limit and keeps the legacy response', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    for (let i = 0; i < 7; i++) addDocument(store, `policy-${i}`, 'policy')
    const caseId = addDocument(store, 'case', 'case', { title: '沟通案例' })

    const legacy = service.retrieve(request)
    assert.equal(legacy.documents.length, 6)
    assert.equal('evidence' in legacy, false)
    assert.ok(legacy.documents.every(hit => hit.kind === 'policy'))

    const policy = service.retrieve({ ...request, purpose: 'policy' })
    assert.deepEqual(policy.documents, legacy.documents)
    assert.deepEqual(policy.evidence, { policy: { status: 'candidates' } })

    const cases = service.retrieve({ ...request, purpose: 'case' })
    assert.deepEqual(cases.documents.map(hit => hit.citationId), [caseId])
    assert.deepEqual(cases.evidence, { case: { status: 'candidates' } })

    const mixed = service.retrieve({ ...request, purpose: 'mixed' })
    assert.deepEqual(mixed.documents, [...policy.documents, ...cases.documents])
    assert.deepEqual(mixed.evidence, { policy: { status: 'candidates' }, case: { status: 'candidates' } })
  } finally {
    db.close()
  }
})

test('mixed retrieval reports missing policy scope and missing policy evidence separately from case hits', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    const policyId = addDocument(store, 'offline-policy', 'policy', {
      scope: { campus: { kind: 'specific', names: ['合成校区'] }, format: 'offline' },
    })
    const caseId = addDocument(store, 'public-case', 'case')

    const pending = service.retrieve({ ...request, purpose: 'mixed', conditions: { format: 'offline' } })
    assert.deepEqual(pending.documents.map(hit => hit.citationId), [caseId])
    assert.equal(pending.matchStatus, 'candidates')
    assert.deepEqual(pending.missingConditions, ['campus'])
    assert.deepEqual(pending.evidence, {
      policy: { status: 'missing_conditions', missingConditions: ['campus'] },
      case: { status: 'candidates' },
    })

    const conditions = { campus: '合成校区', format: 'offline' } as const
    const matched = service.retrieve({ ...request, purpose: 'mixed', conditions })
    assert.deepEqual(matched.documents.map(hit => hit.citationId), [policyId, caseId])
    assert.deepEqual(matched.missingConditions, [])

    assert.equal(store.withdraw('offline-policy', '1'), true)
    const missing = service.retrieve({ ...request, purpose: 'mixed', conditions })
    assert.deepEqual(missing.documents.map(hit => hit.citationId), [caseId])
    assert.deepEqual(missing.missingConditions, [])
    assert.deepEqual(missing.evidence, { policy: { status: 'no_match' }, case: { status: 'candidates' } })
    assert.equal(service.preview(employee, policyId).status, 'not_found')
  } finally {
    db.close()
  }
})

test('routed retrieval retains review, version, visibility and publication checks', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    addDocument(store, 'policy', 'policy')
    const policyId = addDocument(store, 'policy', 'policy', { version: 2 })
    addDocument(store, 'sample-policy', 'policy', { status: 'sample' })
    addDocument(store, 'sample-case', 'case', { status: 'sample' })
    addDocument(store, 'withdrawn-case', 'case')
    assert.equal(store.withdraw('withdrawn-case', '1'), true)
    saveMemory(service, 'draft', policyId)

    const publish = (requestId: string, overrides: Partial<SaveMemoryDraftInput> = {}) => {
      const draft = saveMemory(service, requestId, policyId, overrides)
      return service.publishMemory({ actor: leader, requestId, ...draft })
    }
    const publicCase = publish('public')
    const privateCase = publish('private', { visibility: 'private' })
    publish('principle', { kind: 'principle' })
    const withdrawnCase = publish('withdrawn')
    service.withdrawMemory({
      actor: leader, requestId: 'withdraw-case', memoryId: withdrawnCase.memoryId,
      expectedRevision: withdrawnCase.revision, reason: '测试撤回',
    })

    const employeeResult = service.retrieve({ ...request, purpose: 'mixed' })
    assert.deepEqual(employeeResult.documents.map(hit => hit.citationId), [policyId])
    assert.deepEqual(employeeResult.memories.map(hit => hit.citationId), [publicCase.citationId])
    assert.deepEqual(service.retrieve({ ...request, purpose: 'policy' }).memories, [])
    assert.equal(service.preview(employee, privateCase.citationId).status, 'forbidden')

    const leaderResult = service.retrieve({ ...request, viewer: leader, purpose: 'case' })
    assert.deepEqual(leaderResult.documents, [])
    assert.deepEqual(new Set(leaderResult.memories.map(hit => hit.citationId)),
      new Set([publicCase.citationId, privateCase.citationId]))
  } finally {
    db.close()
  }
})

test('reviewed case documents take priority and shared cases fill the remaining slots', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    const source = addDocument(store, 'source', 'fact')
    for (let i = 0; i < 5; i++) addDocument(store, `case-${i}`, 'case')
    for (const requestId of ['shared-1', 'shared-2']) {
      const draft = saveMemory(service, requestId, source)
      service.publishMemory({ actor: leader, requestId, ...draft })
    }

    const cases = service.retrieve({ ...request, purpose: 'case' })
    assert.equal(cases.documents.length, 5)
    assert.equal(cases.memories.length, 1)
    assert.ok(cases.documents.every(hit => hit.kind === 'case'))
    addDocument(store, 'case-extra', 'case')
    const full = service.retrieve({ ...request, purpose: 'case' })
    assert.equal(full.documents.length, 6)
    assert.deepEqual(full.memories, [])
  } finally {
    db.close()
  }
})
