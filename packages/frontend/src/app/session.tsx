import {
  createContext, useCallback, useContext, useEffect, useMemo, useState,
  type ReactElement, type ReactNode,
} from 'react'
import type { AuthUser } from '@leader/shared'
import { ApiRequestError, authApi } from '../api/client'

export type SessionStatus = 'checking' | 'anonymous' | 'ready'

interface SessionValue {
  status: SessionStatus
  user: AuthUser | null
  expiredMessage: string | null
  signIn: (username: string, password: string) => Promise<void>
  signUp: (username: string, password: string, displayName: string) => Promise<void>
  signOut: () => Promise<void>
  expire: (message?: string) => void
}

const SessionContext = createContext<SessionValue | null>(null)

export function SessionProvider({ children }: { children: ReactNode }): ReactElement {
  const [status, setStatus] = useState<SessionStatus>('checking')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [expiredMessage, setExpiredMessage] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    authApi.me()
      .then(({ user: current }) => {
        if (cancelled) return
        setUser(current)
        setStatus('ready')
      })
      .catch(() => {
        if (!cancelled) setStatus('anonymous')
      })
    return () => { cancelled = true }
  }, [])

  const signIn = useCallback(async (username: string, password: string) => {
    const session = await authApi.login({ username, password })
    setUser(session.user)
    setExpiredMessage(null)
    setStatus('ready')
  }, [])

  const signUp = useCallback(async (username: string, password: string, displayName: string) => {
    const session = await authApi.register({ username, password, displayName })
    setUser(session.user)
    setExpiredMessage(null)
    setStatus('ready')
  }, [])

  const signOut = useCallback(async () => {
    try {
      await authApi.logout()
    } catch (error) {
      if (!(error instanceof ApiRequestError && error.status === 401)) throw error
    }
    setUser(null)
    setStatus('anonymous')
  }, [])

  const expire = useCallback((message = '登录已过期，请重新登录。') => {
    setUser(null)
    setStatus('anonymous')
    setExpiredMessage(message)
  }, [])

  const value = useMemo<SessionValue>(
    () => ({ status, user, expiredMessage, signIn, signUp, signOut, expire }),
    [status, user, expiredMessage, signIn, signUp, signOut, expire],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useSession 必须在 SessionProvider 内使用')
  return value
}
