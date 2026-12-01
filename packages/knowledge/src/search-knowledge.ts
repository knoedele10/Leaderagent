import { parseArgs } from 'node:util'
import { documentCitation } from './citations.js'
import type { SearchConditions } from './contracts.js'
import { openDatabase } from './database.js'
import { KnowledgeStore } from './knowledge.js'
import { KnowledgeService } from './service.js'

function main(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      samples: { type: 'boolean' },
      campus: { type: 'string' },
      format: { type: 'string' },
    },
  })
  const query = positionals.join(' ').trim()
  const format = values.format
  if (!query || (format !== undefined && format !== 'online' && format !== 'offline')) {
    throw new Error('用法：npm run knowledge:search -- "问题" [--db 数据库路径] [--samples] [--campus 校区名称] [--format online|offline]')
  }
  const conditions: SearchConditions = { campus: values.campus?.trim() || undefined, format }
  const db = openDatabase(values.db)
  try {
    if (values.samples) {
      const matches = new KnowledgeStore(db).searchSamples(query, conditions).map(documentCitation)
      console.log(JSON.stringify({ query, dataset: 'sample', documents: matches }, null, 2))
      return
    }
    const service = new KnowledgeService(db)
    const viewer = { userId: 'local-preview', role: 'employee' } as const
    console.log(JSON.stringify({ query, dataset: 'reviewed', ...service.retrieve({ viewer, query, conditions }) }, null, 2))
  } finally {
    db.close()
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
