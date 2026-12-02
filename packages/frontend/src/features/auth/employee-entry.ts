import type { AuthUser } from '@leader/shared'
import { ApiRequestError, authApi, workbenchApi } from '../../api/client.js'
import { requiredElement } from '../../components/workbench-dom.js'
import { mountEmployeeChat } from '../chat/employee-chat.js'

export function mountEmployeeWorkbench(root: HTMLElement): void {
  const entry = requiredElement(root, '[data-leader="entry"]')
  const workspace = requiredElement(root, '[data-leader="workspace"]')
  const identity = requiredElement(root, '[data-leader="identity"]')
  const status = requiredElement(root, '[data-leader="session-status"]')
  const loginError = requiredElement(root, '[data-leader="login-error"]')
  const login = requiredElement<HTMLFormElement>(root, '[data-leader="login"]')
  const username = requiredElement<HTMLInputElement>(root, '[data-act="username"]')
  const password = requiredElement<HTMLInputElement>(root, '[data-act="password"]')
  const signIn = requiredElement<HTMLButtonElement>(root, '[data-act="sign-in"]')
  const signOut = requiredElement<HTMLButtonElement>(root, '[data-act="sign-out"]')
  const chat = mountEmployeeChat(root, () => showLogin('登录已过期，请重新登录。'))
  let displayName = ''
  let usesSampleKnowledge = false

  function updateIdentity(): void {
    identity.textContent = [displayName || '员工工作台', usesSampleKnowledge ? '演示资料' : ''].filter(Boolean).join(' · ')
  }

  function showLogin(message = ''): void {
    chat.stop()
    workspace.hidden = signOut.hidden = status.hidden = true
    login.hidden = entry.hidden = false
    signOut.disabled = false
    displayName = ''
    updateIdentity()
    loginError.textContent = message
    login.reset()
    history.replaceState(null, '', '/login')
  }

  function enter(user: AuthUser): void {
    password.value = ''
    entry.hidden = true
    workspace.hidden = signOut.hidden = false
    displayName = user.displayName
    updateIdentity()
    history.replaceState(null, '', '/chat')
    void chat.start(user)
  }

  login.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (signIn.disabled) return
    signIn.disabled = true
    loginError.textContent = ''
    try {
      const session = await authApi.login({ username: username.value.trim(), password: password.value })
      enter(session.user)
    } catch (error) {
      loginError.textContent = error instanceof ApiRequestError ? error.message : '无法连接工作台，请重试。'
    } finally {
      signIn.disabled = false
    }
  })

  signOut.addEventListener('click', async () => {
    if (signOut.disabled) return
    signOut.disabled = true
    try {
      await authApi.logout()
      showLogin()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) showLogin()
      else chat.announce('退出失败，请重试。')
    } finally {
      signOut.disabled = false
    }
  })

  void authApi.me().then(({ user }) => enter(user)).catch((error: unknown) => {
    showLogin(error instanceof ApiRequestError && error.status === 401 ? '' : '无法检查登录状态，请重试登录。')
  })
  void workbenchApi.health().then(({ knowledgeMode }) => {
    usesSampleKnowledge = knowledgeMode === 'mock'
    updateIdentity()
  }).catch(() => {})
}
