import type { RiskFlag } from '@leader/shared'
import type { KnowledgeConditions, KnowledgePurpose } from '../knowledge-adapter/port.js'

export type TurnIntent = 'social' | 'realtime_record' | 'policy' | 'case' | 'mixed'

export type RealtimeQueryKind = 'schedule_slots' | 'payment_order'

export interface UnderstandResult {
  intent: TurnIntent
  purpose: KnowledgePurpose
  requiresOfficialPolicy: boolean
  realtimeKind?: RealtimeQueryKind
  topicReset: boolean
  isUnderspecified: boolean
  conditions: KnowledgeConditions
  riskFlags: RiskFlag[]
}

const KNOWN_CAMPUS_PATTERNS: Array<{ pattern: RegExp; canonical: string }> = [
  { pattern: /(上海)?徐汇(校区|教学点)?/, canonical: '上海徐汇校区' },
  { pattern: /(上海)?浦东(校区|教学点)?/, canonical: '上海浦东校区' },
  { pattern: /(北京)?海淀(校区|教学点)?/, canonical: '北京海淀校区' },
  { pattern: /(杭州)?滨江(校区|教学点)?/, canonical: '杭州滨江校区' },
]

const BUSINESS_KEYWORD_PATTERN =
  /试听|约课|预约|改期|初审|复核|审核|交接|换班|请假|报名|退费|退课|合同|赠课|送课|优惠|折扣|特批|减免|名额|空位|余量|排课|付款|转账|订单|缴费|截图|客户|交付|优先级|资源|延期|人事|招聘|辞退/

const SPECIFIC_TOPIC_PATTERN =
  /试听|初审|复核|改期|交接|换班|换.{0,3}班主任|转班|转岗|换岗|接手|接班|报名|签约|退费|课程包|赠课|送课|优惠|折扣|交付|排期|探索|嫌慢/

const VAGUE_REQUEST_PATTERN =
  /怎么办|怎么弄|怎么处理|怎么回|怎么说|咋办|咋回|能批吗|能答应吗|可以吗|行不行|不满意|生气|投诉|反悔|出事|卡住|救命/

const POLICY_KEYWORD_PATTERN =
  /规范|制度|流程|怎么约|怎么弄|怎么处理|怎么办理|规则|要求|前置|核对|交接|改期|审核|初审|复核|报名|退费|交付|优先级|资源|延期|准备什么/

const OFFICIAL_POLICY_PATTERN = /制度|规定|规章|章程|规程|条文|条款|书面依据|报销标准|正式.{0,4}(?:流程|规则|规范)|第\s*[一二三四五六七八九十百\d]+\s*条/

const CASE_KEYWORD_PATTERN = /家长|嫌|催|安抚|话术|怎么回|怎么跟.*说|怎么回复|案例|先例|赠课|送课|优惠|折扣|不满意|投诉/

export function isTopicReset(prompt: string): boolean {
  return /换个问题|另外问个事|顺便再问一个别的|先不聊这个/.test(prompt)
}

function detectFormat(prompt: string): 'online' | 'offline' | undefined {
  if (/改成?线上|换成?线上|走线上|线上试听|网课|直播/.test(prompt)) {
    return 'online'
  }
  if (/改成?线下|换成?线下|走线下|线下试听|到店|到校区|面授/.test(prompt)) {
    return 'offline'
  }
  return undefined
}

function detectCampus(prompt: string): string | undefined {
  for (const item of KNOWN_CAMPUS_PATTERNS) {
    if (item.pattern.test(prompt)) {
      return item.canonical
    }
  }
  const genericCampus = prompt.match(/([\u4e00-\u9fa5]{2,6}校区)/)
  return genericCampus?.[1]
}

function detectRealtimeKind(prompt: string): RealtimeQueryKind | undefined {
  if (
    /(付款|转账|支付|缴费|收款).*(截图|成功|到账|查一下|核对|确认)|(截图).*(报名|到账|成功|确认)|(订单状态|缴费记录|是否到账|有没有报名成功)/.test(
      prompt,
    )
  ) {
    return 'payment_order'
  }
  if (
    /(周末|周六|周日|今天|明天|这周|本周|下周|今晚|周[一二三四五六日天]).*(名额|余量|空位|空档|还能约|满没满|满了吗|排课)|(还有几个名额|排期空档|老师档期|教室余量)/.test(
      prompt,
    )
  ) {
    return 'schedule_slots'
  }
  return undefined
}

