import { useState, type ReactElement } from 'react'
import type { AnswerConfidence, CitationItem, ConversationTurn, RunSnapshot, TracePhase } from '@leader/shared'
import { useInspector } from '../../app/inspector'
import { useToast } from '../../app/ui'
import { AdminReferencePanel } from './AdminReferencePanel'
import { useTools } from './ChatTools'

const CONFIDENCE_LABEL: Record<AnswerConfidence, string> = { high: '把握度 高', medium: '把握度 中', low: '把握度 低' }
const CONFIDENCE_CLASS: Record<AnswerConfidence, string> = { high: 'hi', medium: 'mid', low: 'lo' }

const KIND_LABEL: Record<CitationItem['kind'], string> = {
  policy: '公司制度',
  fact: '业务事实',
  case: '历史案例',
  judgment: '领导原则',
}

const ANSWER_KIND_LABEL: Record<string, string> = {
  answered: '有依据的答复',
  needs_more_info: '需要补充信息',
  insufficient: '依据不足',
  needs_verification: '需要人工核实',
  conversation: '一般对话',
}

const RISK_LABEL: Record<string, string> = {
  money: '涉及花钱',
  personnel: '涉及人事',
  external_commitment: '涉及对外承诺',
  irreversible: '不可逆事项',
}

const PHASES: readonly TracePhase[] = ['understanding', 'retrieving', 'gating', 'composing']
const PHASE_LABEL: Record<TracePhase, string> = {
  understanding: '理解问题',
  retrieving: '检索外脑',
  gating: '条件核验',
  composing: '生成答复',
}

interface AnswerCardProps {
  turn: ConversationTurn
  isLeader: boolean
  isAdmin?: boolean
  onRetry: (run: RunSnapshot) => void
  onFeedback: (run: RunSnapshot) => void
  onClarify: (fill: string) => void
}

