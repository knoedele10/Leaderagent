import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'

const htmlTemplate = await readFile(new URL('./index.html', import.meta.url), 'utf8')
await readFile(new URL('./dist/main.js', import.meta.url))
const assetVersion = String(Date.now())
const html = Buffer.from(
  htmlTemplate
    .replaceAll('href="/workbench.css"', `href="/workbench.css?v=${assetVersion}"`)
    .replaceAll('href="/login.css"', `href="/login.css?v=${assetVersion}"`)
    .replaceAll('src="/dist/main.js"', `src="/dist/main.js?v=${assetVersion}"`),
  'utf8',
)

const staticAssets = new Map()
for (const path of ['/workbench.css', '/login.css']) {
  staticAssets.set(path, {
    content: await readFile(new URL(`.${path}`, import.meta.url)),
    contentType: 'text/css; charset=utf-8',
  })
}
for (const weight of [400, 500, 600, 700]) {
  const path = `/assets/fonts/inter-latin-${weight}-normal.woff2`
  staticAssets.set(path, {
    content: await readFile(new URL(`.${path}`, import.meta.url)),
    contentType: 'font/woff2',
  })
}
const loginArtwork = '/assets/login-artwork.jpg'
staticAssets.set(loginArtwork, {
  content: await readFile(new URL(`.${loginArtwork}`, import.meta.url)),
  contentType: 'image/jpeg',
})

const port = Number(process.env.PORT ?? 3001)
const upstream = process.env.WORKBENCH_API_UPSTREAM ? new URL(process.env.WORKBENCH_API_UPSTREAM) : undefined
if (upstream && (
  upstream.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(upstream.hostname) ||
  !upstream.port || Number(upstream.port) === port || upstream.href !== `${upstream.origin}/`
)) {
  throw new Error('WORKBENCH_API_UPSTREAM must be a loopback HTTP origin on a different port.')
}

let app
if (!upstream) {
  const { createWorkbenchApp } = await import('../backend/dist/index.js')
  const configuredMode = process.env.KNOWLEDGE_MODE ?? process.env.WORKBENCH_KNOWLEDGE_MODE
  app = createWorkbenchApp({
    seedDefaultUsers: false,
    knowledgeMode: configuredMode === 'service' ? 'service' : 'mock',
  })
}
const pagePaths = new Set(['/', '/login', '/chat'])

function forwardHeaders(headers) {
  const connectionHeaders = headers.connection?.toLowerCase().split(',').map((name) => name.trim()) ?? []
  const excluded = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
    'trailer', 'transfer-encoding', 'upgrade', ...connectionHeaders,
  ])
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)))
}

function forwardBackend(req, res) {
  // Keep the browser-facing Host and Origin paired for the backend's origin checks.
  const proxy = request(upstream, { method: req.method, path: req.url, headers: forwardHeaders(req.headers) }, (response) => {
    res.writeHead(response.statusCode, forwardHeaders(response.headers))
    response.on('error', (error) => res.destroy(error))
    response.pipe(res)
  })
  proxy.on('error', () => {
    if (res.headersSent || res.destroyed) {
      res.destroy()
      return
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '本地后端暂时无法连接。' } }))
  })
  req.on('error', (error) => proxy.destroy(error))
  res.on('close', () => {
    if (!res.writableFinished) proxy.destroy()
  })
  req.pipe(proxy)
}

async function sendAsset(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }

  let content
  let contentType
  if (pagePaths.has(path)) {
    content = html
    contentType = 'text/html; charset=utf-8'
  } else if (staticAssets.has(path)) {
    const asset = staticAssets.get(path)
    content = asset.content
    contentType = asset.contentType
  } else if (/^\/dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.js$/.test(path)) {
    try {
      content = await readFile(new URL(`.${path}`, import.meta.url))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    contentType = 'text/javascript; charset=utf-8'
  }

  if (!content) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : content)
}

const server = createServer((req, res) => {
  if (upstream && !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.host ?? '')) {
    res.writeHead(400).end()
    return
  }
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/api' || path.startsWith('/api/') || path === '/app' || path.startsWith('/app/')) {
    if (upstream) forwardBackend(req, res)
    else app.handler(req, res)
    return
  }
  void sendAsset(req, res, path).catch((error) => {
    console.error('Workbench asset request failed:', error.message)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})

const host = '127.0.0.1'
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
} catch (error) {
  await app?.close()
  throw error
}
console.log(`Leaderagent workbench listening at http://${host}:${server.address().port}${upstream ? ` (API: ${upstream.origin})` : ''}`)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  server.close()
  await app?.close()
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