function detectRiskFlags(prompt: string, realtimeKind?: RealtimeQueryKind): RiskFlag[] {
  const flags = new Set<RiskFlag>()
  if (
    realtimeKind === 'payment_order' ||
    /退费|退款|折扣|减免|优惠|返现|报销|收款|转账|付款|价格|单价|赔付|违约金/.test(prompt)
  ) {
    flags.add('money')
  }
  if (/辞退|开除|调岗|降薪|晋升|绩效|编制|人事/.test(prompt)) {
    flags.add('personnel')
  }
  if (/答应|承诺|跟客户说|回复家长|对外发|签字|盖章|签约|保证|赠课|送课|特批|延期/.test(prompt)) {
    flags.add('external_commitment')
  }
  if (/不可逆|作废|注销|永久删除|解约|退费|清退/.test(prompt)) {
    flags.add('irreversible')
  }
  return [...flags]
}

export function analyzeTurn(input: {
  prompt: string
  previousConditions?: KnowledgeConditions
}): UnderstandResult {
  const prompt = input.prompt.trim()
  const reset = isTopicReset(prompt)
  const baseConditions: KnowledgeConditions = reset ? {} : { ...(input.previousConditions ?? {}) }

  const explicitCampus = detectCampus(prompt)
  const explicitFormat = detectFormat(prompt)

  const conditions: KnowledgeConditions = { ...baseConditions }
  if (explicitCampus) {
    conditions.campus = explicitCampus
  }
  if (explicitFormat) {
    conditions.format = explicitFormat
  }

  const realtimeKind = detectRealtimeKind(prompt)
  const riskFlags = detectRiskFlags(prompt, realtimeKind)

  if (realtimeKind) {
    return {
      intent: 'realtime_record',
      purpose: 'mixed',
      requiresOfficialPolicy: false,
      realtimeKind,
      topicReset: reset,
      isUnderspecified: false,
      conditions,
      riskFlags,
    }
  }

  const isGreetingLike =
    prompt.length <= 24 &&
    /^(你好|您好|嗨|哈喽|在吗|有人吗|早上好|下午好|晚上好|谢谢|感谢|明白|好的|收到|你是谁)[！!。,.，\s]*$/i.test(
      prompt,
    ) &&
    !BUSINESS_KEYWORD_PATTERN.test(prompt)

  if (isGreetingLike) {
    return {
      intent: 'social',
      purpose: 'mixed',
      requiresOfficialPolicy: false,
      topicReset: reset,
      isUnderspecified: false,
      conditions,
      riskFlags: [],
    }
  }

  const requiresOfficialPolicy = OFFICIAL_POLICY_PATTERN.test(prompt)
  const hasSpecificAnchor = requiresOfficialPolicy || SPECIFIC_TOPIC_PATTERN.test(prompt)
  const isUnderspecified = !hasSpecificAnchor && (prompt.length <= 20 || VAGUE_REQUEST_PATTERN.test(prompt))

  const hitsPolicy = POLICY_KEYWORD_PATTERN.test(prompt)
  const hitsCase = CASE_KEYWORD_PATTERN.test(prompt)

  if (requiresOfficialPolicy) {
    return { intent: 'policy', purpose: 'policy', requiresOfficialPolicy, topicReset: reset,
      isUnderspecified, conditions, riskFlags }
  }
  if (hitsPolicy && hitsCase) {
    return {
      intent: 'mixed',
      purpose: 'mixed',
      requiresOfficialPolicy,
      topicReset: reset,
      isUnderspecified,
      conditions,
      riskFlags,
    }
  }
  if (hitsCase) {
    return {
      intent: 'case',
      purpose: 'case',
      requiresOfficialPolicy,
      topicReset: reset,
      isUnderspecified,
      conditions,
      riskFlags,
    }
  }
  return {
    intent: 'policy',
    purpose: 'policy',
    requiresOfficialPolicy,
    topicReset: reset,
    isUnderspecified,
    conditions,
    riskFlags,
  }
}
