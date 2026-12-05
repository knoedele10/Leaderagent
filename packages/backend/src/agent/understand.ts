import type { RiskFlag } from '@leader/shared'
import type { KnowledgeConditions, KnowledgePurpose } from '../knowledge-adapter/port.js'
import { selectedCampus } from './ask-clarify.js'
import { activeTurnRequest, detectTurnFocus, hasSubstantiveTask, isConfusionPrompt, isIntroductionGreeting,
  isLearnerRecordQuery, isLeaveCalculationSupplement, isRecordProcedureQuery, type TurnFocus } from './turn-intents.js'

export type TurnIntent = 'social' | 'realtime_record' | KnowledgePurpose
export type RealtimeQueryKind = 'schedule_slots' | 'payment_order' | 'refund_status' | 'learner_record'
export type SocialIntent = 'greeting' | 'encouragement' | 'morning' | 'afternoon' | 'evening' | 'presence' | 'thanks' | 'acknowledgment' | 'identity'

export interface UnderstandResult {
  intent: TurnIntent; purpose: KnowledgePurpose; requiresOfficialPolicy: boolean; scenario?: string; task?: string
  focus?: TurnFocus; realtimeKind?: RealtimeQueryKind; socialIntent?: SocialIntent; topicReset: boolean
  isUnderspecified: boolean; isContextlessOpening?: boolean; conditions: KnowledgeConditions; riskFlags: RiskFlag[]
}

const KNOWN_CAMPUS_PATTERNS: Array<{ pattern: RegExp; canonical: string }> = [
  { pattern: /(上海)?徐汇(校区|教学点)?/, canonical: '上海徐汇校区' },
  { pattern: /(上海)?浦东(校区|教学点)?/, canonical: '上海浦东校区' },
  { pattern: /(北京)?海淀(校区|教学点)?/, canonical: '北京海淀校区' },
  { pattern: /(杭州)?滨江(校区|教学点)?/, canonical: '杭州滨江校区' },
  { pattern: /(广州)?天河(校区|教学点)?/, canonical: '广州天河校区' },
]

const VALUE_OBJECTION = /价格(?:太|偏)?高|嫌.{0,3}贵|觉得.{0,4}贵|太贵|贵不贵|有点贵|偏贵|值不值得|真的值得|值不值|性价比|跟同行比|同行对比|和同行比|对比别[人家]|和别[人家]比|跟别[人家]比|别[人家].{0,4}便宜|同行.{0,4}便宜|外面.{0,4}便宜|基础.{0,4}差|不敢开口|跟不上|能不能跟上|适不适合|听不懂|没学过|零基础/
const MONETARY_RISK = /退费|退款|折扣|打折|减免|优惠|返现|报销|收款|转账|付款|赔付|违约金|赠课|送课|特批|砍价|让利|补差|免费送|补偿|私教|免费|退一半|退.{0,4}学费|(?:能|可以|给|再|降|减|少|算|让|优惠|想).{0,4}便宜|便宜\s*(?:点|一点|些|一些|\d+|几[十百千]|多少|吗|行不行|可以吗)/

const SCENARIOS: Array<{ id: string; pattern: RegExp }> = [
  { id: 'refund', pattern: /退款|退费|退课|退一半|退.{0,4}学费|(?:(?:剩下|剩余|剩的|没上完).{0,8}(?:钱|费用).{0,6}(?:退|拿回来))/ },
  { id: 'invoice', pattern: /发票|开票|收据|票据|单位报销|公对公报销/ },
  { id: 'agreement', pattern: /电子协议|合同|签约|签署协议/ },
  { id: 'transfer', pattern: /转课|换班|调班|退补差|转班/ },
  { id: 'trial', pattern: /试听|体验课|体验一节|体验一下|感受(?:一节|一下|看看)|(?:先|想).{0,5}(?:试一节|感受一下课堂)/ },
  { id: 'payment', pattern: /付款|转账|支付|缴费|收款|入账|到账|订单状态/ },
  { id: 'enrollment', pattern: /报名|入班|办理入学|咨询审核|注册学员/ },
  { id: 'referral', pattern: /转介绍|朋友圈|私域|(?:老|在读|已有)学员.{0,5}(?:推荐|介绍)/ },
  { id: 'handover', pattern: /交接|晨读移交|换老师.*移交|换.{0,3}班主任|转岗|换岗|接手|接班/ },
  { id: 'teaching_supervision', pattern: /督导|巡班|红线|黄线|教师考核|老师.{0,3}迟到/ },
  { id: 'training', pattern: /新人培养|新人自学|导师陪练|新员工.{0,6}(?:培训|入职)/ },
  { id: 'inventory', pattern: /仓库|库房|教具|物资|盘点/ },
  { id: 'family_communication', pattern: new RegExp(`家长沟通|家长建联|沟通话术|异议处理|不敢.{0,4}开口|白花钱|没进步|没效果|稳住情绪|安抚|家长反馈|走神|坐不住|不爱说话|不太说话|群打卡|口语打卡|${VALUE_OBJECTION.source}`) },
  { id: 'course_service', pattern: /班型|课程体系|开班服务|有哪些课程|多少课时|课程报价|口语考核/ },
]

