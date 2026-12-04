import assert from 'node:assert/strict'
import test from 'node:test'
import { KnowledgeService, KnowledgeStore, openDatabase, type KnowledgeDocumentKind } from '../src/index.js'

const employee = { userId: 'emp', role: 'employee' } as const
const leader = { userId: 'lead', role: 'leader' } as const

function document(documentId: string, kind: KnowledgeDocumentKind, title: string, body: string) {
  return [
    '---', `id: ${documentId}`, 'version: 1', `title: ${title}`, `kind: ${kind}`, 'category: 办理规范与异常处理',
    'source: 合成验收', 'status: reviewed', '---', `## ${title}`, body,
  ].join('\n')
}

function id(documentId: string) {
  return `document:${documentId}:1:p1`
}

test('approved facts are available through the fact purpose and published catalog', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    store.stageMarkdown(document('supplies', 'fact', '教具借还登记', '登记借用与归还。'))
    assert.deepEqual(service.catalog(employee).documents, [])
    store.publishDocuments([{ documentId: 'supplies', version: '1' }])
    const result = service.retrieve({ viewer: employee, query: '教具借还登记', purpose: 'fact' })
    assert.equal(result.documents[0]?.citationId, id('supplies'))
    assert.deepEqual(result.evidence, { fact: { status: 'candidates' } })
    assert.equal(service.catalog(employee).documents[0]?.title, '教具借还登记')
    assert.equal(service.readiness().activeReviewedDocuments, 1)
  } finally {
    db.close()
  }
})

test('a known scenario and task uses reviewed clauses, asks decisive conditions and excludes exceptions', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    store.stageMarkdown(document('refund-before', 'policy', '退费金额：未开课', '未开课合成办理规则。'))
    store.stageMarkdown(document('refund-after', 'policy', '退费金额：已开课', '已开课合成办理规则。'))
    store.stageMarkdown(document('refund-checklist', 'policy', '退款材料清单', '退款材料合成要求。'))
    const rules = [
      { citationId: id('refund-before'), scenario: 'refund', task: 'amount',
        appliesWhen: { refundStage: ['before_start'], courseType: ['常规班'] },
        decision: { key: 'amount', outcome: 'before' } },
      { citationId: id('refund-after'), scenario: 'refund', task: 'amount',
        appliesWhen: { refundStage: ['after_start'], courseType: ['常规班'] },
        exclusions: [{ learnerGroup: ['协议特批'] }],
        decision: { key: 'amount', outcome: 'after' } },
      { citationId: id('refund-checklist'), scenario: 'refund', task: 'materials' },
    ]
    assert.deepEqual(service.stageRules(rules), { staged: 3 })
    assert.equal(service.preview(employee, id('refund-before')).status, 'not_found')
    store.publishDocuments(['refund-before', 'refund-after', 'refund-checklist']
      .map(documentId => ({ documentId, version: '1' })))
    assert.deepEqual(service.stageRules(rules), { staged: 0 })
    assert.throws(() => service.stageRules([{ ...rules[0], scenario: 'other' }]), /已发布/)

    const request = { viewer: employee, query: '剩下的钱能拿回来多少', purpose: 'policy', scenario: 'refund', task: 'amount' } as const
    const unknown = service.retrieve({ ...request, conditions: { courseType: '常规班' } })
    assert.ok(unknown.missingConditions.includes('refundStage'))
    assert.deepEqual(unknown.documents, [])
    const wrongCourse = service.retrieve({ ...request, conditions: { courseType: '体验班', refundStage: 'before_start' } })
    assert.equal(wrongCourse.evidence?.policy?.status, 'no_match')
    const correct = service.retrieve({ ...request, conditions: { courseType: '常规班', refundStage: 'before_start' } })
    assert.deepEqual(correct.documents.map(hit => hit.citationId), [id('refund-before')])
    const excluded = service.retrieve({
      ...request, conditions: { courseType: '常规班', refundStage: 'after_start', learnerGroup: '协议特批' },
    })
    assert.equal(excluded.evidence?.policy?.status, 'no_match')
    const noExceptionCondition = service.retrieve({ ...request, conditions: { courseType: '常规班', refundStage: 'after_start' } })
    assert.deepEqual(noExceptionCondition.missingConditions, ['learnerGroup'])
    assert.equal(service.retrieve({ ...request, task: 'materials' }).documents[0]?.citationId, id('refund-checklist'))
  } finally {
    db.close()
  }
})

test('a conflict suppresses executable policy and restricted originals are never exposed through employee paths', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    for (const doc of ['one', 'two', 'restricted']) {
      store.stageMarkdown(document(doc, 'policy', '试听预约条件', `合成制度内容 ${doc}。`))
    }
    service.stageRules([
      { citationId: id('one'), scenario: 'trial', task: 'booking', decision: { key: 'timing', outcome: 'first' } },
      { citationId: id('two'), scenario: 'trial', task: 'booking', decision: { key: 'timing', outcome: 'second' } },
      { citationId: id('restricted'), scenario: 'trial', task: 'internal', visibility: 'private' },
    ])
    store.publishDocuments(['one', 'two', 'restricted'].map(documentId => ({ documentId, version: '1' })))

    const results = service.retrieve({ viewer: employee, query: '预约试听', purpose: 'policy', scenario: 'trial', task: 'booking' })
    assert.equal(results.evidence?.policy?.status, 'conflict')
    assert.equal(results.conflictDetected, true)
    assert.deepEqual(results.documents, [])
    assert.equal(service.preview(employee, id('restricted')).status, 'forbidden')
    assert.equal(service.preview(leader, id('restricted')).status, 'ok')
    assert.ok(!service.catalog(employee).documents.some(item => item.documentId === 'restricted'))
    assert.ok(!service.catalog(employee).scenarios.some(item => item.citationId === id('restricted')))
    assert.ok(!service.retrieve({ viewer: employee, query: '试听预约条件' }).documents.some(item => item.citationId === id('restricted')))

    const draft = service.saveMemoryDraft({
      actor: leader, requestId: 'draft-restricted', kind: 'case',
      sourceCitationIds: [id('restricted')], title: '预约经验', conclusion: '合成内容', visibility: 'public',
    })
    assert.throws(() => service.publishMemory({
      actor: leader, requestId: 'publish-restricted', memoryId: draft.memoryId, revision: draft.revision,
    }), /已审核且适用/)
  } finally {
    db.close()
  }
})

test('a markdown divider cannot expose a document whose only real text is restricted', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    const separator = 'document:restricted-only:1:p2'
    store.stageMarkdown(document('restricted-only', 'policy', '主管专用合成规定', '合成私密正文。\n\n## 附录\n---'))
    assert.throws(() => service.stageRules([{ citationId: separator, scenario: 'trial' }]), /原文版本/)
    service.stageRules([{ citationId: id('restricted-only'), scenario: 'trial', visibility: 'private' }])
    store.publishDocuments([{ documentId: 'restricted-only', version: '1' }])
    assert.equal(store.preview('restricted-only', '1', 'p2')?.text, '---')
    assert.equal(service.preview(employee, separator).status, 'not_found')
    assert.deepEqual(service.catalog(employee).documents, [])
    assert.equal(service.catalog(leader).documents[0]?.documentId, 'restricted-only')
  } finally {
    db.close()
  }
})
