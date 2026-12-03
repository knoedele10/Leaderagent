import { isRecord, type BrainReply } from './types.js'

/** One coalesced refresh per brain bridge, outside the request lifecycle. */
export function createVectorRefresh(
  run: (signal: AbortSignal) => Promise<BrainReply<unknown>>,
  options: { debounceMs?: number; retryMs?: readonly number[] } = {},
) {
  const debounce = options.debounceMs ?? 120
  const retries = options.retryMs ?? [500, 2_000, 8_000]
  const ctrl = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let running = false
  let dirty = false
  let attempt = 0
  const arm = (delay: number) => {
    if (ctrl.signal.aborted || running || timer) return
    timer = setTimeout(() => { timer = undefined; void tick() }, delay)
    timer.unref()
  }
  async function tick() {
    if (ctrl.signal.aborted) return
    running = true
    dirty = false
    let done = false
    try {
      const reply = await run(ctrl.signal)
      done = reply.ok && isRecord(reply.value) && (reply.value.status === 'ready' || reply.value.status === 'disabled')
    } catch { /* keep publication available even if the model cannot refresh */ }
    finally {
      running = false
      if (dirty) arm(debounce)
      else if (!done && retries[attempt] !== undefined) arm(retries[attempt++]!)
      else attempt = 0
    }
  }
  return {
    schedule() {
      if (ctrl.signal.aborted) return
      dirty = true
      attempt = 0
      arm(debounce)
    },
    close() {
      ctrl.abort()
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