const POLICY_QUESTION = /规范|制度|流程|怎么约|怎么办理|规则|标准|要求|前置|怎么归档|如何归档|保存归档|怎么保存|如何保存|要交什么|需要.{0,8}(?:材料|资料|凭证)|准备.{0,6}(?:材料|资料|凭证)|提交.{0,6}(?:材料|资料|凭证)|材料清单|怎么(?:处理|计算|核算)|如何(?:处理|计算|核算)|能退多少|扣多少|怎么(?:开发票|开票)|提前多久/
const OFFICIAL_POLICY_PATTERN = /制度|规定|规章|章程|规程|条文|条款|书面依据|报销标准|正式.{0,4}(?:流程|规则|规范)|第\s*[一二三四五六七八九十百\d]+\s*条/
const CASE_QUESTION = /话术|怎么回|怎么跟.*说|怎么回复|如何回复|怎么安抚|案例|先例|回复模板|写.{0,4}(?:回复|草稿)|拟.{0,4}(?:回复|草稿)|怎么(?:给家长|跟家长|引导|带动|沟通|建议|接(?:才|话|住)|回应)|如何回应|不冷场|(?:怎么|如何|开启|自然).{0,5}(?:破冰|回访|唤醒)|建立信任|(?:怎么|如何).{0,5}开场|未成交|没成交|没报名|掉单|卡点/
const FACT_QUESTION = /有哪些课程|都有哪些班型|课程体系|开班服务|(?:有哪些|列出|包括什么|登记哪些).{0,8}(?:内容|字段|项目|服务)|包含什么|(?:字段|内容|信息).{0,6}(?:有哪些|是什么|有什么)|教具借还登记[？?。]*$|首课家长建联[？?。]*$|督导数据登记字段[？?。]*$/
const LEGACY_POLICY_TOPIC = /核对|交接|改期|审核|初审|复核|报名|退费|交付|优先级|资源|延期|赠课|送课|优惠|折扣|特批|补偿|私教|免费/
export const TALK_TRACK_REQUEST = /话术|怎么开头|怎么开口|怎么起头|怎么说|教我怎么|教我说|比如说|举个例子|给个例子|示范一下|怎么回|怎么接话|怎么跟.*说|探.{0,3}态度|怕.{0,12}(?:情绪|威胁|弄僵|生气|反感|排斥)|有压力|气氛弄僵|打消.*顾虑|展开说说/u
const VAGUE_REQUEST = /怎么办|怎么弄|怎么回|怎么说|咋办|咋回|能批吗|能答应吗|可以吗|行不行|不满意|生气|投诉|反悔|出事|卡住|救命/
const SOCIAL_INTENTS: ReadonlyMap<string, SocialIntent> = new Map([
  ['你好', 'greeting'], ['您好', 'greeting'], ['嗨', 'greeting'], ['哈喽', 'greeting'],
  ['hi', 'greeting'], ['hello', 'greeting'], ['hey', 'greeting'], ['thanks', 'thanks'], ['thank you', 'thanks'], ['ok', 'acknowledgment'],
  ['早上好', 'morning'], ['早安', 'morning'], ['下午好', 'afternoon'], ['晚上好', 'evening'],
  ['在吗', 'presence'], ['有人吗', 'presence'], ['谢谢', 'thanks'], ['谢谢你', 'thanks'], ['感谢', 'thanks'],
  ['明白', 'acknowledgment'], ['好的', 'acknowledgment'], ['收到', 'acknowledgment'], ['你是谁', 'identity'],
])

