import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { KnowledgeService, KnowledgeStore, openDatabase } from '@leader/knowledge'

export const publicCite = 'document:ui-pilot-refund:1:p1'
export const privateCite = 'document:ui-pilot-refund:1:p2'
export const pilotQuestion = '开课前这笔退款能退多少？'

export async function prepareUiFixture(root: string) {
  const knowledgeDbPath = join(root, 'knowledge.sqlite')
  const dbPath = join(root, 'workbench.sqlite')
  const brainDir = join(root, 'brain')
  const manifest = join(root, 'pilot.json')
  const db = openDatabase(knowledgeDbPath)
  try {
    const store = new KnowledgeStore(db), service = new KnowledgeService(db)
    store.stageMarkdown(`---
id: ui-pilot-refund
version: 1
title: 退款办理标准
source: 合成验收资料
status: reviewed
kind: policy
category: 办理规范与异常处理
---

## 开课前金额

开课前已付费的课程，可凭缴费凭证按原支付方式申请全额退费。

## 内部复核

私密复核用例：雪豹暗号只在授权的模拟原文里出现。
`)
    service.stageRules([
      { citationId: publicCite, scenario: 'refund', task: 'amount', appliesWhen: { refundStage: ['before_start'] } },
      { citationId: privateCite, scenario: 'refund', task: 'escalation', visibility: 'private' },
    ])
    store.publishDocuments([{ documentId: 'ui-pilot-refund', version: '1' }])
  } finally { db.close() }
  await writeFile(manifest, JSON.stringify([{
    id: 'ui-pilot', mode: 'evidence', query: pilotQuestion, purpose: 'policy', scenario: 'refund', task: 'amount',
    conditions: { refundStage: 'before_start' }, expectedCitationIds: [publicCite],
  }]))
  return { knowledgeDbPath, dbPath, brainDir, manifest }
}
