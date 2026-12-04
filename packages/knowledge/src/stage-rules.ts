import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase } from './database.js'
import { KnowledgeService } from './service.js'

try {
  const paths = process.argv.slice(2)
  if (paths.length !== 1) throw new Error('用法：npm run knowledge:rules -- <规则 JSON>')
  const path = resolve(process.env.INIT_CWD || process.cwd(), paths[0]!)
  const rules: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  const db = openDatabase()
  try {
    console.log(JSON.stringify(new KnowledgeService(db).stageRules(rules)))
  } finally {
    db.close()
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