function detectSocialIntent(prompt: string): SocialIntent | undefined {
  return SOCIAL_INTENTS.get(prompt.normalize('NFKC').trim().replace(/[\p{P}\p{S}\s\uFE0F\u200D]+$/u, '').toLowerCase())
    ?? (isIntroductionGreeting(prompt) ? 'encouragement' : undefined)
}
const TOPIC_RESET = /换个问题|换个话题|另一个(?:家长|学员|订单|校区)|另一笔|另外(?:问|想问)(?:一[个下]|件)?|顺便再问一个别的|先不聊这个/
const CONDITION_LABEL = /^(?:课程类型|课程类别|班型|学员类型|学员范围|学员类别)[：:]\s*[^，。？?,\s]{1,24}[。]?$/
const CONTEXTLESS_OPENING = /^(?:我?(?:碰到|遇到|有)(?:个|点|一个|一些)?问题|我?(?:想|要)(?:问(?:你)?(?:一下|一件事|(?:一个|个)?问题)?|请教(?:你)?(?:一下|(?:一个|个)?问题)?)|(?:请|能|可以|能不能|可不可以)?(?:帮|给)我(?:看看|看一下|看下|分析一下|想一下|瞧瞧))(?:吧|吗|么|好吗)?$/u

function isBareOpening(prompt: string): boolean {
  const text = prompt.normalize('NFKC').replace(/[\p{P}\p{S}\s\uFE0F\u200D]+/gu, '')
    .replace(/^(?:(?:你好|您好|早上好|早安|下午好|晚上好|嗨|哈喽|在吗|换个问题|换个话题|请问))+/u, '')
  return (!text && !detectSocialIntent(prompt)) || CONTEXTLESS_OPENING.test(text)
    || /^(?:我?(?:有个|有件)事想问(?:你)?|(?:能|请|可以)?帮我(?:个|一个)忙|(?:想)?咨询一下)(?:吗|吧)?$/u.test(text)
}

const PREDICATE_SCENARIOS = ['handover', 'refund', 'transfer', 'agreement', 'payment', 'invoice'] as const

export function detectScenario(prompt: string): string | undefined {
  if (CONDITION_LABEL.test(prompt)) return undefined
  const focus = detectTurnFocus(prompt)
  if (focus === 'lesson_leave') return 'lesson_leave'
  if (focus === 'tuition') return CASE_QUESTION.test(prompt) ? 'family_communication' : 'course_service'
  if (isLeaveCalculationSupplement(prompt)) return undefined
  // The action being asked about outranks the nouns it operates on (e.g. handing over a trial lead).
  for (const id of PREDICATE_SCENARIOS) {
    const scenario = SCENARIOS.find(item => item.id === id)
    if (scenario?.pattern.test(prompt)) return scenario.id
  }
  return SCENARIOS.find(({ pattern, id }) => !(PREDICATE_SCENARIOS as readonly string[]).includes(id)
    && pattern.test(prompt))?.id
}

export function isTopicReset(prompt: string): boolean {
  return TOPIC_RESET.test(prompt) || activeTurnRequest(prompt.trim()).dismissed
}
function detectFormat(prompt: string): 'online' | 'offline' | undefined {
  if (/线上(?:还是|或者|或)线下|线下(?:还是|或者|或)线上/.test(prompt)) return undefined
  // Remote delivery leads: a hybrid phrase such as "线上面授直播" is still a remote session.
  const remote = /线上|网课|直播|远程|云课堂/.test(prompt)
  const physical = /线下|到店|到校|校区上课|上门/.test(prompt) || (!remote && /面授/.test(prompt))
  if (remote && !physical) return 'online'
  if (physical && !remote) return 'offline'
  return undefined
}

export function detectCampus(prompt: string): string | undefined {
  const specified = explicitValue(prompt, /^所在校区是[：:]\s*([\p{L}\p{N}·()（） -]{2,24})(?=$|[，。！？?,])/u)
  if (specified) return specified
  if (/哪个校区|哪一个校区|贵校区|不同校区|各个校区|其他校区/.test(prompt) && !KNOWN_CAMPUS_PATTERNS.some(({ pattern }) => pattern.test(prompt))) {
    return undefined
  }
  const known = KNOWN_CAMPUS_PATTERNS.filter(({ pattern }) => pattern.test(prompt))
  if (known.length === 1) return known[0]?.canonical
  if (known.length > 1) return undefined
  return prompt.match(/(?:校区[：:]|(?:^|[，,。\s])(?:在|是|按|改成|换成)?)([\u4e00-\u9fa5]{2,6}(?:校区|教学点|分校)|(?!客服|服务|研发|呼叫|数据|管理|控制|个人|帮助)[\u4e00-\u9fa5]{2,4}中心)(?=$|[，,。？?\s的]|走?(?:线下|线上))/)?.[1]
}

