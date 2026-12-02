import { spawn } from 'node:child_process'
import type { BrainReply } from './types.js'

interface Options {
  pythonBin: string
  pythonDir: string
  maxConcurrent: number
  outputLimit: number
  queryTimeoutMs: number
  writeTimeoutMs: number
}

export function createStdioClient(options: Options) {
  let running = 0
  return function call(payload: Record<string, unknown>, signal?: AbortSignal): Promise<BrainReply<unknown>> {
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' })
    if (running >= options.maxConcurrent) return Promise.resolve({ ok: false, reason: 'busy' })
    running++
    return new Promise(resolve => {
      const child = spawn(options.pythonBin, ['-B', '-m', 'analysis_agent.cli', 'stdio'], {
        cwd: options.pythonDir, shell: false, windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: options.pythonDir },
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      let chunks: Buffer[] = []
      let bytes = 0
      let settled = false
      const abort = () => finish({ ok: false, reason: 'aborted' }, true)
      const deadline = setTimeout(() => finish({ ok: false, reason: 'timeout' }, true),
        payload.action === 'query' ? options.queryTimeoutMs : options.writeTimeoutMs)
      const finish = (result: BrainReply<unknown>, kill = false) => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        signal?.removeEventListener('abort', abort)
        chunks = []
        if (kill) child.kill('SIGKILL')
        resolve(result)
      }
      child.on('error', () => finish({ ok: false, reason: 'unavailable' }))
      child.stdin.on('error', () => { /* close/error classifies the child exit */ })
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return
        bytes += chunk.length
        if (bytes > options.outputLimit) finish({ ok: false, reason: 'invalid_reply' }, true)
        else chunks.push(chunk)
      })
      child.once('close', code => {
        running--
        if (settled) return
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
          if (code === 0) finish({ ok: true, value })
          else finish({ ok: false, reason: 'rejected' })
        } catch {
          finish({ ok: false, reason: code === 0 ? 'invalid_reply' : 'unavailable' })
        }
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      else child.stdin.end(JSON.stringify(payload))
    })
  }
}
