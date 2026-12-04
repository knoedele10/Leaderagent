import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { isLocalEndpointUrl, resolveModelPeer, validateModelBaseUrl } from '../src/agent/model-url-guard.js'
import { readResponseTextBounded, sendModel } from '../src/agent/model-transport.js'
import { readModelStream } from '../src/agent/model-stream.js'

test('model URLs require HTTPS except for loopback and reject reserved ranges and URL suffixes', () => {
  for (const host of ['169.254.169.254', '100.100.100.200', '0.0.0.0', '[::]', '[fd00:ec2::254]', '[fe80::1]',
    '[::ffff:169.254.169.254]', 'metadata.google.internal.', 'metadata.tencentyun.com.',
    '[64:ff9b::169.254.169.254]', '[::ffff:0:169.254.169.254]', '[64:ff9b::127.0.0.1]', '[::ffff:0:127.0.0.1]',
    '[64:ff9b:1::1]', '[::127.0.0.1]', '[fec0::1]', '[ff02::1]', '224.0.0.1', '240.0.0.1']) {
    assert.throws(() => validateModelBaseUrl(`https://${host}/v1`), /安全限制/)
  }
  for (const suffix of ['?query=x', '?', '#anchor', '#']) {
    assert.throws(() => validateModelBaseUrl(`https://model.example/v1${suffix}`), /查询参数或片段/)
  }
  assert.throws(() => validateModelBaseUrl('http://model.example/v1'), /HTTPS/)
  for (const host of ['127.0.0.2', '[::1]', '[::ffff:127.0.0.2]', 'localhost.']) {
    assert.equal(isLocalEndpointUrl(validateModelBaseUrl(`http://${host}/v1`)), true)
  }
})

test('all resolved peers are checked before a peer can be selected; localhost never uses external DNS', async () => {
  const url = new URL('https://model.example./v1')
  assert.deepEqual(await resolveModelPeer(url, async host => {
    assert.equal(host, 'model.example')
    return [{ address: '203.0.113.4', family: 4 }]
  }), { address: '203.0.113.4', family: 4 })
  for (const address of ['127.0.0.1', '100.64.0.20', '::ffff:a9fe:a9fe']) {
    await assert.rejects(resolveModelPeer(url, async () => [
      { address: '203.0.113.4', family: 4 }, { address, family: address.includes(':') ? 6 : 4 },
    ]), /restricted address/)
  }
  assert.deepEqual(await resolveModelPeer(new URL('http://localhost./v1'), async () => assert.fail('unexpected DNS')),
    { address: '127.0.0.1', family: 4 })
})

function body(chunks: string[]) {
  let cancelled = false
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { const next = chunks.shift(); if (next === undefined) controller.close(); else controller.enqueue(encoder.encode(next)) },
    cancel() { cancelled = true },
  })
  return { response: new Response(stream), cancelled: () => cancelled }
}

test('bounded body reads count bytes and close the reader after crossing the limit', async () => {
  const fixture = body(['中文', '再写', 'remaining', 'remaining'])
  await assert.rejects(readResponseTextBounded(fixture.response, 8), /size limit/)
  assert.equal(fixture.cancelled(), true)
})

const sse = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`

test('model streams enforce line and visible output limits, release the reader, and accept a trailing event', async () => {
  const tail = body([sse('无换行也能读到。')])
  assert.equal(await readModelStream(tail.response, () => {}), '无换行也能读到。')
  const longLine = body(['x'.repeat(65537), 'remaining', 'remaining'])
  await assert.rejects(readModelStream(longLine.response, () => {}), /line exceeds/)
  assert.equal(longLine.cancelled(), true)
  const visible = sse('中'.repeat(12000)) + '\n'
  const manyLines = body([visible, visible, visible, visible])
  await assert.rejects(readModelStream(manyLines.response, () => {}), /stream exceeds/)
  assert.equal(manyLines.cancelled(), true)
  const heartbeatBatch = ': keep-alive\n'.repeat(4096)
  const wire = body(Array(45).fill(heartbeatBatch))
  await assert.rejects(readModelStream(wire.response, () => assert.fail('heartbeat is not content')), /wire limit/)
  assert.equal(wire.cancelled(), true)
})

test('transport uses only the supplied lifetime signal and does not start its default timer', async t => {
  const server = createServer((_req, res) => setTimeout(() => res.end('OK'), 30))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const port = (server.address() as { port: number }).port
  const signal = new AbortController().signal
  const original = AbortSignal.timeout.bind(AbortSignal)
  const clock = t.mock.method(AbortSignal, 'timeout', (ms: number) => original(ms === 20_000 ? 1 : ms))
  assert.equal(await (await sendModel(`http://127.0.0.1:${port}/v1`, { method: 'GET', signal }, true)).text(), 'OK')
  assert.equal(clock.mock.calls.some(call => call.arguments[0] === 20_000), false)
})