function detectRefundStage(prompt: string): 'before_start' | 'after_start' | undefined {
  if (/是否(?:已经)?开课|有没有开课|已开课.*未开课|开课前后|是否上过/.test(prompt)) return undefined
  if (/未(?:曾|开始)?开课|还没(?:有)?(?:正式)?(?:开课|上课|上过课)|开课前|没开始上课/.test(prompt)) return 'before_start'
  if (/已(?:经)?(?:正式)?(?:开课|上课|上过)|开课后|上了.{0,5}(?:节|次)|开过课/.test(prompt)) return 'after_start'
  return undefined
}

function detectRefundTask(prompt: string): 'materials' | 'amount' | undefined {
  const materials = /材料|资料|清单|凭证|要交什么/.test(prompt)
  const amount = /金额|能退多少|可以退多少|退多少钱|剩下的钱|剩余的钱|退多少|退费比例|怎么算|怎么核算|扣费|扣多少|全额/.test(prompt)
  if (materials && !amount) return 'materials'
  if (amount && !materials) return 'amount'
  return undefined
}

function explicitValue(prompt: string, label: RegExp): string | undefined {
  return label.exec(prompt)?.[1]?.trim()
}

export function isSameTaskFollowUp(prompt: string, previous: KnowledgeConditions | undefined): boolean {
  return resolveTurnContext({ prompt, previousConditions: previous }).continuing
}

export const hasPriorTask = (previous?: KnowledgeConditions) => hasSubstantiveTask(previous, question =>
  Boolean(detectScenario(question)) || POLICY_QUESTION.test(question) || LEGACY_POLICY_TOPIC.test(question)
    || FACT_QUESTION.test(question) || /(?:价格|收费)问题|不满意|投诉|反悔/u.test(question)
    || (Boolean(previous?.pendingQuestion) && !detectSocialIntent(question) && !isBareOpening(question)))

export function hasSubstantiveHistory(turns?: Array<{ role: string; content: string }>): boolean {
  return Boolean(turns?.some(turn => turn.role === 'twin')
    && turns.some(turn => turn.role === 'asker' && !isBareOpening(turn.content)
      && !detectSocialIntent(turn.content) && !isConfusionPrompt(turn.content)))
}

function followsPriorTask(prompt: string, previous: KnowledgeConditions | undefined): boolean {
  if (!previous || !hasPriorTask(previous) || detectSocialIntent(prompt) || isConfusionPrompt(prompt)
    || isBareOpening(prompt) || isLearnerRecordQuery(prompt)) return false
  if (selectedCampus(prompt, previous.offeredCampuses) || /^(?:走(?:线上|线下)形式|所在校区是[：:])/u.test(prompt)) return true
  const previousScenario = previous.scenario ?? detectScenario(previous.pendingQuestion ?? previous.activeQuestion ?? '')
  const explicitScenario = detectScenario(prompt)
  if (previousScenario && explicitScenario && previousScenario !== explicitScenario) {
    if (!(previous.pendingQuestion && prompt.length <= 28 && !/[？?]$/u.test(prompt))) return false
  }

  if (/^(?:那(?:么|如果|现在|改成|换成|这笔|线上|线下|已经|还没|能退|金额|材料|(?:他|她|孩子|对方|学员)(?:已经|还没|尚未|现在|也是|到账|付|退|签到|还剩))|如果|要是|还是|就是|补充|同一个|这笔|该学员|这个学员|这位学员|这次(?:是|在|走)|为什么|(?:退款单|订单|场次)(?:号|编号))/.test(prompt)) {
    return true
  }
  if (prompt.length <= 30 && /^(?:是|在|改成|换成|已经|还没|尚未|已开课|未开课|线上|线下|课程(?:类型|类别)|班型|学员(?:类型|范围|类别))/.test(prompt)) {
    return true
  }
  if (previousScenario && explicitScenario === previousScenario && /^(?:家长|对方|客户)(?:还|又|继续|这边|还是|现在)/.test(prompt)) {
    return true
  }
  // A referential fragment that only adds placement details continues the open task.
  const addsPlacement = Boolean(detectCampus(prompt) ?? detectFormat(prompt))
  if (previous.activeQuestion && addsPlacement && !explicitScenario && !/[？?]/u.test(prompt)
    && /^(?:他|她|对方|这位|那位|这个|那个|家长|学员|孩子|客户)/u.test(prompt)) return true
  if (previous.activeQuestion && !explicitScenario
    && (TALK_TRACK_REQUEST.test(prompt) || /^(?:比如说|举个例子|具体(?:怎么|呢|点)|再具体|那(?:我)?(?:该|要)?怎么|对[，,]|嗯[，,])/u.test(prompt))) {
    return true
  }
  if (previous.pendingQuestion) {
    // A self-contained case question starts a new task; a detail-rich policy question continues.
    const selfContained = prompt.length >= 14 && /[？?]$/u.test(prompt) && CASE_QUESTION.test(prompt)
      && !/^(?:那|如果|要是|还是|就是|补充|这|他|她|它)/u.test(prompt)
    if (selfContained) return false
    return !previousScenario || !explicitScenario || explicitScenario === previousScenario
  }
  return false
}

