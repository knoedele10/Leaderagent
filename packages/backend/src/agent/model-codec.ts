export function stripThinkingBlocks(raw: string): string {
  // 去掉完整的 <think>...</think> 块，以及在流末尾截断时开头未闭合的 <think>... 段
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
  cleaned = cleaned.replace(/^[\s]*<think>[\s\S]*?(?=\{)/i, '')
  return cleaned.trim()
}

export function extractJsonObject<T>(rawContent: string): T | null {
  const trimmed = stripThinkingBlocks(rawContent)
  if (!trimmed) return null

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fencedMatch?.[1]?.trim() || trimmed

  try {
    return JSON.parse(candidate) as T
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T
      } catch {
        return null
      }
    }
    return null
  }
}

/**
 * 流式 <think>...</think> 过滤状态机，确保 qwen3 / r1 等推理模型的内部思考过程不泄露进最终正文增量。
 */
export function createThinkTagStreamFilter(): {
  push: (chunk: string) => string
  flush: () => string
} {
  let pending = ''
  let insideThink = false
  const OPEN_TAG = '<think>'
  const CLOSE_TAG = '</think>'

  const longestSuffixPrefix = (text: string, tag: string): number => {
    const lower = text.toLowerCase()
    const maxLen = Math.min(lower.length, tag.length - 1)
    for (let len = maxLen; len >= 1; len -= 1) {
      if (lower.endsWith(tag.slice(0, len))) {
        return len
      }
    }
    return 0
  }

  return {
    push(chunk: string): string {
      if (!chunk) return ''
      pending += chunk
      let out = ''

      while (pending.length > 0) {
        const lower = pending.toLowerCase()
        if (insideThink) {
          const closeIdx = lower.indexOf(CLOSE_TAG)
          if (closeIdx !== -1) {
            pending = pending.slice(closeIdx + CLOSE_TAG.length).replace(/^\s+/, '')
            insideThink = false
            continue
          }
          const keepSuffix = longestSuffixPrefix(pending, CLOSE_TAG)
          pending = keepSuffix > 0 ? pending.slice(-keepSuffix) : ''
          break
        } else {
          const openIdx = lower.indexOf(OPEN_TAG)
          if (openIdx !== -1) {
            out += pending.slice(0, openIdx)
            pending = pending.slice(openIdx + OPEN_TAG.length)
            insideThink = true
            continue
          }
          const keepSuffix = longestSuffixPrefix(pending, OPEN_TAG)
          const safeLen = pending.length - keepSuffix
          if (safeLen > 0) {
            out += pending.slice(0, safeLen)
            pending = pending.slice(safeLen)
          }
          break
        }
      }

      return out
    },

    flush(): string {
      if (insideThink) {
        pending = ''
        return ''
      }
      const rest = pending
      pending = ''
      return rest
    },
  }
}
