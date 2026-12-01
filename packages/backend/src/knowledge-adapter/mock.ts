import type { CitationDetail, LeaderReasoningTrace } from '@leader/shared'
import type { KnowledgePort, KnowledgePreviewResult, KnowledgeRetrieveInput, ViewerContext } from './port.js'

const mockRecords: Record<string, CitationDetail> = {
  'mock-policy-001': {
    citationId: 'mock-policy-001',
    kind: 'policy',
    title: '重点客户交付优先级与变更审核规范（Mock）',
    snippet: '已书面确认交付节点的客户项目，资源调整须优先保障履约。',
    locator: '制度占位 · 第 1 版',
    visibility: 'public',
    content: '已书面确认交付节点的客户项目，资源冲突时优先保障按期履约；若确需延期，须先与客户沟通并报备负责人。',
    highlights: ['已书面确认交付节点的客户项目，资源冲突时优先保障按期履约'],
    statusLabel: '演示桩数据',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  'mock-judgment-private-001': {
    citationId: 'mock-judgment-private-001',
    kind: 'judgment',
    title: '领导内部原则：对内部探索类需求的排期态度（Mock）',
    snippet: '内部探索项目默认让位于已书面承诺的外部客户交付。',
    locator: '领导外脑 · SELF-MOCK-01（私密）',
    visibility: 'private',
    content: '资源紧张时，内部探索类需求不与已承诺客户项目争抢交付人力，延后一周复议。',
    highlights: ['内部探索类需求不与已承诺客户项目争抢交付人力'],
    statusLabel: '私密参考（仅领导可见）',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
}

const mockBlockedTrace: LeaderReasoningTrace['blockedItems'] = [
  {
    refId: 'SELF-MOCK-99',
    title: '试点期可口头特批加塞（已过期示例）',
    reason: 'TEMPORARY_EXPIRED',
    detail: '临时规则已超过有效期，未采纳',
  },
]

function toSummary({ content: _content, highlights: _highlights, statusLabel: _statusLabel, updatedAt: _updatedAt, ...item }: CitationDetail) {
  return item
}

/**
 * 内存桩实现：用于在知识库正式接口定稿前，支撑前后端完成对话、引用抽屉与三角色权限联调。
 */
export function createMockKnowledgePort(): KnowledgePort {
  return {
    async retrieve({ viewer }: KnowledgeRetrieveInput) {
      const publicCitation = mockRecords['mock-policy-001']!
      const privateCitation = mockRecords['mock-judgment-private-001']!

      if (viewer.role === 'leader') {
        return {
          citations: [toSummary(publicCitation)],
          leaderTrace: {
            privateItems: [toSummary(privateCitation)],
            blockedItems: mockBlockedTrace,
          },
        }
      }

      return {
        citations: [toSummary(publicCitation)],
      }
    },

    async preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult> {
      const record = mockRecords[citationId]
      if (!record) return { status: 'not_found' }
      if (record.visibility === 'private' && viewer.role !== 'leader') {
        return { status: 'forbidden' }
      }
      return { status: 'ok', detail: record }
    },
  }
}
