import type { KnowledgeConditions } from '../knowledge-adapter/port.js'
import { getBusinessRecordId } from './business-records.js'

export function isConfusionPrompt(prompt: string): boolean {
  return /^(?:(?:什么|什莫|啥|啥子|神马)意思|没听懂|听不懂|不太明白|不明白|没看懂|看不懂|什么情况|啥情况)[呀啊吗呢嘛？?。!！]*$/u
    .test(prompt.normalize('NFKC').trim())
}

export function hasSubstantiveTask(previous: KnowledgeConditions | undefined, recognizesTask: (question: string) => boolean): boolean {
  return Boolean(previous?.scenario || [previous?.pendingQuestion, previous?.activeQuestion].some(question =>
    question && !isConfusionPrompt(question) && recognizesTask(question)))
}

const learnerRecord = /学籍|在读状态|学员状态|入班状态|签到|到校(?:时间|记录|截图)?|考勤|出勤|缺勤|剩余课时|剩下的?课时|课时(?:余额|结余)|(?:还剩|还(?:有|能上)).{0,5}(?:课时|节课)/u
const staticProcedure = /(?:流程|制度|规定|规则|规范|字段|模板)|(?:怎么|如何|怎样)(?:归档|保存|填写|登记|上报|录入|统计|导出)/u
const realTimeCue = /(?:查一下|查下|查查|查询|核对|核实|确认|想查|看一下|给我看|有没有|是否|目前|当前|现在|今天|昨天|昨[晚早]|上午|下午|这节|这次|这周|几点|多少|几节|还剩|还(?:有|能上)|剩余课时|课时(?:余额|结余)|签到(?:了|没)|到[校课](?:了|没|没有))/u

/** Personal student records are never treated as answerable from the static corpus. */
export function isLearnerRecordQuery(prompt: string): boolean {
  const personal = /同学|(?:这位|这名|该|那个|某位)(?:学员|学生|孩子)|学员(?:编号|号)/u.test(prompt)
  const explicitLookup = personal && /查(?:一下|下|查)|核实|帮我查|到校签到截图/u.test(prompt)
  return learnerRecord.test(prompt) && (realTimeCue.test(prompt) || explicitLookup) && (!staticProcedure.test(prompt) || explicitLookup)
}

const dismissal = /^(?:(?:那|我|我们|咱们)\s*)?(?:(?:先|暂时|暂且)(?:不管|不聊|不谈|不说|不考虑).{1,55}|(?:先)?抛开.{1,55}|(?:先)?(?:把|将).{1,55}(?:放(?:在|到)?一边|搁置)(?:了|吧)?|(?:退款|退费|这个问题|这件事)先放(?:在|到)?一边(?:了|吧)?)$/u
const questionRequest = /[？?]|怎么|如何|怎样|哪些|什么|能不能|可不可以|请(?:说明|告诉|列出)|帮我(?:查|看|核对)|(?:查|核实)一下|我想(?:了解|问|确认)/u
const dependentRequest = /^(?:那(?:么)?|接下来)?(?:这个|那件事|这事|它|这笔|这位)?[，,\s]*(?:怎么办|怎么处理|怎么弄|如何处理|要交(?:哪些|什么)材料|需要(?:哪些|什么)材料|能不能|可以吗)[呢啊吧吗？?。]*$/u

function clauseEnd(text: string): number {
  const quotes = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['"', '"']])
  const closing: string[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (closing.at(-1) === char) closing.pop()
    else if (quotes.has(char)) closing.push(quotes.get(char)!)
    else if (!closing.length && /[，,；;。！？!?\n]/u.test(char)) return index
  }
  return text.length
}

/** Honor an explicit aside, but don't erase a quoted statement or infer a new task from a pronoun. */
export function activeTurnRequest(prompt: string): { text: string; dismissed: boolean } {
  const leading = prompt.replace(/^(?:(?:好|好的|嗯|行|知道了)[，,；;。]\s*)+/u, '')
  const end = clauseEnd(leading)
  if (!dismissal.test(leading.slice(0, end).trim())) return { text: prompt, dismissed: false }
  const rest = leading.slice(end).replace(/^[，,；;。！？!?\s]+/u, '')
  return { text: questionRequest.test(rest) && !dependentRequest.test(rest) ? rest : '', dismissed: true }
}

