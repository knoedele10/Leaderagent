import type { DatabaseSync } from 'node:sqlite'

/** The library's synchronous write methods own transactions; nest those with SQLite savepoints. */
export function createKnowledgeWriteTransaction(db: DatabaseSync) {
  let owned = false
  let depth = 0
  const adapter = new Proxy(db, {
    get(target, key) {
      if (key === 'exec') return (sql: string) => {
        if (!owned) return target.exec(sql)
        const control = sql.trim().toUpperCase()
        if (control === 'BEGIN IMMEDIATE') {
          target.exec(`SAVEPOINT workbench_kb_${depth}`)
          depth++
        } else if (control === 'COMMIT' || control === 'ROLLBACK') {
          if (!target.isTransaction && control === 'ROLLBACK') return // SQLite already aborted the parent.
          if (!depth) throw new Error('Unexpected nested knowledge transaction end')
          const name = `workbench_kb_${depth - 1}`
          if (control === 'ROLLBACK') target.exec(`ROLLBACK TO ${name}`)
          target.exec(`RELEASE ${name}`)
          depth--
        } else {
          // Never forward an unfamiliar control statement while an outer transaction is owned.
          throw new Error('Unexpected SQLite operation in knowledge transaction')
        }
      }
      // Native methods require their original SQLite receiver.
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  function write<T>(action: () => T): T {
    if (owned || db.isTransaction) throw new Error('Knowledge transaction is already active')
    db.exec('BEGIN IMMEDIATE')
    owned = true
    try {
      const result = action()
      if (depth || !db.isTransaction) throw new Error('Incomplete knowledge transaction')
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    } finally {
      owned = false
      depth = 0
    }
  }
  return { adapter, write }
}
