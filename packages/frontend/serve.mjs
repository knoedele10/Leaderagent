import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createWorkbenchApp, openConfiguredKnowledge } from '../backend/dist/index.js'

const html = await readFile(new URL('./index.html', import.meta.url))
await readFile(new URL('./dist/main.js', import.meta.url))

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

const configuredKnowledge = openConfiguredKnowledge()
let app
try {
  app = createWorkbenchApp({
    seedDefaultUsers: false,
    ...(configuredKnowledge ? { knowledge: configuredKnowledge.knowledge } : {}),
  })
} catch (error) {
  configuredKnowledge?.close()
  throw error
}
const pagePaths = new Set(['/', '/login', '/chat'])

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
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/api' || path.startsWith('/api/')) {
    app.handler(req, res)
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
    server.listen(Number(process.env.PORT ?? 3001), host, resolve)
  })
} catch (error) {
  await closeApp()
  throw error
}
console.log(`Leaderagent workbench listening at http://${host}:${server.address().port}`)

let closing = false
async function closeApp() {
  try {
    await app.close()
  } finally {
    configuredKnowledge?.close()
  }
}

async function shutdown() {
  if (closing) return
  closing = true
  server.close()
  await closeApp()
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
