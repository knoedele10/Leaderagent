import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelGateway, createModelSettingsStore } from '../src/agent/index.js'
import { cloudBusinessReply } from '../src/agent/cloud-presentation.js'
import type { CitationItem } from '@leader/shared'
import { cleanEvidenceLine, answerEvidence } from '../src/agent/evidence-text.js'

const original = { conclusion: '先完成交接核对。', steps: ['把交接事项写清楚。'] }

async function polish(reply: unknown, base = original) {
  const store = createModelSettingsStore()
  store.save({ provider: 'deepseek', apiKey: 'fixture-key', modelId: 'deepseek-flash' })
  const gateway = createModelGateway(() => store.getGatewayConfig(), async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] }))
  return cloudBusinessReply({ prompt: '交接怎么处理？', gateway }, 'evidence', base, true)
}

test('list numbering is presentation and does not trip the quantity gate', async () => {
  const listed = await polish({ conclusion: '1. 先完成交接核对。', steps: ['⟦SOURCE_1⟧'] })
  assert.equal(listed.value?.conclusion, '1. 先完成交接核对。')
  assert.deepEqual(listed.value?.steps, original.steps)
})

test('invented or dropped business quantities still fall back to the local draft', async () => {
  for (const reply of [
    { conclusion: '要在 300 元额度内完成交接核对。', steps: ['⟦SOURCE_1⟧'] },
    { conclusion: '明天 9 点前完成交接核对。', steps: ['⟦SOURCE_1⟧'] },
  ]) assert.deepEqual(await polish(reply), { reason: 'gate_rejected' })

  const timed = { conclusion: '交接待办要在 24 小时内完成。', steps: ['把交接事项写清楚。'] }
  assert.deepEqual(await polish({ conclusion: '交接待办请尽快完成。', steps: ['⟦SOURCE_1⟧'] }, timed), { reason: 'gate_rejected' })
  const kept = await polish({ conclusion: '交接待办要在 24 小时内完成，并写清责任。', steps: ['⟦SOURCE_1⟧'] }, timed)
  assert.equal(kept.value?.conclusion, '交接待办要在 24 小时内完成，并写清责任。')
})

test('ordinary OCR confusion at sentence-final positions is normalised, fragments are dropped', () => {
  assert.equal(cleanEvidenceLine('那这样是否 0K 哦', true), '那这样是否 OK 哦')
  assert.equal(cleanEvidenceLine('0K吗', true), 'OK吗')
  assert.equal(cleanEvidenceLine('可以先 0K 的', true), '可以先 OK 的')
  assert.equal(cleanEvidenceLine('⺀⺂ 老师 好', true), '')
  assert.equal(cleanEvidenceLine('正常的交接说明应写清责任人和时间。', true), '正常的交接说明应写清责任人和时间。')
})

test('a multi-line form record is removed whole, while explanation beside it survives', () => {
  const form = ['*22:52:41*', '《校区资金申请表》', '【购买物资】', '线下复读机申请 36×28=1008元',
    '【用途】会员激活。', '【申请人】', '【申请时间】2026.10.08', '同意'].join('\n')
  const record: CitationItem = { citationId: 'record-2', kind: 'fact', title: '基础资料', visibility: 'public', snippet: form }
  assert.equal(answerEvidence(record), null)
  const mixed = '试听申请表用于提前了解学员基础。\n【申请人】\n【申请时间】\n36×28=1008元\n审批通过后再联系家长。'
  const kept = answerEvidence({ ...record, snippet: mixed })
  assert.match(kept?.snippet ?? '', /提前了解学员基础/)
  assert.match(kept?.snippet ?? '', /审批通过后再联系家长/)
  assert.doesNotMatch(kept?.snippet ?? '', /1008|【申请人】/)
})
