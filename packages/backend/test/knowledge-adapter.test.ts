import assert from 'node:assert/strict'
import test from 'node:test'
import { createMockKnowledgePort } from '../src/knowledge-adapter/mock.js'

test('mock knowledge port isolates private citations and reasoning trace by viewer role', async () => {
  const port = createMockKnowledgePort()

  const employeeResult = await port.retrieve({
    viewer: { userId: 'u-emp', role: 'employee' },
    query: '资源冲突怎么排期？',
  })
  assert.equal(employeeResult.citations.length, 1)
  assert.equal(employeeResult.citations[0]?.visibility, 'public')
  assert.equal(employeeResult.leaderTrace, undefined)

  const leaderResult = await port.retrieve({
    viewer: { userId: 'u-lead', role: 'leader' },
    query: '资源冲突怎么排期？',
  })
  assert.equal(leaderResult.citations.length, 1)
  assert.equal(leaderResult.leaderTrace?.privateItems.length, 1)
  assert.equal(leaderResult.leaderTrace?.blockedItems.length, 1)

  const empPrivatePreview = await port.preview({ userId: 'u-emp', role: 'employee' }, 'mock-judgment-private-001')
  assert.deepEqual(empPrivatePreview, { status: 'forbidden' })

  const adminResult = await port.retrieve({
    viewer: { userId: 'u-adm', role: 'admin' },
    query: '资源冲突怎么排期？',
  })
  assert.equal(adminResult.leaderTrace, undefined)

  const adminPrivatePreview = await port.preview({ userId: 'u-adm', role: 'admin' }, 'mock-judgment-private-001')
  assert.deepEqual(adminPrivatePreview, { status: 'forbidden' })

  const leaderPrivatePreview = await port.preview({ userId: 'u-lead', role: 'leader' }, 'mock-judgment-private-001')
  assert.equal(leaderPrivatePreview.status, 'ok')

  const missingPreview = await port.preview({ userId: 'u-lead', role: 'leader' }, 'does-not-exist')
  assert.deepEqual(missingPreview, { status: 'not_found' })
})