export function AnswerCard({ turn, isLeader, isAdmin = false, onRetry, onFeedback, onClarify }: AnswerCardProps): ReactElement {
  const run = turn.run
  const answer = run?.answer
  const inspector = useInspector()
  const tools = useTools()
  const toast = useToast()
  const [copied, setCopied] = useState(false)
  const clarifications = answer?.clarifications ?? []
  const text = run?.text ?? ''

  if (!run) {
    return (
      <div className="answer-card">
        <p className="run-status">这一轮还没有生成答复。</p>
      </div>
    )
  }

  if (run.status === 'failed') {
    return (
      <div className="answer-card">
        <div className="answer-head">
          <span className="eyebrow">分身答复</span>
          <span className="tag dan">生成失败</span>
        </div>
        <p className="run-status">{run.error?.message ?? '本轮生成失败，请重试。'}</p>
        <div className="answer-actions">
          <button type="button" className="btn accent" onClick={() => onRetry(run)}>重试</button>
        </div>
      </div>
    )
  }

  async function copy(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast.push(label + '已复制', 'success')
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.push('请选中' + label + '后手动复制。', 'error')
    }
  }

  return (
    <div className="answer-card">
      <div className="answer-head">
        <span className="eyebrow">分身答复</span>
        {answer ? (
          <>
            <span className="confidence">
              <span className={'meter ' + CONFIDENCE_CLASS[answer.confidence]}>
                <i /><i /><i />
              </span>
              {CONFIDENCE_LABEL[answer.confidence]}
            </span>
            <span className="tag neutral">{ANSWER_KIND_LABEL[answer.kind ?? 'answered'] ?? '答复'}</span>
          </>
        ) : null}
        <span className="spacer" />
        {run.status === 'running' ? <span className="run-status">正在生成…</span> : null}
      </div>

      <TracePanel run={run} />

      {answer && (answer.pendingLeaderConfirm || answer.riskFlags.length) ? (
        <p className="risk-note">
          涉及关键决策/高风险事项
          {answer.riskFlags.length ? '（' + answer.riskFlags.map((flag) => RISK_LABEL[flag] ?? flag).join('、') + '）' : ''}
          ，已同步抄送领导待确认。
        </p>
      ) : null}

      {run.text ? <p className="answer-text">{run.text}</p> : null}

      {answer?.conclusion && !text.includes(answer.conclusion) ? (
        <div className="answer-reply">
          <b>结论</b>
          {answer.conclusion}
        </div>
      ) : null}

      {answer?.steps.length && !answer.steps.every((step) => text.includes(step)) ? (
        <div className="answer-reply">
          <b>要点</b>
          {answer.steps.map((step) => '· ' + step).join('\n')}
        </div>
      ) : null}

      {answer?.replyDraft ? (
        <div className="answer-reply">
          <b>给家长的回复草稿</b>
          {answer.replyDraft}
        </div>
      ) : null}

      {answer?.followUp ? <p className="run-status">后续可确认：{answer.followUp}</p> : null}

      {answer?.citations.length ? (
        <div className="evidence-chips">
          {answer.citations.map((citation) => (
            <button
              key={citation.citationId}
              type="button"
              className={'tag ' + citation.kind}
              onClick={() => inspector.openCitation(citation)}
              title={citation.snippet ?? citation.title}
            >
              {KIND_LABEL[citation.kind]} · {citation.title}
            </button>
          ))}
        </div>
      ) : null}

      {clarifications.length ? (
        <div className="evidence-chips">
          {clarifications.map((option) => (
            <button
              key={option.id}
              type="button"
              className="btn sec sm"
              onClick={() => onClarify(option.fill)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="answer-actions">
        {answer?.conclusion ? (
          <button type="button" className="btn" onClick={() => { void copy(answer.conclusion, '结论') }}>
            {copied ? '已复制' : '复制结论'}
          </button>
        ) : null}
        {answer?.replyDraft ? (
          <button type="button" className="btn" onClick={() => { void copy(answer.replyDraft ?? '', '回复草稿') }}>
            复制回复草稿
          </button>
        ) : null}
        {answer?.citations.length ? (
          <button
            type="button" className="btn"
            onClick={() => inspector.openCitation(answer.citations[0]!)}
          >查看原文</button>
        ) : null}
        {answer ? (
          <button type="button" className="btn" onClick={() => onFeedback(run)}>
            {run.feedback ? '反馈已提交' : '反馈有误'}
          </button>
        ) : null}
        {answer ? (
          <button type="button" className="btn" onClick={() => tools.openActionDraft(answer.id)}>生成行动草稿</button>
        ) : null}
        {answer && answer.citations.some((citation) => citation.visibility === 'public') ? (
          <button type="button" className="btn" onClick={() => tools.openCandidate(answer)}>沉淀为候选经验</button>
        ) : null}
        {isLeader && answer?.leaderTrace ? (
          <button
            type="button" className="btn accent"
            onClick={() => inspector.openLeaderTrace(answer.leaderTrace!)}
          >推理透视</button>
        ) : null}
      </div>

      {isAdmin && run.status === 'completed' ? <AdminReferencePanel run={run} /> : null}
    </div>
  )
}

function TracePanel({ run }: { run: RunSnapshot }): ReactElement {
  const last = run.trace[run.trace.length - 1]?.phase
  const currentIndex = last ? PHASES.indexOf(last) : -1
  const failed = run.status === 'failed'
  const complete = run.status === 'completed'
  return (
    <div className="trace">
      {PHASES.map((phase, index) => {
        const state = failed ? 'idle'
          : complete ? 'done'
          : currentIndex < 0 ? 'idle'
          : index < currentIndex ? 'done'
          : index === currentIndex ? 'now' : 'idle'
        return (
          <span key={phase} style={{ display: 'inline-flex', alignItems: 'center' }}>
            {index > 0 ? <span className="bar" aria-hidden="true" /> : null}
            <span className={'step ' + state}>
              <i aria-hidden="true" />
              {PHASE_LABEL[phase]}
            </span>
          </span>
        )
      })}
      <span className="meta">{failed ? '未完成' : complete ? '已完成' : run.trace.length + ' 步'}</span>
    </div>
  )
}
