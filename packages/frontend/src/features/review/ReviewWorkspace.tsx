import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { ReviewQueueItem, ReviewTriggerKind, WhisperItem } from '@leader/shared'
import { ApiRequestError, reviewApi } from '../../api/client'
import { useInspector } from '../../app/inspector'
import { AsyncSection, useToast } from '../../app/ui'

const TRIGGER_LABEL: Record<ReviewTriggerKind, string> = {
  high_risk: '高风险',
  low_confidence: '低把握度',
  employee_feedback: '员工反馈',
}

const TRIGGER_TONE: Record<ReviewTriggerKind, string> = {
  high_risk: 'dan',
  low_confidence: 'warn',
  employee_feedback: 'info',
}

interface ReviewWorkspaceProps {
  onExpire: (message?: string) => void
}

type Tab = 'queue' | 'whispers'

export function ReviewWorkspace({ onExpire }: ReviewWorkspaceProps): ReactElement {
  const [tab, setTab] = useState<Tab>('queue')
  const [queue, setQueue] = useState<ReviewQueueItem[]>([])
  const [whispers, setWhispers] = useState<WhisperItem[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [correcting, setCorrecting] = useState<string | null>(null)
  const [busyId, setBusyId] = useState('')
  const inspector = useInspector()
  const toast = useToast()

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const [queueResult, whisperResult] = await Promise.all([
        reviewApi.listQueue(),
        reviewApi.listWhispers(),
      ])
      setQueue(queueResult.items)
      setWhispers(whisperResult.items)
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '复盘数据暂时无法加载，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire])

  useEffect(() => { void load() }, [load])

  async function resolve(item: ReviewQueueItem, action: 'confirm' | 'correct', payload?: {
    correctedConclusion: string
    rationale: string
    conditionsNote: string
  }): Promise<void> {
    setBusyId(item.id)
    try {
      const updated = await reviewApi.resolve(item.id, payload
        ? { action, correctedConclusion: payload.correctedConclusion, rationale: payload.rationale, conditionsNote: payload.conditionsNote }
        : { action })
      setQueue((current) => current.map((row) => (row.id === updated.id ? updated : row)))
      setCorrecting(null)
      toast.push(action === 'confirm' ? '已确认这条答复。' : '纠偏已写回知识库。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '操作失败，请稍后重试。', 'error')
    } finally {
      setBusyId('')
    }
  }

  async function respond(item: WhisperItem, payload: {
    action: 'confirm' | 'amend' | 'not_applicable' | 'later'
    selectedOption?: string
    answerText?: string
  }): Promise<void> {
    setBusyId(item.id)
    try {
      const updated = await reviewApi.respondWhisper(item.id, payload)
      setWhispers((current) => current.map((row) => (row.id === updated.id ? updated : row)))
      toast.push('轻问已处理。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '轻问处理失败，请稍后重试。', 'error')
    } finally {
      setBusyId('')
    }
  }

  const queueTabLabel = '待复盘' + (queue.length ? ' · ' + queue.length : '')
  const whisperTabLabel = '轻问卡片' + (whispers.length ? ' · ' + whispers.length : '')

  return (
    <div className="canvas" style={{ gridColumn: '1 / -1' }}>
      <div className="page-head">
        <div>
          <p className="eyebrow">领导</p>
          <h2>复盘与轻问</h2>
        </div>
        <div className="seg" role="tablist" aria-label="复盘分类">
          <button type="button" role="tab" aria-selected={tab === 'queue'} onClick={() => setTab('queue')}>
            {queueTabLabel}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'whispers'} onClick={() => setTab('whispers')}>
            {whisperTabLabel}
          </button>
        </div>
      </div>

      <div className="page-body">
        <AsyncSection
          phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
          error={{ message: error, retry: () => { void load() } }}
        >
          {tab === 'queue' ? (
            queue.length === 0 ? (
              <div className="empty-state">
                <span className="ic" aria-hidden="true">✓</span>
                <b>没有待复盘的记录</b>
                <p>命中高风险标记的员工提问、低把握度回答与员工报错工单会汇总到这里。</p>
              </div>
            ) : (
              <div className="stack">
                {queue.map((item) => (
                  <QueueCard
                    key={item.id}
                    item={item}
                    busy={busyId === item.id}
                    correcting={correcting === item.id}
                    onStartCorrect={() => setCorrecting(item.id)}
                    onCancelCorrect={() => setCorrecting(null)}
                    onConfirm={() => { void resolve(item, 'confirm') }}
                    onCorrect={(payload) => { void resolve(item, 'correct', payload) }}
                    onCitation={(citation) => inspector.openCitation(citation)}
                  />
                ))}
              </div>
            )
          ) : (
            whispers.length === 0 ? (
              <div className="empty-state">
                <span className="ic" aria-hidden="true">◌</span>
                <b>没有待处理的轻问</b>
                <p>系统在对比新旧材料、发现规则矛盾时会攒出短问题，不打扰领导主工作。</p>
              </div>
            ) : (
              <div className="stack">
                {whispers.map((item) => (
                  <WhisperCard
                    key={item.id}
                    item={item}
                    busy={busyId === item.id}
                    onRespond={(payload) => { void respond(item, payload) }}
                  />
                ))}
              </div>
            )
          )}
        </AsyncSection>
      </div>
    </div>
  )
}

function QueueCard({ item, busy, correcting, onStartCorrect, onCancelCorrect, onConfirm, onCorrect, onCitation }: {
  item: ReviewQueueItem
  busy: boolean
  correcting: boolean
  onStartCorrect: () => void
  onCancelCorrect: () => void
  onConfirm: () => void
  onCorrect: (payload: { correctedConclusion: string; rationale: string; conditionsNote: string }) => void
  onCitation: (citation: ReviewQueueItem['citations'][number]) => void
}): ReactElement {
  const [conclusion, setConclusion] = useState('')
  const [rationale, setRationale] = useState('')
  const [conditions, setConditions] = useState('')

  return (
    <div className="panel">
      <div className="panel-head">
        {item.triggers.map((trigger) => (
          <span key={trigger} className={'tag ' + TRIGGER_TONE[trigger]}>{TRIGGER_LABEL[trigger]}</span>
        ))}
        <span className="spacer" />
        <span className="hint">{item.askerName} · {item.createdAt.slice(0, 16).replace('T', ' ')}</span>
      </div>

      <h3>员工提问</h3>
      <p className="quote">{item.question}</p>

      <h3>分身当时的回答</h3>
      <p className="quote">{item.twinReply}</p>

      {item.feedbackReason ? (
        <>
          <h3>员工反馈</h3>
          <p className="quote">{item.feedbackReason}</p>
        </>
      ) : null}

      {item.citations.length ? (
        <div className="evidence-chips">
          {item.citations.map((citation) => (
            <button
              key={citation.citationId}
              type="button"
              className={'tag ' + citation.kind}
              onClick={() => onCitation(citation)}
            >
              {citation.title}
            </button>
          ))}
        </div>
      ) : null}

      {correcting ? (
        <>
          <div className="field">
            <label htmlFor={'correct-' + item.id}>正确做法 / 判断结论</label>
            <textarea
              id={'correct-' + item.id} rows={3} maxLength={2000} value={conclusion}
              onChange={(event) => setConclusion(event.target.value)}
              placeholder="写下正确的判断结论"
            />
          </div>
          <div className="field">
            <label htmlFor={'rationale-' + item.id}>原因与例外条件</label>
            <textarea
              id={'rationale-' + item.id} rows={2} maxLength={1000} value={rationale}
              onChange={(event) => setRationale(event.target.value)}
              placeholder="为什么这样判断，适用范围与例外"
            />
          </div>
          <div className="field">
            <label htmlFor={'conditions-' + item.id}>适用条件（可选）</label>
            <input
              id={'conditions-' + item.id} maxLength={500} value={conditions}
              onChange={(event) => setConditions(event.target.value)}
              placeholder="例如：武汉校区、金额低于 5000"
            />
          </div>
          <div className="panel-actions">
            <button type="button" className="btn gho" onClick={onCancelCorrect}>取消</button>
            <button
              type="button" className="btn pri"
              disabled={busy || conclusion.trim().length < 2}
              onClick={() => onCorrect({ correctedConclusion: conclusion.trim(), rationale: rationale.trim(), conditionsNote: conditions.trim() })}
            >{busy ? '写回中…' : '提交纠正'}</button>
          </div>
        </>
      ) : (
        <div className="panel-actions">
          <button type="button" className="btn sec" disabled={busy} onClick={onConfirm}>
            {busy ? '处理中…' : '确认无误'}
          </button>
          <button type="button" className="btn pri" disabled={busy} onClick={onStartCorrect}>纠正写回</button>
        </div>
      )}
    </div>
  )
}

function WhisperCard({ item, busy, onRespond }: {
  item: WhisperItem
  busy: boolean
  onRespond: (payload: {
    action: 'confirm' | 'amend' | 'not_applicable' | 'later'
    selectedOption?: string
    answerText?: string
  }) => void
}): ReactElement {
  const [option, setOption] = useState(item.options[0] ?? '')
  const [note, setNote] = useState('')
  const [amending, setAmending] = useState(false)

  return (
    <div className="panel">
      <div className="panel-head">
        <span className="tag info">轻问</span>
        <span className="tag neutral">{item.triggerLabel}</span>
        <span className="spacer" />
        <span className="hint">{item.createdAt.slice(0, 16).replace('T', ' ')}</span>
      </div>

      <h3>{item.question}</h3>

      <div className="disposition">
        {item.options.map((choice) => (
          <label key={choice}>
            <input
              type="radio" name={'whisper-' + item.id} value={choice}
              checked={option === choice} onChange={() => setOption(choice)}
            />
            {choice}
          </label>
        ))}
      </div>

      {amending ? (
        <>
          <div className="field">
            <label htmlFor={'whisper-note-' + item.id}>补充说明</label>
            <textarea
              id={'whisper-note-' + item.id} rows={3} maxLength={600} value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="说明真正的判断依据"
            />
          </div>
          <div className="panel-actions">
            <button type="button" className="btn gho" onClick={() => setAmending(false)}>取消</button>
            <button
              type="button" className="btn pri" disabled={busy || note.trim().length < 2}
              onClick={() => onRespond({ action: 'amend', answerText: note.trim() })}
            >{busy ? '提交中…' : '提交修正'}</button>
          </div>
        </>
      ) : (
        <div className="panel-actions">
          <button
            type="button" className="btn pri" disabled={busy}
            onClick={() => onRespond({ action: 'confirm', selectedOption: option })}
          >确认</button>
          <button type="button" className="btn sec" disabled={busy} onClick={() => setAmending(true)}>修正</button>
          <button
            type="button" className="btn gho" disabled={busy}
            onClick={() => onRespond({ action: 'not_applicable' })}
          >不适用</button>
          <button
            type="button" className="btn gho" disabled={busy}
            onClick={() => onRespond({ action: 'later' })}
          >稍后处理</button>
        </div>
      )}
    </div>
  )
}
