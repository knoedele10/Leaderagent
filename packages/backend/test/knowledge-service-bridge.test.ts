import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createKnowledgeServicePort } from '../src/knowledge-adapter/service-bridge.js'

const doc = { citationId: 'document:trial:v1:p2', kind: 'policy', title: '试听规则', text: '核查原文，不使用旧口径。',
  locator: '改期', visibility: 'public', version: 'v1' } as const
const privateCase = { citationId: 'memory:private:2', kind: 'case', title: '保密原则', text: '内部', visibility: 'private' } as const

test('service adapter maps real text fields and checks permissions on every preview', async () => {
  let withdrawn = false
  let seenRole = ''
  const adapter = createKnowledgeServicePort({
    retrieve({ viewer }) {
      seenRole = viewer.role
      return { documents: withdrawn ? [] : [doc], memories: [privateCase],
        evidence: { policy: { status: withdrawn ? 'no_match' : 'candidates' } } }
    },
    preview(_viewer, id) {
      if (id === privateCase.citationId) return { status: 'ok', detail: privateCase }
      if (withdrawn) return { status: 'not_found' }
      return { status: 'ok', detail: doc }
    },
  })
  const viewer = { userId: 'viewer', role: 'admin' } as const
  const result = await adapter.retrieve({ viewer, query: '试听', purpose: 'policy' })
  assert.equal(seenRole, 'employee')
  assert.equal(result.citations[0]?.snippet, doc.text)
  assert.equal(result.leaderTrace, undefined)
  assert.deepEqual(await adapter.preview(viewer, privateCase.citationId), { status: 'forbidden' })
  const detail = await adapter.preview(viewer, doc.citationId)
  assert.equal(detail.status === 'ok' && detail.detail.content, doc.text)
  withdrawn = true
  assert.deepEqual(await adapter.preview(viewer, doc.citationId), { status: 'not_found' })
  assert.equal((await adapter.retrieve({ viewer, query: '试听', purpose: 'policy' })).evidence?.policy?.status, 'no_match')
})
