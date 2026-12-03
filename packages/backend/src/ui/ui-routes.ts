import type { ServerResponse } from 'node:http'
import { workbenchClient } from './client-core.js'
import { chatClient } from './client-chat.js'
import { opsClient } from './client-ops.js'
import { domClient } from './client-dom.js'
import { streamClient } from './client-stream.js'
import { dialogClient } from './client-dialogs.js'
import { leaderClient } from './client-leader.js'
import { adminClient } from './client-admin.js'
import { cardsClient } from './client-cards.js'
import { memoryClient } from './client-memory.js'
import { settingsClient } from './client-settings.js'
import { traceClient } from './client-trace.js'
import { workbenchCss } from './styles.js'
import { workbenchHtml, workbenchIcon } from './template.js'

const resources = new Map<string, { type: string; body: string }>([
  ['/app', { type: 'text/html; charset=utf-8', body: workbenchHtml }],
  ['/app/styles.css', { type: 'text/css; charset=utf-8', body: workbenchCss }],
  ['/app/app.js', { type: 'text/javascript; charset=utf-8', body: workbenchClient }],
  ['/app/chat.js', { type: 'text/javascript; charset=utf-8', body: chatClient }],
  ['/app/ops.js', { type: 'text/javascript; charset=utf-8', body: opsClient }],
  ['/app/dom.js', { type: 'text/javascript; charset=utf-8', body: domClient }],
  ['/app/stream.js', { type: 'text/javascript; charset=utf-8', body: streamClient }],
  ['/app/dialogs.js', { type: 'text/javascript; charset=utf-8', body: dialogClient }],
  ['/app/leader.js', { type: 'text/javascript; charset=utf-8', body: leaderClient }],
  ['/app/admin.js', { type: 'text/javascript; charset=utf-8', body: adminClient }],
  ['/app/cards.js', { type: 'text/javascript; charset=utf-8', body: cardsClient }],
  ['/app/trace.js', { type: 'text/javascript; charset=utf-8', body: traceClient }],
  ['/app/settings.js', { type: 'text/javascript; charset=utf-8', body: settingsClient }],
  ['/app/memory.js', { type: 'text/javascript; charset=utf-8', body: memoryClient }],
  ['/app/icon.svg', { type: 'image/svg+xml; charset=utf-8', body: workbenchIcon }],
])
const security = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; "
    + "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

/** This explicit manifest serves only immutable in-module text, never a path selected from disk. */
export function handleUiRoutes(method: string, pathname: string, res: ServerResponse): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (pathname === '/' || pathname === '/app/') {
    res.writeHead(302, { ...security, Location: '/app' })
    res.end()
    return true
  }
  const resource = resources.get(pathname)
  if (!resource) return false
  res.writeHead(200, { ...security, 'Content-Type': resource.type, 'Content-Length': Buffer.byteLength(resource.body) })
  res.end(method === 'HEAD' ? undefined : resource.body)
  return true
}
