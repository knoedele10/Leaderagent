import type { AuthUser } from '@leader/shared'
import { ApiRequestError, authApi, workbenchApi } from '../../api/client.js'
import { requiredElement } from '../../components/workbench-dom.js'
import { mountEmployeeChat } from '../chat/employee-chat.js'

const passwordStrengthLevels = {
  empty: { value: 0, label: '' },
  weak: { value: 28, label: '弱' },
  medium: { value: 60, label: '中等' },
  strong: { value: 100, label: '强' },
} as const

function estimatePasswordStrength(password: string, accountName: string): keyof typeof passwordStrengthLevels {
  if (!password) return 'empty'
  const folded = password.normalize('NFKC').toLowerCase()
  const characters = Array.from(folded.trim())
  const distinct = new Set(characters).size
  const stem = folded.trim().replace(/^[\p{N}\p{P}\p{S}]+|[\p{N}\p{P}\p{S}]+$/gu, '')
  const usesAccountName = Boolean(stem && stem === accountName.trim().normalize('NFKC').toLowerCase())
  const repeated = /^(.{1,16})\1+$/su.test(folded)
  const commonWord = /^(?:password|passw0rd|passwd|qwerty|admin|welcome|letmein|iloveyou|密码)$/u.test(stem)
  if (characters.length < 8 || distinct < 5 || repeated || commonWord || usesAccountName ||
      (/^\p{N}+$/u.test(folded) && characters.length < 14)) return 'weak'
  const containsLetter = /\p{L}/u.test(folded)
  const containsDigitOrSymbol = /[\p{N}\p{P}\p{S}]/u.test(folded)
  if (containsLetter && distinct >= 8 &&
      (characters.length >= 16 || (characters.length >= 12 && containsDigitOrSymbol))) return 'strong'
  return 'medium'
}

