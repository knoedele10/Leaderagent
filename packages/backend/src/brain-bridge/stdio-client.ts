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
      let failure: BrainReply<unknown> | undefined
      const abort = () => fail({ ok: false, reason: 'aborted' }, true)
      const deadline = setTimeout(() => fail({ ok: false, reason: 'timeout' }, true),
        payload.action === 'query' ? options.queryTimeoutMs : options.writeTimeoutMs)
      const fail = (result: BrainReply<unknown>, kill = false) => {
        if (failure) return
        failure = result
        chunks = []
        if (kill) child.kill('SIGKILL')
      }
      child.on('error', () => fail({ ok: false, reason: 'unavailable' }))
      child.stdin.on('error', () => { /* close/error classifies the child exit */ })
      child.stdout.on('data', (chunk: Buffer) => {
        if (failure) return
        bytes += chunk.length
        if (bytes > options.outputLimit) fail({ ok: false, reason: 'invalid_reply' }, true)
        else chunks.push(chunk)
      })
      child.once('close', code => {
        running--
        clearTimeout(deadline)
        signal?.removeEventListener('abort', abort)
        // Do not hand the write lock to the next child until this child has exited.
        if (failure) { resolve(failure); return }
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
          resolve(code === 0 ? { ok: true, value } : { ok: false, reason: 'rejected' })
        } catch {
          resolve({ ok: false, reason: code === 0 ? 'invalid_reply' : 'unavailable' })
        }
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      else child.stdin.end(JSON.stringify(payload))
    })
  }
}
