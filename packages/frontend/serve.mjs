import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkbenchApp } from '../backend/dist/index.js'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = join(root, 'dist')
const html = await readFile(join(dist, 'index.html'))

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

const configuredMode = process.env.KNOWLEDGE_MODE ?? process.env.WORKBENCH_KNOWLEDGE_MODE
const app = createWorkbenchApp({
  seedDefaultUsers: false,
  ...(configuredMode === 'mock' || configuredMode === 'service'
    ? { knowledgeMode: configuredMode }
    : {}),
})

async function sendAsset(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  const relative = normalize(path).replace(/^([/\\])+/, '') || 'index.html'
  if (relative.startsWith('..')) {
    res.writeHead(404).end()
    return
  }
  let body
  let type = contentTypes[extname(relative)] ?? 'application/octet-stream'
  try {
    body = await readFile(join(dist, relative))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    body = undefined
  }
  if (!body) {
    // 带扩展名的未知路径按 404 处理，避免把缺失的静态资源伪装成 HTML。
    if (extname(relative)) {
      res.writeHead(404).end()
      return
    }
    // SPA 回退：无扩展名的路径交给前端路由接管。
    body = html
    type = 'text/html; charset=utf-8'
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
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
  await app.close()
  throw error
}
console.log(`Leaderagent workbench listening at http://${host}:${server.address().port}`)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  server.close()
  await app.close()
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
