import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { isRecord, type BrainArtifacts, type BrainReply, type BrainRole } from './types.js'

const SHA = /^[a-f0-9]{64}$/
const SKILL = /^SKILL-[\w-]{1,100}$/
async function boundedRead(root: string, name: string, max: number) {
  const canonical = await realpath(join(root, name))
  if (relative(root, canonical) !== name.replaceAll('/', sep)) throw new Error('Unexpected artifact location')
  const handle = await open(canonical, 'r')
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Not a regular artifact')
    const buf = Buffer.alloc(max + 1)
    let total = 0
    while (total <= max) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null)
      if (bytesRead === 0) return buf.subarray(0, total)
      total += bytesRead
    }
    throw new Error('Artifact exceeds limit')
  } finally {
    await handle.close()
  }
}

export function createArtifactLoader(brainDir: string) {
  const cache = new Map<string, { sha: string; text: string }>()
  let observedVersion = ''
  return async function load(role: BrainRole, skillIds: string[]): Promise<BrainReply<BrainArtifacts>> {
    try {
      const root = await realpath(brainDir)
      const manifestFile = 'prompts/prompt_manifest.json'
      const snapshot = async () => boundedRead(root, manifestFile, 128 * 1024)
      const began = await snapshot()
      const raw: unknown = JSON.parse(began.toString('utf8'))
      if (!isRecord(raw) || typeof raw.version !== 'string' || !SHA.test(raw.version) || !isRecord(raw.artifacts)) {
        return { ok: false, reason: 'invalid_reply' }
      }
      const version = raw.version
      if (observedVersion !== version) {
        observedVersion = version
        cache.clear()
      }
      const entries = raw.artifacts
      const promptFile = role === 'leader' ? 'prompts/leader_system_prompt.md' : 'prompts/employee_system_prompt.md'
      const skillPaths = [...new Set(skillIds)].filter(id => SKILL.test(id)).slice(0, 4)
        .map(id => `skills/${id}.md`).filter(path => Object.hasOwn(entries, path))
      async function validate(path: string) {
        const sha = entries[path]
        if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('Bad artifact digest')
        const previous = cache.get(path)
        if (previous?.sha === sha) return previous.text
        const data = await boundedRead(root, path, 96 * 1024)
        if (createHash('sha256').update(data).digest('hex') !== sha) throw new Error('Stale artifact')
        const text = data.toString('utf8')
        if (cache.size < 64 && observedVersion === version) cache.set(path, { sha, text })
        return text
      }
      const [prompt, ...skills] = await Promise.all([promptFile, ...skillPaths].map(validate))
      if (!began.equals(await snapshot())) return { ok: false, reason: 'invalid_reply' }
      return { ok: true, value: { version, prompt: prompt!, skills } }
    } catch {
      return { ok: false, reason: 'unavailable' }
    }
  }
}