function detectRealtimeKind(prompt: string, scenario: string | undefined): RealtimeQueryKind | undefined {
  if (scenario === 'refund' && /进度|到哪(?:一步|儿|里|了)|办到|处理到|(?:到账|打款|退回|通过|退款成功)(?:了[吗么]?|了吗|没|没有|了没有)|退了[吗么没][？?。]?$|(?:查|看|核对).{0,6}(?:状态|进度)|还有多久(?:能|会)到账/.test(prompt)) {
    return 'refund_status'
  }
  if (/(?:周末|周六|周日|今天|明天|这周|本周|下周|今晚|周[一二三四五六日天]).*(?:名额|余量|空位|空档|还能约|还能塞|满没满|满了吗|排课)|还有几个名额|排期空档|老师档期|教室余量|场次.{0,30}(?:还有|空位|名额|余量)/.test(prompt)) {
    return 'schedule_slots'
  }
  if (
    !/归档|怎么保存|如何保存|保留多久|存到哪里/.test(prompt) &&
    /(?:付款|转账|支付|缴费|收款|打过去).{0,28}(?:成功|到账|查一下|核对状态|确认下|确认这单|现在能.{0,7}(?:排|入班))|截图.{0,28}(?:这单|是否到账|已到账|到账了吗|报名成功)|订单.{0,28}(?:状态|到账|支付成功|付款成功|付了吗)|缴费记录|是否到账|有没有报名成功/.test(prompt)
  ) {
    return 'payment_order'
  }
  return undefined
}

function detectRiskFlags(prompt: string, realtimeKind?: RealtimeQueryKind, checkingProcedure = false): RiskFlag[] {
  const flags = new Set<RiskFlag>()
  if (
    realtimeKind === 'payment_order' || realtimeKind === 'refund_status' ||
    (!checkingProcedure && MONETARY_RISK.test(prompt))
  ) {
    flags.add('money')
  }
  if (/辞退|开除|调岗|降薪|晋升|绩效|编制|人事|教学事故|老师.{0,4}迟到|教师.{0,3}(?:考核|违纪|处分)|(?:教学|教务)(?:红线|黄线)/.test(prompt)) flags.add('personnel')
  if (/答应|承诺|(?<!怎么|如何|咋)(?:跟客户说|回复家长)|对外发|签字|盖章|签约|保证|赠课|送课|特批|延期/.test(prompt)) {
    flags.add('external_commitment')
  }
  if (/不可逆|作废|注销|永久删除|解约|退费|清退/.test(prompt)) flags.add('irreversible')
  return [...flags]
}

type TurnInput = { prompt: string; previousConditions?: KnowledgeConditions }

export function resolveTurnContext(input: TurnInput) {
  const original = input.prompt.trim()
  const { text: prompt, dismissed } = activeTurnRequest(original)
  const recordProcedure = isRecordProcedureQuery(prompt)
  const explicitReset = dismissed || TOPIC_RESET.test(original)
  const continuing = !explicitReset && !recordProcedure && followsPriorTask(prompt, input.previousConditions)
  const previous = continuing ? input.previousConditions : undefined
  return { prompt, continuing, previous, explicitReset, recordProcedure,
    question: previous?.pendingQuestion ?? previous?.activeQuestion, hadActiveQuestion: Boolean(input.previousConditions?.activeQuestion) }
}

export function analyzeTurn(input: TurnInput): UnderstandResult {
  return analyzeTurnContext(resolveTurnContext(input))
}

