import { fitsTurnFocus, type TurnFocus } from './turn-intents.js'

const SCENARIO_SIGNALS: Record<string, RegExp> = {
  refund: /退款|退费|退课|退一半|材料|金额|审核|开课|到账/u,
  invoice: /发票|开票|收据|票据|报销/u,
  agreement: /协议|合同|签约|签署|实名/u,
  transfer: /转课|换班|调班|转班|补差/u,
  trial: /试听|体验|预约|排期|改期|试一节/u,
  payment: /付款|支付|缴费|收款|到账|订单/u,
  enrollment: /报名|入班|入学|咨询审核|注册/u,
  referral: /转介绍|推荐|朋友圈|私域|转介/u,
  handover: /交接|接手|移交|转交|轮值|接班|责任|清单/u,
  teaching_supervision: /督导|巡班|红线|黄线|教师考核|迟到/u,
  training: /新人|培训|入职|陪练|自学/u,
  inventory: /仓库|库房|教具|物资|盘点/u,
  family_communication: /家长|沟通|话术|安抚|异议|情绪|抱怨|价格|费用|贵|预算|性价比|优惠|价值/u,
  course_service: /班型|课程体系|课时|报价|班型|口语|教材/u,
  lesson_leave: /请假|顺延|补课|停课|复课|核销|有效期/u,
}

const FOCUS_CORE: Partial<Record<TurnFocus, RegExp>> = {
  lesson_leave: /请(?:事|病)?假|顺延|补课|停课|复课|核销|有效期/u,
  tuition: /学费|课时费|收费|报价|价格|单价|费用|课程价值/u,
}
// Transfer limits, payment channels and similar reminders are adjacent to the topic, not its answer.
const FOCUS_DISTRACTOR: Partial<Record<TurnFocus, RegExp>> = {
  lesson_leave: /转账|银行|微信支付|支付宝|限额/u,
  tuition: /(?:银行卡|微信|支付宝|转账).{0,10}(?:限额|额度|失败)|限额/u,
}

const stopwords = new Set(['怎么', '什么', '如何', '可以', '应该', '是否', '处理', '问题', '时候', '一般',
  '这个', '那个', '一个', '我们', '咱们', '他们', '家长', '学员', '老师', '客户', '对方', '具体', '情况', '现在'])

function bigrams(text: string): Set<string> {
  const grams = new Set<string>()
  for (const run of text.match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      const gram = run.slice(i, i + 2)
      if (!stopwords.has(gram)) grams.add(gram)
    }
  }
  for (const word of text.match(/[a-z]{4,}/giu) ?? []) grams.add(word.toLowerCase())
  return grams
}

/** A generated transcript line nearer the asked-about action outranks adjacent reminders. */
export function focusBonus(focus: TurnFocus | undefined, text: string): number {
  if (!focus) return 0
  const core = FOCUS_CORE[focus]
  const distractor = FOCUS_DISTRACTOR[focus]
  if (core?.test(text)) return 6
  return distractor?.test(text) ? -6 : 0
}

/**
 * When the graph already knows the subject, a live passage must share that subject. Lexical rank alone
 * may surface an unrelated snippet, which would contradict the steps produced from matched cards.
 */
export function isRelevantLive(query: string, subject: { scenario?: string; focus?: TurnFocus },
  item: { title: string; snippet?: string }): boolean {
  if (!subject.scenario && !subject.focus) return true
  const text = `${item.title}\n${item.snippet ?? ''}`
  if (subject.focus && fitsTurnFocus(subject.focus, text)) return true
  const signal = subject.scenario ? SCENARIO_SIGNALS[subject.scenario] : undefined
  if (signal?.test(text)) return true
  const need = Math.min(2, bigrams(query).size)
  if (need === 0) return false
  const haystack = bigrams(text)
  let shared = 0
  for (const gram of bigrams(query)) if (haystack.has(gram)) shared++
  return shared >= need
}
