import { useEffect, useState, type FormEvent, type ReactElement } from 'react'
import { ApiRequestError } from '../../api/client'
import { useSession } from '../../app/session'

type Mode = 'login' | 'register'

interface FieldErrors {
  username?: string
  password?: string
  displayName?: string
}

export function AuthScreen(): ReactElement {
  const { signIn, signUp, expiredMessage } = useSession()
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [notice, setNotice] = useState<{ message: string; tone: 'error' | 'info' } | null>(
    expiredMessage ? { message: expiredMessage, tone: 'info' } : null,
  )
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setErrors({})
    setNotice(null)
  }, [mode])

  function switchMode(next: Mode): void {
    setMode(next)
    setPassword('')
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (busy) return
    const account = username.trim()
    const nextErrors: FieldErrors = {}
    if (!account) nextErrors.username = '请输入账号。'
    if (!password) nextErrors.password = '请输入密码。'
    if (mode === 'register' && !displayName.trim()) nextErrors.displayName = '请填写姓名。'
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length) return

    setBusy(true)
    setNotice(null)
    try {
      if (mode === 'login') await signIn(account, password)
      else await signUp(account, password, displayName.trim())
    } catch (error) {
      const message = error instanceof ApiRequestError ? error.message : '暂时无法连接工作台，请重试。'
      setNotice({ message, tone: 'error' })
      if (error instanceof ApiRequestError && error.status === 401) {
        setPassword('')
        setErrors({ password: '账号或密码不正确。' })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="auth-screen">
      <div className="auth-aside">
        <div className="auth-brand">
          <span className="brand-mark" aria-hidden="true">L</span>
          <strong>Leaderagent</strong>
        </div>
        <h1>把领导的判断，变成团队随时可查的依据。</h1>
        <p>向领导数字分身提问，得到带出处的答复；本人可在深聊与复盘中持续校准它。</p>
        <ul className="auth-points">
          <li><b>可核验</b><span>每条答复都能打开制度、事实或案例原文</span></li>
          <li><b>有边界</b><span>把握度与高风险提示写在答复最显眼处</span></li>
          <li><b>可纠偏</b><span>存疑一键送交领导复盘，纠正后写回知识库</span></li>
        </ul>
      </div>

      <div className="auth-panel">
        <div className="auth-card">
          <div className="auth-tabs" role="tablist" aria-label="登录或注册">
            <button
              type="button" role="tab" aria-selected={mode === 'login'}
              onClick={() => switchMode('login')}
            >登录</button>
            <button
              type="button" role="tab" aria-selected={mode === 'register'}
              onClick={() => switchMode('register')}
            >注册员工账号</button>
          </div>

          <h1>{mode === 'login' ? '登录工作台' : '注册员工账号'}</h1>
          <p className="auth-hint">
            {mode === 'login' ? '用你的工作台账号继续。' : '注册后即可向分身提问。'}
          </p>

          {notice ? <p className="auth-status" data-tone={notice.tone}>{notice.message}</p> : null}

          <form onSubmit={(event) => { void submit(event) }} noValidate>
            <div className="field" data-invalid={errors.username ? 'true' : undefined}>
              <label htmlFor="auth-username">账号</label>
              <input
                id="auth-username" name="username" autoComplete="username" autoCapitalize="none"
                spellCheck={false} maxLength={32} required
                value={username}
                onChange={(event) => { setUsername(event.target.value); setErrors((c) => ({ ...c, username: undefined })) }}
                aria-invalid={errors.username ? true : undefined}
                placeholder="输入员工账号"
              />
              {errors.username ? <p className="field-error" role="alert">{errors.username}</p> : null}
            </div>

            {mode === 'register' ? (
              <div className="field" data-invalid={errors.displayName ? 'true' : undefined}>
                <label htmlFor="auth-display">姓名</label>
                <input
                  id="auth-display" name="displayName" autoComplete="name" maxLength={40} required
                  value={displayName}
                  onChange={(event) => { setDisplayName(event.target.value); setErrors((c) => ({ ...c, displayName: undefined })) }}
                  aria-invalid={errors.displayName ? true : undefined}
                  placeholder="显示给同事的名字"
                />
                {errors.displayName ? <p className="field-error" role="alert">{errors.displayName}</p> : null}
              </div>
            ) : null}

            <div className="field" data-invalid={errors.password ? 'true' : undefined}>
              <label htmlFor="auth-password">密码</label>
              <div className="input-wrap">
                <input
                  id="auth-password" name="password" type={showPassword ? 'text' : 'password'}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  maxLength={128} required
                  value={password}
                  onChange={(event) => { setPassword(event.target.value); setErrors((c) => ({ ...c, password: undefined })) }}
                  aria-invalid={errors.password ? true : undefined}
                  placeholder="输入密码"
                />
                <button
                  type="button" className="input-toggle"
                  onClick={() => setShowPassword((visible) => !visible)}
                  aria-controls="auth-password"
                >{showPassword ? '隐藏' : '显示'}</button>
              </div>
              {errors.password ? <p className="field-error" role="alert">{errors.password}</p> : null}
            </div>

            <button type="submit" className="btn pri" disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              <span>{busy ? '处理中…' : mode === 'login' ? '登录' : '创建账号'}</span>
            </button>
          </form>

          <p className="auth-note">
            {mode === 'login'
              ? '还没有账号？切换到「注册员工账号」自助开通。'
              : '注册后默认为「普通员工」角色，领导与管理权限由管理员在后台分配。'}
          </p>
        </div>
      </div>
    </section>
  )
}
