import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessUpload } from '../src/agent/material-hygiene.js'

test('upload pre-check rejects manifests and internal vouchers without business word lists', () => {
  const directory = '- [基础资料](./a) · 16 张截图\n- [朋友圈培训](./b) · 3 张截图'
  const manifest = assessUpload('教务截图脱敏稿.md', directory)
  assert.equal(manifest.decision, 'reject')
  assert.equal(manifest.reason, 'manifest')
  assert.equal(manifest.hygieneSummary.links, 2)

  const voucher = '《资金申请表》\n【购买物资】\n复读机申请 36×28=1008元\n【用途】激活。\n【申请人】'
  assert.equal(assessUpload('基础资料.txt', voucher).reason, 'voucher')
  assert.equal(assessUpload('聊天.txt', '请领导审批一下').reason, 'voucher')
  assert.equal(assessUpload('空.txt', ' \n*22:52:41*\n').reason, 'noise')
})

test('upload pre-check accepts ordinary policy text and explained handover guidance', () => {
  const policy = assessUpload('退费标准.md', '# 退费标准\n\n退款申请需要提交审批，材料包括申请表和缴费凭证。')
  assert.equal(policy.decision, 'accept')
  const handover = assessUpload('交接说明.txt', '转交给教务处理前，要先核对交接清单和责任人。')
  assert.equal(handover.decision, 'accept')
  assert.equal(handover.hygieneSummary.lines, 1)
  const chat = ['- **老师** 你好', '- **学生** 好的', '- **老师** 学费 6580 元', ...Array(20).fill('- **老师** 需要先确认学员情况，再安排试听。'),
    '- 【申请人】已隐去'].join('\n')
  assert.equal(assessUpload('聊天记录.txt', chat).decision, 'accept')
})
