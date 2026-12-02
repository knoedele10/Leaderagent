import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createWorkbenchApp } from '../backend/dist/index.js'

const html = await readFile(new URL('./index.html', import.meta.url))
const css = await readFile(new URL('./workbench.css', import.meta.url))
await readFile(new URL('./dist/main.js', import.meta.url))

const app = createWorkbenchApp({ seedDefaultUsers: false })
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
    contentType = 'text/html'
  } else if (path === '/workbench.css') {
    content = css
    contentType = 'text/css'
  } else if (/^\/dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.js$/.test(path)) {
    try {
      content = await readFile(new URL(`.${path}`, import.meta.url))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    contentType = 'text/javascript'
  }

  if (!content) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, {
    'Content-Type': `${contentType}; charset=utf-8`,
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