export function mountEmployeeWorkbench(root: HTMLElement): void {
  const entry = requiredElement(root, '[data-leader="entry"]')
  const header = requiredElement(root, '[data-leader="workbench-header"]')
  const workspace = requiredElement(root, '[data-leader="workspace"]')
  const identity = requiredElement(root, '[data-leader="identity"]')
  const account = requiredElement<HTMLDetailsElement>(root, '[data-leader="account-settings"]')
  const accountTrigger = requiredElement(root, '[data-act="account-settings"]')
  const accountMenu = requiredElement(root, '[data-leader="account-menu"]')
  const accountHeading = requiredElement(root, '[data-leader="account-heading"]')
  const settingsMenu = requiredElement(root, '[data-leader="settings-menu"]')
  const showSettingsButton = requiredElement(root, '[data-act="show-settings"]')
  const backButton = requiredElement(root, '[data-act="back-account-menu"]')
  const status = requiredElement(root, '[data-leader="session-status"]')
  const loginNotice = requiredElement(root, '[data-leader="login-notice"]')
  const loginAnnouncement = requiredElement(root, '[data-leader="login-announcement"]')
  const loginError = requiredElement(root, '[data-leader="login-error"]')
  const login = requiredElement<HTMLFormElement>(root, '[data-leader="login"]')
  const username = requiredElement<HTMLInputElement>(root, '[data-act="username"]')
  const password = requiredElement<HTMLInputElement>(root, '[data-act="password"]')
  const passwordToggle = requiredElement<HTMLButtonElement>(root, '[data-act="toggle-password"]')
  const strength = requiredElement(root, '[data-leader="password-strength"]')
  const meter = requiredElement<HTMLMeterElement>(strength, '[data-leader="password-meter"]')
  const strengthLabel = requiredElement(strength, '[data-leader="password-strength-label"]')
  const signIn = requiredElement<HTMLButtonElement>(root, '[data-act="sign-in"]')
  const loginSpinner = requiredElement(root, '[data-leader="login-spinner"]')
  const loginButtonLabel = requiredElement(root, '[data-leader="login-button-label"]')
  const signOut = requiredElement<HTMLButtonElement>(root, '[data-act="sign-out"]')
  let displayName = ''
  let usesSampleKnowledge = false
  // Ignore stale /api/auth/me results after the user already signed in (or out).
  // A late 401 can otherwise clear the fresh session cookie and bounce back to login.
  let authEpoch = 0

  function showSettings(show: boolean): void {
    accountMenu.hidden = show
    settingsMenu.hidden = !show
  }

  function closeAccountMenu(): void {
    account.open = false
    showSettings(false)
  }

  for (const key of ['open-knowledge', 'open-memory']) {
    requiredElement(settingsMenu, `[data-act="${key}"]`).addEventListener('click', closeAccountMenu)
  }
  const chat = mountEmployeeChat(root, () => showLogin('登录已过期，请重新登录。', 'info', true))

  function updateIdentity(): void {
    identity.textContent = accountHeading.textContent = displayName || '员工工作台'
    accountTrigger.title = usesSampleKnowledge ? `${identity.textContent} · 演示资料` : identity.textContent
  }

  function showPassword(visible: boolean): void {
    password.type = visible ? 'text' : 'password'
    const label = visible ? '隐藏密码' : '显示密码'
    passwordToggle.dataset.revealed = String(visible)
    passwordToggle.setAttribute('aria-label', label)
    passwordToggle.title = label
  }

  function updatePasswordStrength(): void {
    const level = estimatePasswordStrength(password.value, username.value)
    if (strength.dataset.level === level) return
    const { value, label } = passwordStrengthLevels[level]
    strength.dataset.level = level
    meter.value = value
    meter.setAttribute('aria-valuetext', label)
    strengthLabel.textContent = label
  }

  function setFieldError(field: HTMLInputElement, message = ''): void {
    const container = requiredElement(root, `[data-leader="${field.name}-field"]`)
    const error = requiredElement(root, `[data-leader="${field.name}-error"]`)
    if (message) {
      container.dataset.invalid = 'true'
      field.setAttribute('aria-invalid', 'true')
    } else {
      delete container.dataset.invalid
      field.removeAttribute('aria-invalid')
    }
    error.textContent = message
    error.hidden = !message
  }

  function showLoginNotice(message = '', tone: 'error' | 'info' = 'error'): void {
    loginNotice.dataset.tone = tone
    loginError.textContent = message
    loginNotice.hidden = !message
    loginAnnouncement.textContent = message
  }

  function setSubmitting(submitting: boolean): void {
    signIn.disabled = passwordToggle.disabled = username.readOnly = password.readOnly = submitting
    login.setAttribute('aria-busy', String(submitting))
    loginSpinner.hidden = !submitting
    loginButtonLabel.textContent = submitting ? '登录中…' : '登录'
    if (submitting) loginAnnouncement.textContent = '登录中…'
  }

  function showLogin(message = '', tone: 'error' | 'info' = 'error', focus = false): void {
    authEpoch += 1
    chat.stop()
    closeAccountMenu()
    header.hidden = workspace.hidden = status.hidden = true
    login.hidden = entry.hidden = false
    signOut.disabled = false
    displayName = ''
    updateIdentity()
    login.reset()
    showPassword(false)
    updatePasswordStrength()
    setFieldError(username)
    setFieldError(password)
    setSubmitting(false)
    showLoginNotice(message, tone)
    history.replaceState(null, '', '/login')
    if (focus) username.focus()
  }

  function enter(user: AuthUser): void {
    authEpoch += 1
    password.value = ''
    showPassword(false)
    updatePasswordStrength()
    entry.hidden = true
    header.hidden = workspace.hidden = false
    const name = user.displayName.trim()
    displayName = name && !/^[?？\uFFFD\s]+$/u.test(name) ? name : user.username
    updateIdentity()
    history.replaceState(null, '', '/chat')
    void chat.start(user)
  }

  passwordToggle.addEventListener('click', () => showPassword(password.type === 'password'))
  for (const field of [username, password]) {
    field.addEventListener('input', () => {
      setFieldError(field)
      showLoginNotice()
      updatePasswordStrength()
    })
  }
  password.addEventListener('change', updatePasswordStrength)
  login.addEventListener('focusin', updatePasswordStrength)

  login.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (signIn.disabled) return
    showLoginNotice()
    const accountName = username.value.trim()
    const submittedPassword = password.value
    setFieldError(username, accountName ? '' : '请输入账号。')
    setFieldError(password, submittedPassword ? '' : '请输入密码。')
    if (!accountName || !submittedPassword) {
      const firstMissingField = accountName ? password : username
      firstMissingField.focus()
      return
    }

    showPassword(false)
    setSubmitting(true)
    const epoch = authEpoch
    try {
      const session = await authApi.login({ username: accountName, password: submittedPassword })
      if (epoch !== authEpoch) return
      enter(session.user)
    } catch (error) {
      if (epoch !== authEpoch) return
      showLoginNotice(error instanceof ApiRequestError ? error.message : '无法连接工作台，请重试。')
      if (error instanceof ApiRequestError && error.status === 401) {
        password.value = ''
        updatePasswordStrength()
        password.focus()
      }
    } finally {
      if (epoch === authEpoch) setSubmitting(false)
    }
  })

  accountTrigger.addEventListener('click', () => {
    if (account.open) showSettings(false)
  })
  showSettingsButton.addEventListener('click', () => {
    showSettings(true)
    backButton.focus()
  })
  backButton.addEventListener('click', () => {
    showSettings(false)
    showSettingsButton.focus()
  })
  account.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !account.open) return
    event.preventDefault()
    closeAccountMenu()
    accountTrigger.focus()
  })
  document.addEventListener('click', (event) => {
    if (account.open && event.target instanceof Node && !account.contains(event.target)) closeAccountMenu()
  })

  signOut.addEventListener('click', async () => {
    if (signOut.disabled) return
    signOut.disabled = true
    try {
      await authApi.logout()
      showLogin('', 'error', true)
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) showLogin('', 'error', true)
      else chat.announce('退出失败，请重试。')
    } finally {
      signOut.disabled = false
    }
  })

  const bootEpoch = authEpoch
  void authApi.me().then(({ user }) => {
    if (bootEpoch !== authEpoch) return
    enter(user)
  }).catch((error: unknown) => {
    if (bootEpoch !== authEpoch) return
    showLogin(error instanceof ApiRequestError && error.status === 401 ? '' : '无法检查登录状态，请重试登录。')
  })
  void workbenchApi.health().then(({ knowledgeMode }) => {
    usesSampleKnowledge = knowledgeMode === 'mock'
    updateIdentity()
  }).catch(() => {})
}
