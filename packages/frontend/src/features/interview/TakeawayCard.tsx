import type { ReactElement } from 'react'
import type {
  ConfirmInterviewSummaryResponse,
  InterviewCardTarget,
  InterviewConflictResolution,
  InterviewDirection,
  InterviewState,
  InterviewTakeawayItem,
} from '@leader/shared'

export const INTERVIEW_DIRECTIONS: readonly { id: InterviewDirection; label: string; hint: string }[] = [
  { id: 'business', label: '业务信息', hint: '流程、规则与决策依据' },
  { id: 'people', label: '人物信息', hint: '关键角色、协作关系与用人判断' },
  { id: 'foundation', label: '本人底盘', hint: '价值观与不可逾越的底线' },
  { id: 'playbook', label: '本人打法', hint: '习惯做法与判断套路' },
  { id: 'preference', label: '本人偏好', hint: '喜恶、风格与雷区' },
  { id: 'capability', label: '本人能力', hint: '专长、经历与可依赖领域' },
]

export const INTERVIEW_STATUS_LABEL: Record<string, string> = {
  in_progress: '进行中', summarizing: '提炼中', awaiting_confirm: '待确认', archived: '已归档',
}

export function buildArchivedSummary(interview: InterviewState, fallbackDate: string): ConfirmInterviewSummaryResponse {
  const saved = interview.takeaways ?? []
  const active = saved.filter((i) => i.disposition !== 'discard')
  return {
    archivedAt: interview.archivedAt ?? fallbackDate,
    principleCount: active.filter((i) => (i.targetType ?? 'judgment') === 'judgment').length,
    caseCount: active.filter((i) => (i.targetType ?? (i.disposition === 'case_only' ? 'case_summary' : 'judgment')) === 'case_summary').length,
    discardedCount: saved.length - active.length,
    styleCount: active.filter((i) => i.targetType === 'style').length,
    entityCount: active.filter((i) => i.targetType === 'entity').length,
    supersededCount: active.filter((i) => i.conflictResolution === 'supersede').length,
    cardIds: interview.archivedCardIds ?? [],
  }
}

const DISPOSITIONS: readonly { id: InterviewTakeawayItem['disposition']; label: string; hint: string }[] = [
  { id: 'principle', label: '一贯原则', hint: '以后都这么做，沉淀为长期判断规则' },
  { id: 'case_only', label: '仅此一例', hint: '只针对当时情况，沉淀为单次参考案例' },
  { id: 'discard', label: '丢弃', hint: '理解有误，不入库' },
]

const CARD_TARGETS: readonly { id: InterviewCardTarget; label: string }[] = [
  { id: 'judgment', label: '判断原则' },
  { id: 'case_summary', label: '经验案例' },
  { id: 'style', label: '表达风格' },
  { id: 'entity', label: '人物档案' },
]

const CONFLICT_ACTIONS: readonly { id: InterviewConflictResolution; label: string }[] = [
  { id: 'keep_both', label: '保留原样' },
  { id: 'exception', label: '挂为特例' },
  { id: 'supersede', label: '覆盖旧原则' },
]

interface TakeawayCardProps {
  item: InterviewTakeawayItem
  index: number
  isPeopleDirection?: boolean
  onChange: (next: InterviewTakeawayItem) => void
}

