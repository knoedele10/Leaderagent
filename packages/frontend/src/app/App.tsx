import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import type { AuthUser } from '@leader/shared'
import { preferenceApi, workbenchApi } from '../api/client'
import { AuthScreen } from '../features/auth/AuthScreen'
import { ChatWorkspace } from '../features/chat/ChatWorkspace'
import { InterviewWorkspace } from '../features/interview/InterviewWorkspace'
import { ReviewWorkspace } from '../features/review/ReviewWorkspace'
import { AdminWorkspace } from '../features/admin/AdminWorkspace'
import { ToolsProvider, useTools } from '../features/chat/ChatTools'
import { InspectorProvider } from './inspector'
import { useHashRoute, type RouteId } from './router'
import { SessionProvider, useSession } from './session'
import { applyTheme, readTheme, type Theme } from './theme'
import { ToastProvider, useToast } from './ui'

const RAIL: Record<RouteId, { label: string; icon: string }> = {
  chat: { label: '问答', icon: '◈' },
  interview: { label: '深聊', icon: '◎' },
  review: { label: '复盘', icon: '▤' },
  admin: { label: '管理', icon: '⚙' },
}

const ROLE_LABEL: Record<AuthUser['role'], string> = {
  employee: '员工',
  leader: '领导',
  admin: '管理员',
}

/** 角色可见的工作区：员工只问答，领导加深聊与复盘，管理员加管理后台。 */
export function navFor(role: AuthUser['role']): RouteId[] {
  if (role === 'leader') return ['chat', 'interview', 'review']
  if (role === 'admin') return ['chat', 'admin']
  return ['chat']
}

export function App(): ReactElement {
  const [theme, setTheme] = useState<Theme>(() => readTheme())
  useEffect(() => { applyTheme(theme) }, [theme])

  return (
    <ToastProvider>
      <SessionProvider>
        <ToolsProvider>
          <InspectorProvider>
            <AppBody
              theme={theme}
              onToggleTheme={() => setTheme((current) => (current === 'light' ? 'dark' : 'light'))}
            />
          </InspectorProvider>
        </ToolsProvider>
      </SessionProvider>
    </ToastProvider>
  )
}

function AppBody({ theme, onToggleTheme }: { theme: Theme; onToggleTheme: () => void }): ReactElement {
  const session = useSession()
  if (session.status === 'checking') return <BootScreen />
  if (session.status !== 'ready' || !session.user) return <AuthScreen />
  return (
    <Workbench
      user={session.user}
      theme={theme}
      onToggleTheme={onToggleTheme}
      onExpire={session.expire}
      onSignOut={session.signOut}
    />
  )
}

function BootScreen(): ReactElement {
  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh', gap: 12 }}>
      <span className="spinner" aria-hidden="true" style={{ width: 22, height: 22, color: 'var(--brand)' }} />
      <p className="hint">正在核对登录状态…</p>
    </div>
  )
}

interface WorkbenchProps {
  user: AuthUser
  theme: Theme
  onToggleTheme: () => void
  onExpire: (message?: string) => void
  onSignOut: () => Promise<void>
}