const statusDomain = /缴费|付款|支付|到账|入账|退款|退费|学籍|签到|考勤|出勤|课时(?:余额|结余)|剩余课时|余量|名额/u
const statusVerb = /查看|查询|核对|查(?:账|看|询)|有没有|是否|状态|成功|进度|记录|余额|剩余/u
const navigationRequest = /(?:系统|后台|工作台|收银台|订单页).{0,12}(?:怎么看|怎么查|怎么核对|如何看|如何查|怎样看|在哪看|哪里看)|(?:操作|查账|查看|查询|核验)(?:步骤|流程|入口)|(?:步骤|流程)(?:是什么|怎么走|有哪些)|(?:在哪|哪里|哪儿)(?:可以)?(?:查看|查询|核对)|(?:怎么|如何|怎样)(?:查看|查询|核验|核对|查证|查|看)(?:是否|有没有|(?:缴费|付款|支付|退款)(?:状态|成功|进度)|(?:一名|一位)学员)/u
const explicitSubject = /(?:这|那|该|本)(?:单|笔|位(?:学员|同学|家长|学生|老师)|个(?:学员|订单|孩子)|名(?:学员|学生|老师))|我家孩子|我这单|(?:昨天|今天|刚才|刚刚|昨[晚早]|上节课|本周|\d{1,2}[:：]\d{2})|(?:他|她)(?:到底|现在|是否|有没有|已经|还没|到账)|[赵钱孙李周吴郑王冯陈杨林郭何张刘黄胡徐马谭白罗许][\p{Script=Han}]{1,2}(?=(?:的)?(?:同学|老师|学员|学生|有没有|是否|已|到账|核销|缴费|支付|付[款了没]))/u
const otherAction = /(?:并|然后|就|直接|先行|顺便|同时).{0,8}(?:承诺|答应|代付|发放|发起退款|办理退费|保证完成|核销|发给家长)|(?:能否|可以|能不能).{0,4}(?:直接|先行)(?:提交|发起|办理|申请)?(?:退款|退费|付款)/u

/** A general guide to reading status is different from requesting a particular record. */
export function isRecordProcedureQuery(prompt: string): boolean {
  if (!statusDomain.test(prompt) || !statusVerb.test(prompt) || !navigationRequest.test(prompt)
    || explicitSubject.test(prompt) || otherAction.test(prompt)) return false
  return !getBusinessRecordId(prompt, 'payment_order') && !getBusinessRecordId(prompt, 'refund_status')
    && !getBusinessRecordId(prompt, 'schedule_slots') && !/学员(?:号|编号)[：:\s]*[A-Za-z0-9][A-Za-z0-9_-]{2,63}/u.test(prompt)
}

export type TurnFocus = 'lesson_leave' | 'tuition'
const leaveIntent = /请(?:事|病)?假|(?:课时|课程|上课|上完).{0,6}顺延|顺延.{0,5}(?:课时|课程)|补课|停课|复课|暂停(?:课程|上课|服务)/u
const priceIntent = /(?:学费|课时费|每(?:节|课时)|单(?:节|课时)|一节课|这门课|课的收费).{0,14}(?:多少|怎么(?:收|算)|如何(?:收|算)|收费|价格|单价)|(?:多少钱|费用多少|价格多少).{0,5}(?:一节|每节|一课时)|(?:课程|单节)报价/u

/** Specific requests take priority over incidental terms such as 接手, 家长 or the follow-up prefix. */
export function detectTurnFocus(prompt: string): TurnFocus | undefined {
  const fresh = prompt.split(/(?:但是|不过|而是|只(?:是|想)|改问|换个问题)/u).at(-1) ?? prompt
  if (/退款|退费|退课|退(?:回|还|一半)|退.{0,4}学费/u.test(fresh)) return undefined
  if (leaveIntent.test(fresh)) return 'lesson_leave'
  if (priceIntent.test(fresh)) return 'tuition'
  return undefined
}

export function isLeaveCalculationSupplement(prompt: string): boolean {
  return /^(?:就是|补充|那(?:么|如果)?|如果|还是)/u.test(prompt)
    && /按(?:天|课时|节课|节|次数)\s*(?:折算|计算)/u.test(prompt)
    && !/退款|退费|收费|报价|学费|发票|学籍|签到/u.test(prompt)
}

export function fitsTurnFocus(focus: TurnFocus | undefined, text: string): boolean {
  if (focus === 'lesson_leave') return /请(?:事|病)?假|补课|顺延|调课|调期|停课|复课|暂停(?:上课|服务|课程)|核销课时|课时有效期/u.test(text)
  if (focus === 'tuition') return /学费|课时费|费用|收费|报价|价格|单价|预算|班型|教学服务|服务内容|课程(?:价值|方案|费用)/u.test(text)
  return true
}

export function isOffTopicReply(focus: TurnFocus | undefined, text: string): boolean {
  return Boolean(focus) && !fitsTurnFocus(focus, text)
    && /全额退费|全额退款|退费金额|退款(?:流程|审核|到账|申请)|退费(?:流程|审核|单号)|交接(?:流程|记录|清单|责任|轮值)|交接人|移交负责人/u.test(text)
}

export function isIntroductionGreeting(prompt: string): boolean {
  return /(?:跟|和|向)你打(?:个|声)?招呼/u.test(prompt)
    && /刚(?:刚|才)?(?:接手|接到|入职|上手|开始)|新手|有点紧张|还不太熟/u.test(prompt)
    && !/[？?]|请问|怎么|如何|怎么办|能不能|能否|是否|帮我|请你|想(?:问|了解|确认|知道)|需要(?:查|核对|处理)|有什么|哪些/u.test(prompt)
}
