import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import { ApiRequestError, adminApi, type BrainCard, type BrainOverview } from '../../api/client'
import { AsyncSection } from '../../app/ui'

const TYPE_LABEL: Record<string, string> = {
  policy_rule: '制度规则',
  case_summary: '案例摘要',
  judgment: '领导判断',
  framework: '方法框架',
  skill: '能力项',
  style: '风格项',
  entity: '实体',
}

export function CardsPanel({ onExpire }: { onExpire: (message?: string) => void }): ReactElement {
  const [overview, setOverview] = useState<BrainOverview | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [keyword, setKeyword] = useState('')

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      setOverview(await adminApi.brainOverview())
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '知识卡片暂时无法读取，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire])

  useEffect(() => { void load() }, [load])

  const cards = overview?.cards ?? []
  const types = useMemo(
    () => Array.from(new Set(cards.map((card) => card.card_type))).filter(Boolean),
    [cards],
  )
  const visible = cards.filter((card) => {
    if (typeFilter && card.card_type !== typeFilter) return false
    if (tagFilter) {
      const tags = [card.tags?.category, ...(card.tags?.topics ?? []), ...(card.tags?.scenes ?? []), ...(card.kb_citation_ids ?? [])]
      if (!tags.includes(tagFilter)) return false
    }
    if (!keyword.trim()) return true
    const needle = keyword.trim().toLowerCase()
    return [card.title, card.statement, card.cue].filter(Boolean).some((text) => text!.toLowerCase().includes(needle))
  })

  return (
    <AsyncSection
      phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
      error={{ message: error, retry: () => { void load() } }}
    >
      <div className="stack">
        <div className="panel">
          <div className="panel-head">
            <h3>知识图谱概览</h3>
            <span className="spacer" />
            {overview?.generatedAt ? (
              <span className="hint">生成于 {overview.generatedAt.slice(0, 16).replace('T', ' ')}</span>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
            <Metric label="已确认卡片" value={overview?.summary.cardCount ?? 0} />
            <Metric label="图谱节点" value={overview?.summary.nodeCount ?? 0} />
            <Metric label="关联边" value={overview?.summary.edgeCount ?? 0} />
            <Metric label="资料锚点" value={overview?.summary.kbRecordCount ?? 0} />
            <Metric label="向量条数" value={overview?.vectors.count ?? 0} />
          </div>
          {!overview?.enabled ? (
            <p className="hint">脑库当前未启用，卡片视图为空。</p>
          ) : null}
        </div>

        <div className="panel">
          <div style={{ display: 'flex', gap: 9, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="field" style={{ flex: '1 1 220px' }}>
              <label htmlFor="admin-card-keyword">搜索卡片</label>
              <input
                id="admin-card-keyword" value={keyword} maxLength={64}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="按标题、结论或信号过滤"
              />
            </div>
            <div className="field">
              <label htmlFor="admin-card-type">卡片类型</label>
              <select id="admin-card-type" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
                <option value="">全部</option>
                {types.map((type) => (
                  <option key={type} value={type}>{TYPE_LABEL[type] ?? type}</option>
                ))}
              </select>
            </div>
            {tagFilter ? (
              <button type="button" className="btn sm sec" onClick={() => setTagFilter('')}>
                标签：{tagFilter} ✕
              </button>
            ) : null}
          </div>
        </div>

        {visible.length === 0 ? (
          <div className="empty-state">
            <span className="ic" aria-hidden="true">◌</span>
            <b>{cards.length === 0 ? '还没有已确认的知识卡片' : '没有匹配的卡片'}</b>
            <p>
              {cards.length === 0
                ? '知识卡片来自已审核发布并完成蒸馏的资料，可在「模型与密钥」页重建图谱。'
                : '换个关键词或类型再试。'}
            </p>
          </div>
        ) : (
          <div className="stack">
            {visible.map((card) => <CardRow key={card.id} card={card} onSelectTag={(tag) => setTagFilter(tag)} />)}
          </div>
        )}
      </div>
    </AsyncSection>
  )
}

function CardRow({ card, onSelectTag }: { card: BrainCard; onSelectTag: (tag: string) => void }): ReactElement {
  const tags = [...new Set([...(card.tags?.topics ?? []), ...(card.tags?.scenes ?? [])])]
  return (
    <div className="panel">
      <div className="panel-head">
        <span className="tag policy">{card.tags?.category === '业务事实' ? '事实切片' : (TYPE_LABEL[card.card_type] ?? card.card_type)}</span>
        <b>{card.title}</b>
        <span className="spacer" />
        {card.confidence !== undefined ? (
          <span className="hint">置信度 {Math.round(card.confidence * 100)}%</span>
        ) : null}
      </div>
      <p className="quote">{card.statement}</p>
      {card.cue ? (
        <div className="trace-item">
          <b>触发信号</b>
          <span>{card.cue}</span>
        </div>
      ) : null}
      {card.steps?.length ? (
        <div className="trace-item">
          <b>关键要点</b>
          <ul className="admin-ref-points">
            {card.steps.map((step, index) => <li key={index}>{step}</li>)}
          </ul>
        </div>
      ) : null}
      {card.boundary_note ? (
        <div className="trace-item">
          <b>边界说明</b>
          <span>{card.boundary_note}</span>
        </div>
      ) : null}
      {card.exclusions?.length ? (
        <div className="trace-item">
          <b>例外</b>
          <span>{card.exclusions.join('；')}</span>
        </div>
      ) : null}
      <div className="evidence-chips">
        {card.tags?.category ? (
          <button type="button" className="tag-btn tag neutral" onClick={() => onSelectTag(card.tags!.category!)}>
            {card.tags.category}
          </button>
        ) : null}
        {card.tags?.stability ? <span className="tag info">{card.tags.stability}</span> : null}
        {card.tags?.visibility ? <span className="tag neutral">{card.tags.visibility}</span> : null}
        {tags.map((tag) => (
          <button key={tag} type="button" className="tag-btn tag case" onClick={() => onSelectTag(tag)}>
            {tag}
          </button>
        ))}
        {card.relations?.length ? <span className="tag neutral">关联 {card.relations.length} 项</span> : null}
        {(card.kb_citation_ids ?? []).map((id) => (
          <button key={id} type="button" className="tag-btn tag judgment" onClick={() => onSelectTag(id)}>{id}</button>
        ))}
      </div>
    </div>
  )
}

function Metric({ label, value }: { label: string; value: number }): ReactElement {
  return (
    <div>
      <div style={{ fontSize: 'var(--fs-2xl)', fontWeight: 700, letterSpacing: '-.02em' }}>{value}</div>
      <div className="hint">{label}</div>
    </div>
  )
}