function Workbench({ user, theme, onToggleTheme, onExpire, onSignOut }: WorkbenchProps): ReactElement {
  const [route, navigate] = useHashRoute()
  const [menuOpen, setMenuOpen] = useState(false)
  const [listOpen, setListOpen] = useState(false)
  const [health, setHealth] = useState<{ label: string; tone?: string } | null>(null)
  const [preference, setPreference] = useState<'brief' | 'steps'>('steps')
  const tools = useTools()
  const toast = useToast()

  const available = useMemo(() => navFor(user.role), [user.role])
  const active: RouteId = available.includes(route) ? route : 'chat'

  useEffect(() => {
    preferenceApi.get()
      .then((result) => setPreference(result.style))
      .catch(() => { /* 偏好读取失败时保留默认分步答复 */ })
  }, [])

  useEffect(() => {
    workbenchApi.health()
      .then((result) => {
        if (result.knowledgeMode === 'mock') setHealth({ label: '模拟知识库', tone: 'caution' })
        else if (result.knowledgeReady) setHealth({ label: '正式知识库已就绪', tone: 'good' })
        else setHealth({ label: '正式知识库待就绪', tone: 'caution' })
      })
      .catch(() => { setHealth(null) })
  }, [])

  useEffect(() => {
    if (route !== active) navigate(active)
  }, [route, active, navigate])

  useEffect(() => {
    setListOpen(false)
  }, [active])

  const closeMenu = useCallback(() => setMenuOpen(false), [])

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menuOpen])

  const initial = user.displayName.slice(0, 1) || '·'

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button" className="icon-btn list-toggle" aria-label="展开条目列表"
            onClick={() => setListOpen((open) => !open)}
          >☰</button>
          <span className="brand">
            <span className="brand-mark" aria-hidden="true">L</span>
            <strong>Leaderagent</strong>
          </span>
          {health ? <span className="chip" data-tone={health.tone}>{health.label}</span> : null}
        </div>
        <div className="topbar-right">
          <button
            type="button" className="icon-btn" onClick={onToggleTheme}
            aria-label={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}
          >
            <span aria-hidden="true">{theme === 'light' ? '◐' : '◑'}</span>
          </button>
          <button
            type="button" className="account-btn"
            aria-haspopup="menu" aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <span className="avatar" aria-hidden="true">{initial}</span>
            <span className="account-meta">
              <span className="account-name">{user.displayName}</span>
              <span className="tag role">{ROLE_LABEL[user.role]}</span>
            </span>
          </button>
          {menuOpen ? (
            <div className="menu" role="menu">
              <p className="menu-head">{user.displayName} · {ROLE_LABEL[user.role]}</p>
              <label className="menu-pref">
                <span>答复偏好</span>
                <select
                  value={preference}
                  onChange={(event) => {
                    const style = event.target.value as 'brief' | 'steps'
                    setPreference(style)
                    void preferenceApi.save(style)
                      .then(() => toast.push('答复偏好已保存。', 'success'))
                      .catch(() => toast.push('答复偏好暂时无法保存。', 'error'))
                  }}
                >
                  <option value="steps">分步答复</option>
                  <option value="brief">精简答复</option>
                </select>
              </label>
              <div className="menu-sep" role="separator" />
              <button type="button" role="menuitem" onClick={() => { closeMenu(); tools.openKnowledge() }}>知识库检索</button>
              <button type="button" role="menuitem" onClick={() => { closeMenu(); tools.openMemories() }}>我的记忆</button>
              <div className="menu-sep" role="separator" />
              <button type="button" role="menuitem" className="danger" onClick={() => { closeMenu(); void onSignOut() }}>退出登录</button>
            </div>
          ) : null}
        </div>
      </header>

      <nav className="rail" aria-label="工作区">
        {available.map((id) => (
          <button
            key={id}
            type="button"
            className="rail-item"
            aria-current={active === id ? 'page' : undefined}
            onClick={() => navigate(id)}
          >
            <span className="rail-icon" aria-hidden="true">{RAIL[id].icon}</span>
            {RAIL[id].label}
          </button>
        ))}
      </nav>

      <div className="workspace-shell" data-list={active === 'chat' || active === 'interview' ? 'on' : 'off'} data-list-open={listOpen}>
        {active === 'chat' ? <ChatWorkspace user={user} onExpire={onExpire} /> : null}
        {active === 'interview' ? <InterviewWorkspace onExpire={onExpire} /> : null}
        {active === 'review' ? <ReviewWorkspace onExpire={onExpire} /> : null}
        {active === 'admin' ? <AdminWorkspace onExpire={onExpire} /> : null}
      </div>
    </div>
  )
}