export function TakeawayCard({
  item, index, isPeopleDirection = false, onChange,
}: TakeawayCardProps): ReactElement {
  const targetType: InterviewCardTarget = item.targetType ?? (item.disposition === 'case_only' ? 'case_summary' : 'judgment')
  const forcePrivate = targetType === 'entity' || isPeopleDirection
  const visibility = forcePrivate ? 'private' : (item.visibility ?? 'public')
  const conflicts = item.conflicts ?? []
  const selectedTargetId = item.conflictTargetId ?? conflicts[0]?.cardId
  const selectedConflict = conflicts.find((c) => c.cardId === selectedTargetId) ?? conflicts[0]
  const conflictRes = item.conflictResolution ?? 'keep_both'

  return (
    <div className="takeaway">
      <div className="segment">
        <b>① 领导原话摘录</b>
        <blockquote>{item.leaderQuote}</blockquote>
      </div>

      <div className="segment">
        <b>② AI 归纳（可改）</b>
        <input
          value={item.title ?? ''}
          maxLength={96}
          placeholder="卡片标题（可选，用于后台检索辨识）"
          aria-label={'第 ' + (index + 1) + ' 条标题'}
          onChange={(event) => onChange({ ...item, title: event.target.value })}
        />
        <input
          value={item.cue}
          maxLength={160}
          placeholder="触发信号（什么时候用到这条）"
          aria-label={'第 ' + (index + 1) + ' 条信号'}
          onChange={(event) => onChange({ ...item, cue: event.target.value })}
        />
        <textarea
          value={item.response}
          rows={3}
          maxLength={4000}
          aria-label={'第 ' + (index + 1) + ' 条应对做法'}
          onChange={(event) => onChange({ ...item, response: event.target.value })}
        />
        <input
          value={item.conditionsNote ?? ''}
          maxLength={500}
          placeholder="适用条件（例如：线上课、高客单价）"
          aria-label={'第 ' + (index + 1) + ' 条适用条件'}
          onChange={(event) => onChange({ ...item, conditionsNote: event.target.value })}
        />
        <input
          value={item.exceptionsNote ?? ''}
          maxLength={500}
          placeholder="例外情况（可选）"
          aria-label={'第 ' + (index + 1) + ' 条例外'}
          onChange={(event) => onChange({ ...item, exceptionsNote: event.target.value })}
        />
      </div>

      <div className="segment">
        <b>③ 定性与卡片落盘方式（仅入分身卡片，不对员工露原话）</b>
        <div className="disposition">
          {DISPOSITIONS.map((option) => (
            <label key={option.id} title={option.hint}>
              <input
                type="radio"
                name={'disposition-' + item.id}
                value={option.id}
                checked={item.disposition === option.id}
                onChange={() => {
                  const nextTarget: InterviewCardTarget = option.id === 'case_only'
                    ? 'case_summary'
                    : targetType === 'case_summary' ? 'judgment' : targetType
                  onChange({
                    ...item,
                    disposition: option.id,
                    targetType: nextTarget,
                  })
                }}
              />
              {option.label}
            </label>
          ))}
        </div>

        {item.disposition !== 'discard' ? (
          <div className="card-meta-row">
            <label>
              <span>目标卡片</span>
              <select
                value={targetType}
                aria-label={'第 ' + (index + 1) + ' 条目标卡片类型'}
                onChange={(event) => {
                  const nextType = event.target.value as InterviewCardTarget
                  onChange({
                    ...item,
                    targetType: nextType,
                    visibility: nextType === 'entity' || isPeopleDirection ? 'private' : visibility,
                  })
                }}
              >
                {CARD_TARGETS.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </label>

            <label>
              <span>可见性</span>
              <select
                value={visibility}
                disabled={forcePrivate}
                aria-label={'第 ' + (index + 1) + ' 条可见性'}
                onChange={(event) => onChange({ ...item, visibility: event.target.value as 'public' | 'private' })}
              >
                <option value="public">公开 · 分身吸收（不露原话）</option>
                <option value="private">仅内部私密（员工不可见）</option>
              </select>
            </label>
            {forcePrivate ? <span className="hint">人物档案自动设为仅内部私密</span> : null}
          </div>
        ) : null}
      </div>

      {item.disposition !== 'discard' && conflicts.length > 0 ? (
        <div className="conflict-box" role="region" aria-label="口径冲突提醒">
          <p className="conflict-head">
            ⚠ 检测到与现有卡片存在交叉或口径差异，请当场选择处理方式：
          </p>
          <div className="stack" style={{ gap: 6 }}>
            {conflicts.map((conflict) => (
              <label key={conflict.cardId} className="conflict-item">
                <input
                  type="radio"
                  name={'conflict-target-' + item.id}
                  checked={selectedConflict?.cardId === conflict.cardId}
                  onChange={() => {
                    onChange({
                      ...item,
                      conflictTargetId: conflict.cardId,
                      conflictResolution: conflict.isPolicy && conflictRes === 'supersede' ? 'keep_both' : conflictRes,
                    })
                  }}
                />
                <div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    {conflict.isPolicy ? <span className="badge-policy">正式制度 · 不可覆盖</span> : null}
                    <b>{conflict.cardTitle}</b>
                  </div>
                  <p className="hint" style={{ margin: '2px 0' }}>{conflict.statement}</p>
                  <p className="hint" style={{ margin: 0 }}>{conflict.reason}</p>
                </div>
              </label>
            ))}
          </div>

          <div className="disposition" style={{ marginTop: 8 }}>
            {CONFLICT_ACTIONS.map((opt) => {
              const disabled = opt.id === 'supersede' && Boolean(selectedConflict?.isPolicy)
              return (
                <label
                  key={opt.id}
                  title={disabled ? '正式制度条款不可通过深聊覆盖' : opt.label}
                  style={disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
                >
                  <input
                    type="radio"
                    name={'conflict-res-' + item.id}
                    value={opt.id}
                    disabled={disabled}
                    checked={conflictRes === opt.id}
                    onChange={() => onChange({
                      ...item,
                      conflictResolution: opt.id,
                      ...(selectedConflict ? { conflictTargetId: selectedConflict.cardId } : {}),
                    })}
                  />
                  {opt.label}
                </label>
              )
            })}
          </div>
          {selectedConflict?.isPolicy ? (
            <p className="hint" style={{ margin: '4px 0 0' }}>
              正式制度条款不可通过深聊覆盖；可选择「挂为特例」或「保留原样」并提醒后台核对制度。
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
