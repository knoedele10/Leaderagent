import assert from 'node:assert/strict'
import test from 'node:test'
import { KnowledgeService, KnowledgeStore, openDatabase } from '../src/index.js'
import {
  isTrialBookingRequest,
  passageLooksLikeEnrollmentPayment,
  passageLooksLikeTrialBooking,
  preferTrialBookingItems,
} from '../src/retrieval.js'

const employee = { userId: 'employee', role: 'employee' } as const

function stage(store: KnowledgeStore, id: string, kind: 'policy' | 'fact', title: string, body: string) {
  store.stageMarkdown([
    '---',
    `id: ${id}`,
    'version: 1',
    `title: ${title}`,
    'source: 试听预约检索回归合成资料',
    'status: reviewed',
    `kind: ${kind}`,
    '---',
    '',
    `## ${title}`,
    '',
    body,
  ].join('\n'))
  store.publishDocuments([{ documentId: id, version: '1' }])
}

test('helpers recognize booking evidence and enrollment payment noise', () => {
  assert.equal(isTrialBookingRequest('trial', 'booking'), true)
  assert.equal(isTrialBookingRequest('trial', 'script'), false)
  assert.ok(passageLooksLikeTrialBooking('预约试听前核实适用校区、线上或线下形式、学员可用时段。'))
  assert.ok(passageLooksLikeEnrollmentPayment('document:edu-v1-enrollment-online:v1:p1\n线上课审核报名 SOP\n原价 **6,980 元**'))
  const ranked = preferTrialBookingItems([
    { citationId: 'document:edu-v1-enrollment-online:1:p1', title: '线上课审核报名 SOP', snippet: '原价 6980，收款码引导付款' },
    { citationId: 'document:consultation-review:1:p2', title: '咨询审核与预约试听', snippet: '预约试听前核实适用校区与可用时段' },
  ])
  assert.equal(ranked[0]?.citationId, 'document:consultation-review:1:p2')
})

test('trial booking retrieve prefers consultation booking fact over enrollment pricing policy', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    stage(
      store,
      'edu-v1-enrollment-online',
      'policy',
      '线上课审核报名 SOP',
      '明确说明：原价 6,980 元，加上教务老师微信后 24 小时内享试听优惠条件。这是咱们的收款码，付款备注请填写真实中文全名。',
    )
    stage(
      store,
      'consultation-review',
      'fact',
      '教务流程参考 · 咨询审核与预约试听',
      '预约试听前核实适用校区、线上或线下形式、学员可用时段。如果场次未确认或信息不全，保留预约待核实事项，由对应岗位核实后回复。',
    )

    const result = service.retrieve({
      viewer: employee,
      query: '家长想约线上试听，能直接排吗？我怎么回？',
      purpose: 'mixed',
      scenario: 'trial',
      task: 'booking',
      conditions: { format: 'online' },
    })

    assert.ok(result.documents.length > 0)
    assert.match(result.documents[0]!.citationId, /consultation-review/)
    assert.ok(!result.documents[0]!.citationId.includes('enrollment-online'))
    assert.ok(result.documents.some(item => item.citationId.includes('consultation-review')))
  } finally {
    db.close()
  }
})
