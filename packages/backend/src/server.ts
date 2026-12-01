import { createServer } from 'node:http'
import { createAgentRuntime } from './agent/index.js'
import { createMockKnowledgePort } from './knowledge-adapter/mock.js'
import { resolveWorkbenchDbPath } from './store/index.js'

const port = Number(process.env.PORT ?? 3001)
const host = process.env.HOST ?? '127.0.0.1'

const runtime = createAgentRuntime({
  knowledge: createMockKnowledgePort(),
})

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        ok: true,
        service: '@leader/backend',
        knowledgeMode: 'mock',
        workbenchDb: resolveWorkbenchDbPath(),
        agentReady: Boolean(runtime.knowledge),
      }),
    )
    return
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: '路由尚未实现。' } }))
})

server.listen(port, host, () => {
  console.log(`@leader/backend bootstrap listening at http://${host}:${port}`)
})
