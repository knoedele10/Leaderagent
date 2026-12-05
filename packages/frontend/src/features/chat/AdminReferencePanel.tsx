import { useState, type ReactElement } from 'react'
import type { AnswerReferenceItem, CitationItem, RunSnapshot } from '@leader/shared'
import { useInspector } from '../../app/inspector'

const KIND_LABEL: Record<AnswerReferenceItem['kind'], string> = {
  fact: '事实切片',
  policy: '制度条款',
  case: '历史案例',
  judgment: '领导判断',
  framework: '方法框架',
  style: '表达风格',
}

const SOURCE_LABEL: Record<NonNullable<AnswerReferenceItem['source']>, string> = {
  knowledge: '知识库',
  interview: '深聊沉淀',
  brain: '分身卡片',
}

const MATCH_LABEL: Record<string, string> = {
  direct: '直接命中',
  analogical: '类比迁移',
  none: '无直接卡片',
}

function openableCitation(item: AnswerReferenceItem): CitationItem | null {
  if (!item.citationId) return null
  const kind = item.kind === 'policy' || item.kind === 'fact' || item.kind === 'case' ? item.kind : 'judgment'
  return { citationId: item.citationId, kind, title: item.title, visibility: 'public' }
}

export function AdminReferencePanel({ run }: { run: RunSnapshot }): ReactElement {
  const inspector = useInspector()
  const [expanded, setExpanded] = useState(true)
  const composing = [...run.trace].reverse().find((step) => step.phase === 'composing')?.knowledge
  const references = composing?.references ?? []
  const styleGuidance = composing?.styleGuidance ?? []
  const matchMode = composing?.matchMode

  return (
    <div className="admin-ref-box" role="region" aria-label="管理员测试参考内容">
      <div className="admin-ref-head">
        <b>测试参考内容（{references.length} 条）</b>
        {matchMode ? <span className="tag neutral">{MATCH_LABEL[matchMode] ?? matchMode}</span> : null}
        <span className="spacer" />
        <button
          type="button" className="btn sm gho"
          onClick={() => inspector.openAdminReferences(references, { ...(matchMode ? { matchMode } : {}), styleGuidance })}
        >侧栏查看</button>
        <button type="button" className="btn sm gho" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : '展开'}
        </button>
      </div>

      {expanded ? (
        <div className="admin-ref-body">
          {styleGuidance.length ? (
            <div className="admin-ref-style">
              <span>生效风格：</span>
              {styleGuidance.map((line, i) => <span key={i} className="tag info">{line}</span>)}
            </div>
          ) : null}

          {references.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>本轮未命中知识切块或分身参考卡片。</p>
          ) : references.map((item, idx) => {
            const cit = openableCitation(item)
            return (
              <div key={item.id ?? item.citationId ?? idx} className="admin-ref-item">
                <div className="admin-ref-meta">
                  <span className="tag neutral">{KIND_LABEL[item.kind]}</span>
                  {item.source ? <span className="tag info">{SOURCE_LABEL[item.source]}</span> : null}
                  <b>{item.title}</b>
                  {item.score !== undefined ? <span className="hint">匹配度 {item.score}</span> : null}
                  {cit ? (
                    <button type="button" className="btn sm gho" onClick={() => inspector.openCitation(cit)}>原文</button>
                  ) : null}
                </div>
                <p className="admin-ref-summary">{item.summary}</p>
                {item.points.length ? (
                  <ul className="admin-ref-points">
                    {item.points.map((pt, i) => <li key={i}>{pt}</li>)}
                  </ul>
                ) : null}
                {item.tags.length ? (
                  <div className="evidence-chips" style={{ marginTop: 4 }}>
                    {item.tags.map((tag) => <span key={tag} className="tag case">{tag}</span>)}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
