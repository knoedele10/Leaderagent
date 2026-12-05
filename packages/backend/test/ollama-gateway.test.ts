import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import {
  LOCAL_FALLBACK_MODEL_ID,
  createModelGateway,
  createThinkTagStreamFilter,
  extractJsonObject,
} from '../src/agent/model-gateway.js'

test('model codecs strip thinking from fenced JSON and across split stream tags', () => {
  const thinkFiltered = extractJsonObject<{ ok: boolean }>('<think>\n先思考一下\n</think>\n```json\n{"ok": true}\n```')
  assert.deepEqual(thinkFiltered, { ok: true })

  const filter = createThinkTagStreamFilter()
  const out = [
    filter.push('<thi'),
    filter.push('nk>隐藏推理过程</th'),
    filter.push('ink>\n正式回复：'),
    filter.push('第一句。'),
    filter.flush(),
  ].join('')
  assert.equal(out, '正式回复：第一句。')
})

test('keyless Ollama gateway discovers chat models and applies /no_think to JSON and SSE requests', async (t) => {
  const authHeaders: Array<string | undefined> = []
  const completions: unknown[] = []
  const fakeOllama = createServer(async (req, res) => {
    authHeaders.push(req.headers.authorization)
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [{ id: 'qwen2.5:7b' }, { id: 'qwen3:4b' }, { id: 'qwen2.5vl:7b' }, { id: 'bge-m3:latest' }],
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      completions.push(body)
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '<think>内部思考</think>\n```json\n{"ok": true}\n```' } }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"nk>不该输出</think>按规范，"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"交接先看清单。"}}]}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve, reject) => {
    fakeOllama.once('error', reject)
    fakeOllama.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve, reject) => {
    fakeOllama.close((error) => error ? reject(error) : resolve())
  }))
  const address = fakeOllama.address()
  assert.ok(address && typeof address === 'object')
  const gateway = createModelGateway(() => ({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    modelId: 'qwen3:4b',
    modelLabel: 'Ollama fixture',
    supportsImage: false,
  }))
  assert.equal(gateway.isRemoteConfigured(), true)

  const catalog = await gateway.getCatalog()
  assert.equal(catalog.defaultModelId, 'qwen3:4b')
  assert.deepEqual(catalog.models.map((m) => m.id), ['qwen2.5:7b', 'qwen3:4b', 'qwen2.5vl:7b', LOCAL_FALLBACK_MODEL_ID])
  assert.equal(catalog.models.find((m) => m.id === 'qwen2.5vl:7b')?.supportsImage, true)

  const prompts = { systemPrompt: '按要求回答。', userPrompt: '交接班有什么规范？' }
  assert.deepEqual(await gateway.completeJson<{ ok: boolean }>(prompts), { ok: true })
  const deltas: string[] = []
  const streamed = await gateway.streamText({ ...prompts, onDelta: (chunk) => { deltas.push(chunk) } })
  assert.deepEqual(deltas, ['按规范，', '交接先看清单。'])
  assert.equal(streamed, '按规范，交接先看清单。')

  const messages = [
    { role: 'system', content: `${prompts.systemPrompt}\n/no_think` },
    { role: 'user', content: prompts.userPrompt },
  ]
  assert.deepEqual(authHeaders, [undefined, undefined, undefined])
  assert.equal(completions.length, 2)
  assert.partialDeepStrictEqual(completions[0], {
    model: 'qwen3:4b', stream: false, response_format: { type: 'json_object' }, messages,
  })
  assert.partialDeepStrictEqual(completions[1], { model: 'qwen3:4b', stream: true, messages })
})
