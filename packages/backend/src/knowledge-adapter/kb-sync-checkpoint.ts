import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function kbSyncCheckpoint(brainDir: string | undefined, dbPath: string) {
  const path = brainDir ? join(brainDir, 'state', 'kb-sync-fp.json') : undefined
  return {
    read(): string | undefined {
      if (!path) return undefined
      try {
        const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
        if (!data || typeof data !== 'object' || Reflect.get(data, 'dbPath') !== dbPath) return undefined
        const fingerprint: unknown = Reflect.get(data, 'fingerprint')
        return typeof fingerprint === 'string' && /^(?:[a-f0-9]{64})?$/u.test(fingerprint) ? fingerprint : undefined
      } catch { return undefined }
    },
    write(fingerprint: string) {
      if (!path) return
      const temp = `${path}.${randomUUID()}.tmp`
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(temp, JSON.stringify({ dbPath, fingerprint }), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        renameSync(temp, path)
      } catch {
        try { rmSync(temp, { force: true }) } catch { /* keep the committed projection */ }
        console.warn('无法保存 Brain 知识库同步指纹。')
      }
    },
  }
}
