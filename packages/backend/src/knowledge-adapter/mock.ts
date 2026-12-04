import type { CitationDetail, CitationItem, LeaderReasoningTrace } from '@leader/shared'
import type {
  EvidenceBucketStatus,
  KnowledgeEvidenceBucket,
  KnowledgePort,
  KnowledgePreviewResult,
  KnowledgeRetrieveInput,
  KnowledgeRetrieveResult,
  ViewerContext,
} from './port.js'

interface MockFixtureEntry {
  detail: CitationDetail
  keywords: string[]
  scope?: {
    campusTokens?: string[]
    format?: 'online' | 'offline'
  }
}

const mockFixtures: MockFixtureEntry[] = [
  {
    detail: {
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
    keywords: ['交付', '客户', '优先级', '资源', '冲突', '排期', '延期'],
  },
  {
    detail: {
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
    keywords: ['交付', '客户', '优先级', '资源', '冲突', '排期', '探索'],
  },
  {
    detail: {
      citationId: 'mock-policy-trial-general',
      kind: 'policy',
      title: '试听课预约前通用核对清单与两阶段审核规范',
      snippet: '预约前须核对学员年级、科目诉求、试听形式和校区／线上条件、可约时段与家长联系方式；执行顾问初审后由教务排课复核。',
      locator: '咨询教务规范 · 第 2.1 条',
      visibility: 'public',
      content:
        '试听课预约前置核对四要素：1）学员当前年级与薄弱科目；2）试听形式偏好与校区/线上条件；3）家长近期两段可约时间；4）家长接收通知的联系方式。审核采用串联两阶段：顾问初审信息完整度后，再流转教务排课复核锁定师资，严禁跳步直接口头承诺时段。',
      highlights: ['顾问初审信息完整度后，再流转教务排课复核锁定师资，严禁跳步'],
      statusLabel: '已审定通用规范',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['试听', '预约', '审核', '初审', '复核', '流程', '准备', '核对', '两阶段'],
  },
  {
    detail: {
      citationId: 'mock-policy-trial-sh-offline',
      kind: 'policy',
      title: '上海徐汇校区线下试听与改期执行细则',
      snippet: '线下试听须提前 24 小时锁定教室并下发到店签到码；改期须开课前 6 小时登记释放教室。',
      locator: '徐汇校区执行细则 · 第 3.2 条',
      visibility: 'public',
      content:
        '上海徐汇校区线下试听课：教务复核通过后提前 24 小时锁定教室并发送校区门禁/签到码；若家长申请改期，须在开课前至少 6 小时在教务单中登记变更并释放教室资源，不足 6 小时改期须同步值班教务确认空余教室。',
      highlights: ['提前 24 小时锁定教室', '开课前至少 6 小时在教务单中登记变更'],
      statusLabel: '条件生效（徐汇 / 线下）',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['试听', '线下', '徐汇', '上海', '改期', '教室', '预约'],
    scope: {
      campusTokens: ['徐汇', '上海'],
      format: 'offline',
    },
  },
  {
    detail: {
      citationId: 'mock-policy-trial-online',
      kind: 'policy',
      title: '线上直播试听执行与改期细则',
      snippet: '线上试听须于开课前 15 分钟发出直播间链接与设备自检卡；改期须提前 2 小时同步授课老师。',
      locator: '线上交付规范 · 第 1.4 条',
      visibility: 'public',
      content:
        '线上直播试听课：不占用实体教室，教务复核排定老师后，顾问应在开课前 15 分钟发送专属直播间链接与麦克风/屏幕共享自检卡；若需改期，至少提前 2 小时联系教务同步授课老师档期，可快速顺延下一可用时段。',
      highlights: ['开课前 15 分钟发送专属直播间链接', '改期至少提前 2 小时联系教务'],
      statusLabel: '条件生效（线上）',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['试听', '线上', '网课', '直播', '改期', '预约'],
    scope: {
      format: 'online',
    },
  },
  {
    detail: {
      citationId: 'mock-policy-handover-enroll',
      kind: 'policy',
      title: '顾问交接班与正式报名前置核对规范',
      snippet: '交接须留存家长核心顾虑、已沟通口径边界与下次跟进节点；报名前须核对课程包版本与退费条款。',
      locator: '咨询运营手册 · 第 4 章',
      visibility: 'public',
      content:
        '1）交接班要求：在交接记录中写明家长核心诉求、已告知边界、未完事项及约定下次联系时间，严禁口头单线转述。2）正式报名前核对：确认课程包版本、课时数、实际实付单价与退费阶梯条款由家长书面/电子确认后方可发起签约收款。',
      highlights: ['写明家长核心诉求、已告知边界、未完事项', '退费阶梯条款由家长确认后方可发起签约'],
      statusLabel: '已审定运营规范',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['交接', '交接班', '报名', '签约', '合同', '退费', '课程包', '单价'],
  },
  {
    detail: {
      citationId: 'mock-case-parent-reply',
      kind: 'case',
      title: '沟通案例：家长嫌试听审核流程慢时的安抚话术',
      snippet: '先共情家长对时间的重视，再解释两阶段核对是为了精准匹配主讲老师，给出明确反馈截止时间。',
      locator: '实战案例 · CASE-2026-03',
      visibility: 'public',
      content:
        '适用情境：家长抱怨试听还要初审+复核太麻烦。推荐答复结构：1）认可家长时间宝贵；2）说明初审和教务复核是为了核准孩子年级与薄弱点、匹配最合适的主讲老师，避免无效试听；3）承诺“今天 18:00 前反馈初审老师人选，明早 10:00 前同步最终排课确认”。',
      highlights: ['匹配最合适的主讲老师，避免无效试听', '给出两个确定的反馈时间点'],
      statusLabel: '历史有效案例',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['家长', '嫌慢', '催', '安抚', '话术', '回复', '沟通', '试听', '审核'],
  },
  {
    detail: {
      citationId: 'mock-case-promo-conflict-a',
      kind: 'case',
      title: '历史特批案例 A：周年庆大促期间老带新特批赠 2 课时',
      snippet: '去年周年庆限时活动期间，总监审批后对当周签约客户赠送了 2 节正课。',
      locator: '历史案例 · PROMO-2025-11',
      visibility: 'public',
      content: '仅适用于 2025 年周年庆当周活动窗口，且须主管书面特批，不代表日常常态优惠政策。',
      highlights: ['仅适用于活动窗口，且须主管书面特批'],
      statusLabel: '历史案例（口径受限）',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['赠课', '送课', '优惠', '折扣', '减免', '特批', '买十送二', '促销'],
  },
  {
    detail: {
      citationId: 'mock-case-promo-conflict-b',
      kind: 'case',
      title: '历史驳回案例 B：常规月度顾问自行口头答应赠课被驳回',
      snippet: '日常非活动期顾问申请额外赠课未获批准，并要求向家长澄清无当期赠课政策。',
      locator: '历史案例 · PROMO-2026-01',
      visibility: 'public',
      content: '非官方活动期所有额外赠课与价格减免申请均被驳回，严禁顾问绕过书面审批先答应家长。',
      highlights: ['严禁顾问绕过书面审批先答应家长'],
      statusLabel: '历史案例（口径冲突）',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['赠课', '送课', '优惠', '折扣', '减免', '特批', '买十送二', '促销'],
  },
  {
    detail: {
      citationId: 'mock-judgment-private-002',
      kind: 'judgment',
      title: '领导内部原则：未落盘正式活动制度的优惠/赠课一律不得先承诺',
      snippet: '顾问为促单先口头送课时最容易引发退费扯皮，宁可慢半天等审批也不许先松口。',
      locator: '领导外脑 · SELF-MOCK-02（私密）',
      visibility: 'private',
      content: '任何涉及赠课、折扣、减免的外承诺必须有当期正式书面活动文件或领导本人书面确认，历史上个案特批不可当成常态依据。',
      highlights: ['宁可慢半天等审批也不许先松口'],
      statusLabel: '私密参考（仅领导可见）',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    keywords: ['赠课', '送课', '优惠', '折扣', '减免', '特批', '买十送二', '促销'],
  },
]

const mockBlockedTrace: LeaderReasoningTrace['blockedItems'] = [
  {
    refId: 'SELF-MOCK-99',
    title: '试点期可口头特批加塞（已过期示例）',
    reason: 'TEMPORARY_EXPIRED',
    detail: '临时规则已超过有效期，未采纳',
  },
]

const mockRecordMap: Record<string, CitationDetail> = Object.fromEntries(
  mockFixtures.map((entry) => [entry.detail.citationId, entry.detail]),
)

function toSummary({
  content: _content,
  highlights: _highlights,
  statusLabel: _statusLabel,
  updatedAt: _updatedAt,
  ...item
}: CitationDetail): CitationItem {
  return item
}

function matchesScope(
  entry: MockFixtureEntry,
  conditions: KnowledgeRetrieveInput['conditions'],
): { matched: boolean; blockedReason?: string } {
  if (!entry.scope) return { matched: true }
  const format = conditions?.format
  const campus = conditions?.campus

  if (entry.scope.format && format && entry.scope.format !== format) {
    return {
      matched: false,
      blockedReason: `CONDITION_FORMAT_MISMATCH: 需要 ${entry.scope.format}，当前为 ${format}`,
    }
  }
  if (entry.scope.format && !format) {
    return {
      matched: false,
      blockedReason: `CONDITION_FORMAT_MISSING: 适用形式 ${entry.scope.format} 未明确`,
    }
  }
  if (entry.scope.campusTokens && entry.scope.campusTokens.length > 0) {
    if (!campus) {
      return {
        matched: false,
        blockedReason: 'CONDITION_CAMPUS_MISSING: 校区条件未明确',
      }
    }
    const campusHit = entry.scope.campusTokens.some((token) => campus.includes(token))
    if (!campusHit) {
      return {
        matched: false,
        blockedReason: `CONDITION_CAMPUS_MISMATCH: 仅适用 ${entry.scope.campusTokens.join('/')}，当前为 ${campus}`,
      }
    }
  }
  return { matched: true }
}

function isPromoConflictQuery(query: string): boolean {
  return /赠课|送课|优惠|折扣|减免|买十送|买一送|特批|返现|促销/.test(query)
}

function isTrialExecutionQuery(query: string): boolean {
  return (
    /试听|改期|约课|预约/.test(query) &&
    /怎么约|怎么改|怎么办理|怎么安排|怎么走|怎么弄|流程|细则|规则|准备|条件|多久|提前|释放|需要什么/.test(query)
  )
}

function detectMissingTrialConditions(
  query: string,
  conditions: KnowledgeRetrieveInput['conditions'],
  directBooking: boolean,
): string[] {
  if (!directBooking && !isTrialExecutionQuery(query)) return []
  const missing: string[] = []
  if (!conditions?.format) {
    missing.push('format')
  }
  if (!conditions?.campus && conditions?.format !== 'online') {
    missing.push('campus')
  }
  return missing
}

/**
 * 内存桩实现：用于在知识库正式接口定稿前，支撑前后端完成对话、引用抽屉与三角色权限联调。
 */
export function createMockKnowledgePort(): KnowledgePort {
  return {
    async retrieve({ viewer, query, conditions, purpose, scenario, task }: KnowledgeRetrieveInput): Promise<KnowledgeRetrieveResult> {
      const normalizedQuery = query.trim()
      const blockedItems: LeaderReasoningTrace['blockedItems'] = []

      // 优先保持原资源冲突示例（兼容既有测试与默认兜底）
      const promoConflict = isPromoConflictQuery(normalizedQuery)
      const directBooking = scenario === 'trial' && task === 'booking'
      const missingConditions = promoConflict ? [] : detectMissingTrialConditions(normalizedQuery, conditions, directBooking)

      const matchedPublic: Array<{ item: CitationItem; bookingMatch: boolean; score: number }> = []
      const matchedPrivate: CitationItem[] = []

      for (const entry of mockFixtures) {
        const keywordScore = entry.keywords.reduce(
          (acc, keyword) => (normalizedQuery.includes(keyword) ? acc + 1 : acc),
          0,
        )
        if (keywordScore === 0) continue

        const scopeCheck = matchesScope(entry, conditions)
        if (!scopeCheck.matched) {
          blockedItems.push({
            refId: entry.detail.citationId,
            title: entry.detail.title,
            reason: scopeCheck.blockedReason ?? 'CONDITION_MISMATCH',
          })
          continue
        }

        if (entry.detail.visibility === 'private') {
          matchedPrivate.push(toSummary(entry.detail))
        } else {
          const scopeSpecificity = Number(Boolean(entry.scope?.format)) + Number(Boolean(entry.scope?.campusTokens?.length))
          matchedPublic.push({
            item: toSummary(entry.detail),
            bookingMatch: directBooking && entry.detail.citationId === 'mock-policy-trial-general',
            score: keywordScore + 2 * scopeSpecificity,
          })
        }
      }

      // 未命中任何关键字时不强行凑无关制度，交由上层进入低把握度/追问或人工复核环节
      const rankedPublic = matchedPublic.sort((a, b) =>
        Number(b.bookingMatch) - Number(a.bookingMatch) || b.score - a.score,
      ).map(entry => entry.item)
      const citations = purpose === 'fact' ? rankedPublic.filter(item => item.kind === 'fact') : rankedPublic
      const documents = citations.filter((item) => item.kind === 'policy' || item.kind === 'fact')
      const memories = citations.filter((item) => item.kind === 'case' || item.kind === 'judgment')

      const policyBucket: EvidenceBucketStatus =
        promoConflict
          ? { status: 'no_match' }
          : missingConditions.length > 0
            ? { status: 'missing_conditions', missingConditions }
            : documents.length > 0
              ? { status: 'candidates' }
              : { status: 'no_match' }

      const caseBucket: EvidenceBucketStatus =
        memories.length > 0 ? { status: 'candidates' } : { status: 'no_match' }

      const evidence: Partial<Record<KnowledgeEvidenceBucket, EvidenceBucketStatus>> =
        purpose === 'fact'
          ? { fact: { status: documents.length > 0 ? 'candidates' : 'no_match' } }
          : purpose === 'case'
          ? { case: caseBucket }
          : purpose === 'policy'
            ? { policy: policyBucket }
            : { policy: policyBucket, case: caseBucket }

      const result: KnowledgeRetrieveResult = {
        citations,
        documents,
        memories,
        matchStatus: citations.length > 0 ? 'candidates' : 'no_match',
        evidence,
      }

      if (missingConditions.length > 0) {
        result.missingConditions = missingConditions
      }

      if (promoConflict) {
        result.conflictDetected = true
        result.conflictSummary = '历史案例 A（周年庆特批赠 2 课时）与案例 B（常规月度驳回赠课）口径冲突，且缺少当期已审定正式赠课制度。'
      }

      if (viewer.role === 'leader' || viewer.role === 'admin') {
        result.leaderTrace = {
          privateItems: matchedPrivate,
          blockedItems: [...blockedItems, ...mockBlockedTrace],
        }
      }

      return result
    },

    async preview(viewer: ViewerContext, citationId: string): Promise<KnowledgePreviewResult> {
      const record = mockRecordMap[citationId]
      if (!record) return { status: 'not_found' }
      if (record.visibility === 'private' && viewer.role !== 'leader' && viewer.role !== 'admin') {
        return { status: 'forbidden' }
      }
      return { status: 'ok', detail: record }
    },
  }
}
