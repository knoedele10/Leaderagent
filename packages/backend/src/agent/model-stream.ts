import { createThinkTagStreamFilter } from './model-codec.js'

const streamLimit = 64 * 1024
const wireLimit = 2 * 1024 * 1024

export async function readModelStream(response: Response, onDelta: (text: string) => void | Promise<void>): Promise<string> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Model stream request failed with HTTP ${response.status}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const filter = createThinkTagStreamFilter()
  let line = ''
  let lineBytes = 0
  let fullText = ''
  let textBytes = 0
  let rawBytes = 0

  async function emit(visible: string) {
    if (!visible) return
    textBytes += Buffer.byteLength(visible)
    if (textBytes > streamLimit) throw new Error('Model stream exceeds the size limit')
    fullText += visible
    await onDelta(visible)
  }

  async function handleLine(raw: string): Promise<boolean> {
    const text = raw.trim()
    if (!text.startsWith('data:')) return false
    const payload = text.slice(5).trim()
    if (payload === '[DONE]') return true
    let piece: unknown
    try {
      const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown } }> }
      piece = parsed?.choices?.[0]?.delta?.content
    } catch {
      return false
    }
    if (typeof piece === 'string') await emit(filter.push(piece))
    return false
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      rawBytes += value.byteLength
      if (rawBytes > wireLimit) throw new Error('Model stream wire limit exceeded')
      for (let start = 0; start < value.byteLength;) {
        const end = value.indexOf(10, start)
        const boundary = end < 0 ? value.byteLength : end
        lineBytes += boundary - start
        if (lineBytes > streamLimit) throw new Error('Model stream line exceeds the size limit')
        line += decoder.decode(value.subarray(start, boundary), { stream: end < 0 })
        if (end < 0) break
        if (await handleLine(line)) {
          await emit(filter.flush())
          return fullText
        }
        line = ''
        lineBytes = 0
        start = end + 1
      }
    }
    await handleLine(line + decoder.decode())
    await emit(filter.flush())
    return fullText
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
