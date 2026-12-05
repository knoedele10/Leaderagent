import { useCallback, useEffect, useState } from 'react'

export type RouteId = 'chat' | 'interview' | 'review' | 'admin'

export const ROUTE_IDS: readonly RouteId[] = ['chat', 'interview', 'review', 'admin']

export function routeFromHash(hash: string): RouteId {
  const id = hash.replace(/^#\/?/, '').split('?')[0] ?? ''
  return (ROUTE_IDS as readonly string[]).includes(id) ? (id as RouteId) : 'chat'
}

export function useHashRoute(): [RouteId, (id: RouteId) => void] {
  const [route, setRoute] = useState<RouteId>(() => routeFromHash(window.location.hash))

  useEffect(() => {
    const onHashChange = () => setRoute(routeFromHash(window.location.hash))
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const navigate = useCallback((id: RouteId) => {
    window.location.hash = '#/' + id
  }, [])

  return [route, navigate]
}