export function analyzeTurnContext(context: ReturnType<typeof resolveTurnContext>): UnderstandResult {
  const { prompt, continuing, previous, question } = context
  const signal = question && !prompt.includes(question) ? [prompt, question].join('\n') : prompt
  const pickedCampus = selectedCampus(prompt, previous?.offeredCampuses)
  const scenario = (pickedCampus ? undefined : detectScenario(prompt)) ?? previous?.scenario
  const campus = /不涉及具体校区/u.test(prompt) ? undefined : pickedCampus ?? detectCampus(prompt) ?? previous?.campus
  const format = (pickedCampus ? undefined : detectFormat(prompt)) ?? previous?.format
  const refundStage = scenario === 'refund' ? detectRefundStage(prompt) ?? previous?.refundStage : undefined
  const asksDirectTrialBooking = scenario === 'trial' && /(?:能(?:不能)?|可以)直接(?:约|排)(?:试听|课)?吗/.test(prompt)
  const task = scenario === 'refund' ? detectRefundTask(prompt) ?? previous?.task
    : scenario === 'trial' ? (asksDirectTrialBooking ? 'booking' : previous?.task)
    : undefined
  const courseType = explicitValue(prompt, /(?:课程类型|课程类别|班型)[：:]\s*([^，。？?,\s]{1,24})/) ?? previous?.courseType
  const learnerGroup = explicitValue(prompt, /(?:学员类型|学员范围|学员类别)[：:]\s*([^，。？?,\s]{1,24})/) ?? previous?.learnerGroup
  const conditions: KnowledgeConditions = {
    ...(scenario ? { scenario } : {}), ...(task ? { task } : {}), ...(campus ? { campus } : {}),
    ...(format ? { format } : {}), ...(refundStage ? { refundStage } : {}),
    ...(courseType ? { courseType } : {}), ...(learnerGroup ? { learnerGroup } : {}),
  }
  const socialIntent = detectSocialIntent(prompt)
  const topicReset = context.explicitReset || (context.hadActiveQuestion && !continuing && !socialIntent)
  const common = { topicReset, conditions, ...(scenario ? { scenario } : {}), ...(task ? { task } : {}) }

  if (socialIntent) {
    return { ...common, intent: 'social', socialIntent, purpose: 'mixed', requiresOfficialPolicy: false,
      isUnderspecified: false, riskFlags: [] }
  }

  const realtimeKind = context.recordProcedure ? undefined
    : isLearnerRecordQuery(prompt) ? 'learner_record' : detectRealtimeKind(signal, scenario)
  const riskFlags = detectRiskFlags(signal, realtimeKind, context.recordProcedure)
  if (realtimeKind) {
    return {
      ...common, intent: 'realtime_record', purpose: 'mixed', requiresOfficialPolicy: false,
      realtimeKind, isUnderspecified: false, riskFlags,
    }
  }

  const focus = detectTurnFocus(prompt) ?? (question ? detectTurnFocus(question) : undefined)
  const requiresOfficialPolicy = OFFICIAL_POLICY_PATTERN.test(signal) || (focus === 'tuition' && !CASE_QUESTION.test(signal))
  const isFact = FACT_QUESTION.test(signal) && !POLICY_QUESTION.test(signal)
  const asksPolicy = POLICY_QUESTION.test(signal) || LEGACY_POLICY_TOPIC.test(signal) || task === 'booking'
  const isValueObjection = VALUE_OBJECTION.test(signal) && !requiresOfficialPolicy && !MONETARY_RISK.test(signal)
  const asksCase = CASE_QUESTION.test(signal) || isValueObjection
  const isContextlessOpening = isBareOpening(prompt)
  const isVagueStuck = !scenario && prompt.length <= 20 && /有个事|有件事|卡住|不知道怎么/.test(prompt)
  const asksTalkTrack = continuing && TALK_TRACK_REQUEST.test(prompt)
  const isUnderspecified = isContextlessOpening || (!requiresOfficialPolicy && !asksTalkTrack && (isVagueStuck
    || (!scenario && !LEGACY_POLICY_TOPIC.test(signal) && (prompt.length <= 20 || (prompt.length <= 32 && VAGUE_REQUEST.test(signal))))))
  const purpose: KnowledgePurpose = isFact
    ? 'fact'
    : asksCase
      ? asksPolicy ? 'mixed' : 'case'
      : /赠课|送课|优惠|折扣|特批/.test(signal) && /答应|承诺|嫌|家长|客户/.test(signal)
        ? 'mixed'
        : 'policy'

  return { ...common, intent: purpose, purpose, requiresOfficialPolicy, isUnderspecified, ...(focus ? { focus } : {}),
    ...(isContextlessOpening ? { isContextlessOpening } : {}), riskFlags }
}
