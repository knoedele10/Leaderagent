import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react'
import type { AuthUser, UserRole } from '@leader/shared'
import { ApiRequestError, adminApi } from '../../api/client'
import { AsyncSection, Modal, useToast } from '../../app/ui'

const ROLE_LABEL: Record<UserRole, string> = { employee: '员工', leader: '领导', admin: '管理员' }
const ROLE_OPTIONS: UserRole[] = ['employee', 'leader', 'admin']

export function UsersPanel({ onExpire }: { onExpire: (message?: string) => void }): ReactElement {
  const [users, setUsers] = useState<AuthUser[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [busyId, setBusyId] = useState('')
  const [resetTarget, setResetTarget] = useState<AuthUser | null>(null)
  const [resetPassword, setResetPassword] = useState('')
  const [resetError, setResetError] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AuthUser | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const toast = useToast()

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const result = await adminApi.listUsers({
        ...(query.trim() ? { q: query.trim() } : {}),
        ...(roleFilter ? { role: roleFilter } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
      })
      setUsers(result.users)
      setPhase('ready')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '账号列表暂时无法加载，请稍后重试。')
      setPhase('error')
    }
  }, [onExpire, query, roleFilter, statusFilter])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 220)
    return () => window.clearTimeout(timer)
  }, [load])

  async function update(user: AuthUser, payload: { role?: UserRole; status?: 'active' | 'disabled' }): Promise<void> {
    setBusyId(user.id)
    try {
      const result = await adminApi.updateUser(user.id, payload)
      setUsers((current) => current.map((row) => (row.id === result.user.id ? result.user : row)))
      toast.push('账号已更新。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      toast.push(err instanceof ApiRequestError && err.status < 500 ? err.message : '更新失败，请稍后重试。', 'error')
    } finally {
      setBusyId('')
    }
  }

  async function submitReset(): Promise<void> {
    const target = resetTarget
    if (!target) return
    if (resetPassword.length < 6 || resetPassword.length > 128) {
      setResetError('密码长度须为 6-128 位字符。')
      return
    }
    setBusyId(target.id)
    try {
      await adminApi.resetPassword(target.id, resetPassword)
      setResetTarget(null)
      setResetPassword('')
      setResetError('')
      toast.push('密码已重置，该账号的登录会话已失效。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setResetError(err instanceof ApiRequestError && err.status < 500 ? err.message : '重置失败，请稍后重试。')
    } finally {
      setBusyId('')
    }
  }

  async function submitDelete(): Promise<void> {
    const target = deleteTarget
    if (!target) return
    setBusyId(target.id)
    setDeleteError('')
    try {
      await adminApi.deleteUser(target.id)
      setUsers((current) => current.filter((row) => row.id !== target.id))
      setDeleteTarget(null)
      toast.push('账号已删除。', 'success')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setDeleteError(err instanceof ApiRequestError && err.status < 500
        ? err.message
        : '删除失败，请稍后重试。')
    } finally {
      setBusyId('')
    }
  }

  return (
    <>
      <div className="panel" style={{ marginBottom: 14 }}>
        <div style={{ display: 'flex', gap: 9, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field" style={{ flex: '1 1 220px' }}>
            <label htmlFor="admin-user-query">搜索账号</label>
            <input
              id="admin-user-query" value={query} maxLength={64}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="按账号或姓名过滤"
            />
          </div>
          <div className="field">
            <label htmlFor="admin-role-filter">角色</label>
            <select id="admin-role-filter" value={roleFilter} onChange={(event) => setRoleFilter(event.target.value)}>
              <option value="">全部</option>
              {ROLE_OPTIONS.map((role) => <option key={role} value={role}>{ROLE_LABEL[role]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="admin-status-filter">状态</label>
            <select id="admin-status-filter" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              <option value="">全部</option>
              <option value="active">启用</option>
              <option value="disabled">禁用</option>
            </select>
          </div>
          <button type="button" className="btn pri" onClick={() => setCreating(true)}>+ 新建账号</button>
        </div>
      </div>

      <AsyncSection
        phase={phase === 'loading' ? 'loading' : phase === 'error' ? 'error' : 'normal'}
        error={{ message: error, retry: () => { void load() } }}
      >
        {users.length === 0 ? (
          <div className="empty-state">
            <span className="ic" aria-hidden="true">◌</span>
            <b>没有匹配的账号</b>
            <p>换个关键词或筛选条件再试，或直接新建一个账号。</p>
            <button type="button" className="btn sec" onClick={() => setCreating(true)}>新建账号</button>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>账号</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>创建时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <div>{user.displayName}</div>
                      <div className="hint">{user.username}</div>
                    </td>
                    <td>
                      <select
                        aria-label={user.displayName + ' 的角色'}
                        value={user.role}
                        disabled={busyId === user.id}
                        onChange={(event) => { void update(user, { role: event.target.value as UserRole }) }}
                      >
                        {ROLE_OPTIONS.map((role) => (
                          <option key={role} value={role}>{ROLE_LABEL[role]}</option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <span className={'tag ' + (user.status === 'active' ? 'ok' : 'dan')}>
                        {user.status === 'active' ? '启用' : '禁用'}
                      </span>
                    </td>
                    <td className="hint">{user.createdAt.slice(0, 10)}</td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button" className="btn sec sm"
                          disabled={busyId === user.id}
                          onClick={() => { void update(user, { status: user.status === 'active' ? 'disabled' : 'active' }) }}
                        >{user.status === 'active' ? '禁用' : '启用'}</button>
                        <button
                          type="button" className="btn sec sm"
                          onClick={() => { setResetTarget(user); setResetPassword(''); setResetError('') }}
                        >重置密码</button>
                        <button
                          type="button" className="btn dan sm"
                          onClick={() => { setDeleteTarget(user); setDeleteError('') }}
                        >删除</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AsyncSection>

      <CreateUserModal
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(created) => {
          setUsers((current) => [...current, created].sort((a, b) => a.username.localeCompare(b.username)))
          setCreating(false)
          toast.push('账号已创建。', 'success')
        }}
        onExpire={onExpire}
      />

      <Modal
        open={resetTarget !== null}
        title={'重置 ' + (resetTarget?.displayName ?? '') + ' 的密码'}
        hint="重置后该账号的现有登录会话会立即失效。"
        onClose={() => setResetTarget(null)}
      >
        <div className="field">
          <label htmlFor="admin-reset-password">新密码</label>
          <input
            id="admin-reset-password" type="password" autoComplete="new-password"
            maxLength={128} value={resetPassword}
            onChange={(event) => setResetPassword(event.target.value)}
          />
          {resetError ? <p className="field-error" role="alert">{resetError}</p> : null}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn gho" onClick={() => setResetTarget(null)}>取消</button>
          <button type="button" className="btn pri" disabled={busyId === resetTarget?.id} onClick={() => { void submitReset() }}>
            {busyId === resetTarget?.id ? '重置中…' : '确认重置'}
          </button>
        </div>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        title={'删除账号 ' + (deleteTarget?.displayName ?? '')}
        hint="该账号的会话、答复与个人数据会一并清除，相关复盘留痕也会随答复一并移除。若该账号已投递素材或处理过复盘，系统会拒绝删除，请改为禁用。"
        onClose={() => setDeleteTarget(null)}
      >
        {deleteError ? <p className="field-error" role="alert">{deleteError}</p> : null}
        <div className="modal-actions">
          <button type="button" className="btn gho" onClick={() => setDeleteTarget(null)}>取消</button>
          <button type="button" className="btn dan" disabled={busyId === deleteTarget?.id} onClick={() => { void submitDelete() }}>
            {busyId === deleteTarget?.id ? '删除中…' : '确认删除'}
          </button>
        </div>
      </Modal>
    </>
  )
}

function CreateUserModal({ open, onClose, onCreated, onExpire }: {
  open: boolean
  onClose: () => void
  onCreated: (user: AuthUser) => void
  onExpire: (message?: string) => void
}): ReactElement {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('employee')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (open) {
      setUsername('')
      setDisplayName('')
      setPassword('')
      setRole('employee')
      setError('')
    }
  }, [open])

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await adminApi.createUser({
        username: username.trim(),
        password,
        displayName: displayName.trim(),
        role,
      })
      onCreated(result.user)
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) { onExpire(); return }
      setError(err instanceof ApiRequestError && err.status < 500 ? err.message : '账号暂时无法创建，请稍后重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title="新建账号"
      hint="由管理员直接开号，可指定员工、领导或管理员角色。"
      onClose={onClose}
    >
      <form className="tool-form" onSubmit={(event) => { void submit(event) }}>
        <div className="field">
          <label htmlFor="admin-new-username">账号</label>
          <input
            id="admin-new-username" value={username} maxLength={32} required
            onChange={(event) => setUsername(event.target.value)}
            placeholder="3-32 位字母、数字或 ._-"
          />
        </div>
        <div className="field">
          <label htmlFor="admin-new-display">姓名</label>
          <input
            id="admin-new-display" value={displayName} maxLength={40} required
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="显示给同事的名字"
          />
        </div>
        <div className="field">
          <label htmlFor="admin-new-password">初始密码</label>
          <input
            id="admin-new-password" type="password" autoComplete="new-password"
            value={password} maxLength={128} required
            onChange={(event) => setPassword(event.target.value)}
            placeholder="6-128 位字符"
          />
        </div>
        <div className="field">
          <label htmlFor="admin-new-role">角色</label>
          <select id="admin-new-role" value={role} onChange={(event) => setRole(event.target.value as UserRole)}>
            {ROLE_OPTIONS.map((item) => (
              <option key={item} value={item}>{ROLE_LABEL[item]}</option>
            ))}
          </select>
        </div>
        {error ? <p className="field-error" role="alert">{error}</p> : null}
        <div className="modal-actions">
          <button type="button" className="btn gho" onClick={onClose}>取消</button>
          <button type="submit" className="btn pri" disabled={busy}>
            {busy ? '创建中…' : '创建账号'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
