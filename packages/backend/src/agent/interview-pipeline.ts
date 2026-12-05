import { randomUUID } from 'node:crypto'
import type { InterviewDirection, KnowledgeDecisionTrace, RunAnswer, TracePhase, TurnRole } from '@leader/shared'
import { emitChunkedText } from './ask-draft.js'
import { LOCAL_FALLBACK_MODEL_ID, type ModelGateway } from './model-gateway.js'

const DIRECTION_LABELS: Record<InterviewDirection, string> = {
  business: '业务信息',
  people: '人物信息',
  foundation: '本人底盘',
  playbook: '本人打法',
  preference: '本人偏好',
  capability: '本人能力',
}

const DIRECTION_PROMPTS: Record<InterviewDirection, string> = {
  business: '流程、规则与关键决策口径',
  people: '关键角色、协作分工与用人判断',
  foundation: '价值观与绝对不可逾越的底线',
  playbook: '一线实战打法、带教套路与常用话术',
  preference: '沟通风格偏好、禁忌与雷区',
  capability: '擅长领域、硬核经历与把关边界',
}

export function interviewDirectionLabel(direction?: InterviewDirection): string {
  return direction ? DIRECTION_LABELS[direction] : '自由深聊'
}

export function buildInterviewOpening(direction?: InterviewDirection, topic?: string): string {
  const dirLabel = interviewDirectionLabel(direction)
  const hint = direction ? DIRECTION_PROMPTS[direction] : '你的实战经验和决策判断'
  if (topic?.trim()) {
    return `我们围绕「${topic.trim()}」（${dirLabel}）开始这轮深聊。先用你平时自己的话讲讲：这件事或这类情况一般怎么发生，你的核心判断或惯常做法是什么？`
  }
  return `这轮我们聚焦「${dirLabel}」（${hint}）。你可以先从最近遇到的一件具体事、反复跟团队强调的一条原则，或一个最在意的踩坑点开始讲起。`
}

function slotFollowUp(leaderUtterances: string[]): string {
  const joined = leaderUtterances.join('\n')
  const hasCue = /(?:如果|当.*时|一旦|遇到|通常|只要|场景|情况|前提|嫌|抱怨|退费|试听|催|担心)/u.test(joined)
  const hasAction = /(?:我会|我一般|先.*再|告诉|回复|话术|拒绝|安抚|解释|拆解|肯定|承诺|处理|“[^”]{4,}”)/u.test(joined)
  const hasReason = /(?:因为|所以|原因|为了|底层|底线|否则|不然|怕|目的|核心|担心|避免|防止)/u.test(joined)
  const hasException = /(?:除非|例外|特殊|一贯|一直|每次都|仅此一例|这次|那次|当时|分情况|除外|不算)/u.test(joined)

  if (!hasCue && leaderUtterances.length <= 1) {
    return '记下了。通常具体到什么信号、或对方说到什么程度时，你会用这套做法？能带一个真实场景说说吗？'
  }
  if (!hasAction) {
    return '思路很清楚。如果换作一线同事当场要开口回复或做决定，你最希望他具体怎么处理，或者原话怎么说才对味？'
  }
  if (!hasReason) {
    return '明白。背后最核心的考量或担心是什么？如果不按这个方式来，最容易踩到什么坑？'
  }
  if (!hasException) {
    return '这条脉络已经比较实了。那有没有例外情况（比如哪类人/哪种情况不能这么用），以及这算「一贯原则」还是「仅此一例」？'
  }
  return '这块的场景、做法和边界已经挺完整了。如果你还有补充或下一个想聊的点，可以继续说；觉得够了就直接点下方「结束并提炼本轮要点」。'
}

const INTERVIEWER_PROMPT = '你是帮助企业领导把隐性经验沉淀为工作卡片的「深聊访谈助手」。'
  + '规则：1）不代替领导拍板、不做长篇说教；'
  + '2）先用 1 句简短共情或抓重点复述肯定刚才的话，再顺势追问最缺的 1 个具体槽位（触发信号 / 实操做法与话术 / 背后权衡 / 例外边界 / 是一贯原则还是仅此一例）；'
  + '3）一次只问 1 个问题，总长度 40–130 字，自然口语化；'
  + '4）若来龙去脉与边界已清晰，简要小结并轻提醒可随时点击「结束并提炼本轮要点」。'

export async function executeInterviewPipeline(input: {
  prompt: string
  historyTurns?: Array<{ role: TurnRole; content: string }>
  interviewDirection?: InterviewDirection
  interviewTopic?: string
  modelId?: string
  gateway: ModelGateway
  signal?: AbortSignal
  onTrace: (phase: TracePhase, knowledge?: KnowledgeDecisionTrace) => void | Promise<void>
  onDelta: (chunk: string) => void | Promise<void>
}): Promise<{ answer: RunAnswer; finalText: string }> {
  await input.onTrace('understanding')
  const history = (input.historyTurns ?? []).filter(t => t.content.trim()).slice(-10)
  const leaderTurns = [...history.filter(t => t.role === 'leader').map(t => t.content), input.prompt]

  await input.onTrace('composing')
  let replyText = ''
  const canUseModel = Boolean(input.gateway.completeCloudText && input.modelId !== LOCAL_FALLBACK_MODEL_ID
    && (!input.gateway.canUseLocalModel?.() || input.gateway.isRemoteConfigured()))
  if (canUseModel) {
    try {
      const deadline = AbortSignal.timeout(12_000)
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline
      const modelOut = await input.gateway.completeCloudText!({
        ...(input.modelId ? { modelId: input.modelId } : {}),
        signal,
        systemPrompt: INTERVIEWER_PROMPT,
        userPrompt: JSON.stringify({
          direction: interviewDirectionLabel(input.interviewDirection),
          topic: input.interviewTopic || '自由访谈',
          history,
          latestLeaderReply: input.prompt,
        }),
      })
      if (modelOut && modelOut.trim().length >= 6) replyText = modelOut.trim()
    } catch (error) {
      if (input.signal?.aborted) throw error
    }
  }
  if (!replyText) replyText = slotFollowUp(leaderTurns)

  await emitChunkedText(replyText, input.onDelta, input.signal)
  const answer: RunAnswer = {
    id: `ans_${randomUUID()}`,
    kind: 'conversation',
    conclusion: replyText,
    steps: [],
    confidence: 'high',
    riskFlags: [],
    pendingLeaderConfirm: false,
    citations: [],
  }
  return { answer, finalText: replyText }
}
