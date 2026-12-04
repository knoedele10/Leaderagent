// A Brain directory can be shared by multiple bridge instances. Serialize all writes (including background embedding refreshes).
const tails = new Map<string, Promise<void>>()

export function queueBrainWrite<T>(dir: string, write: () => Promise<T>): Promise<T> {
  const next = (tails.get(dir) ?? Promise.resolve()).then(write)
  const settled = next.then(() => {}, () => {})
  tails.set(dir, settled)
  void settled.then(() => { if (tails.get(dir) === settled) tails.delete(dir) })
  return next
}
