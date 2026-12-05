import assert from 'node:assert/strict'
import test from 'node:test'
import { KnowledgeService, KnowledgeStore, openDatabase } from '../src/index.js'
import {
  isRefundRequest,
  isTrialBookingRequest,
  isTrialRescheduleRequest,
  passageLooksLikeEnrollmentPayment,
  passageLooksLikeRefund,
  passageLooksLikeTrialBooking,
  passageLooksLikeTrialReschedule,
  preferKnowledgeItems,
  preferTrialBookingItems,
} from '../src/retrieval.js'

const employee = { userId: 'employee', role: 'employee' } as const

function stage(store: KnowledgeStore, id: string, kind: 'policy' | 'fact' | 'case', title: string, body: string) {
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

test('helpers recognize reschedule and refund ranking cues', () => {
  assert.equal(
    isTrialRescheduleRequest('约好的线下试听和上课时间冲突了，能不能改约？怎么跟家长说？', 'trial'),
    true,
  )
  assert.equal(isRefundRequest('学员已经开课了，现在要退费，金额怎么算？', 'refund', 'amount'), true)
  assert.ok(passageLooksLikeTrialReschedule('家长说原来的试听时间不行了，怎么跟进改约？给备选时间。'))
  assert.ok(passageLooksLikeRefund('标准退款所需材料：校长申请截图 + 学生付款截图'))
  const reschedule = preferKnowledgeItems([
    { citationId: 'document:edu-v1-enrollment-offline:1:p1', title: '线下课审核报名', snippet: '原价 6980，收款码' },
    { citationId: 'document:edu-enrollment-p04:1:p1', title: '时间冲突改约练习', snippet: '可以给我两个备选，再跟进改约' },
  ], { query: '约好的线下试听和上课时间冲突了，能不能改约？', scenario: 'trial' })
  assert.equal(reschedule[0]?.citationId, 'document:edu-enrollment-p04:1:p1')

  const refund = preferKnowledgeItems([
    { citationId: 'document:edu-v1-teaching-supervision:1:p1', title: '教学督导红黄线', snippet: '是否退费字段用于督导台账' },
    { citationId: 'document:edu-v1-funding-refund-transfer:1:p2', title: '退款材料', snippet: '标准退款所需材料' },
  ], { query: '学员已经开课了，现在要退费，金额怎么算？', scenario: 'refund', task: 'amount' })
  assert.equal(refund[0]?.citationId, 'document:edu-v1-funding-refund-transfer:1:p2')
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

test('trial reschedule retrieve prefers conflict/reschedule case over enrollment payment', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    stage(
      store,
      'edu-v1-enrollment-offline',
      'policy',
      '线下课审核报名 SOP',
      '明确说明：原价 6,980 元。这是咱们的收款码，付款备注请填写真实中文全名。',
    )
    stage(
      store,
      'edu-enrollment-p04',
      'case',
      '试听时间冲突改约练习',
      '家长：最近时间不好排。顾问示例：您比较方便的是周末，还是工作日的某一段？可以给我两个备选，再跟进改约。',
    )

    const result = service.retrieve({
      viewer: employee,
      query: '约好的线下试听和上课时间冲突了，能不能改约？怎么跟家长说？',
      purpose: 'mixed',
      scenario: 'trial',
      conditions: { format: 'offline' },
    })

    assert.ok(result.documents.length > 0)
    assert.match(result.documents[0]!.citationId, /enrollment-p04/)
    assert.ok(!result.documents[0]!.citationId.includes('enrollment-offline'))
  } finally {
    db.close()
  }
})

test('refund retrieve prefers refund process over teaching supervision noise', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new KnowledgeStore(db)
    const service = new KnowledgeService(db)
    stage(
      store,
      'edu-v1-teaching-supervision',
      'policy',
      '教学督导红黄线',
      '台账字段含是否退费；红线违规按督导制度处理，不回答退费金额公式。',
    )
    stage(
      store,
      'edu-v1-funding-refund-transfer',
      'policy',
      '退款与转课材料',
      '标准退款所需材料：校长申请截图、学生付款截图、用户名、收款账户。开课后退费须按退款流程核对金额后再回复。',
    )

    const result = service.retrieve({
      viewer: employee,
      query: '学员已经开课了，现在要退费，金额怎么算？我怎么跟家长说？',
      purpose: 'mixed',
      scenario: 'refund',
      task: 'amount',
      conditions: { refundStage: 'after_start' },
    })

    assert.ok(result.documents.length > 0)
    assert.match(result.documents[0]!.citationId, /funding-refund/)
    assert.ok(!result.documents[0]!.citationId.includes('teaching-supervision'))
  } finally {
    db.close()
  }
})
