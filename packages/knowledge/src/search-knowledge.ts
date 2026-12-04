import { parseArgs } from 'node:util'
import { documentCitation } from './citations.js'
import type { KnowledgeSearchPurpose, SearchConditions } from './contracts.js'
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
      purpose: { type: 'string' },
      scenario: { type: 'string' },
      task: { type: 'string' },
      'course-type': { type: 'string' },
      'learner-group': { type: 'string' },
      'refund-stage': { type: 'string' },
    },
  })
  const query = positionals.join(' ').trim()
  const format = values.format
  const purpose = values.purpose as KnowledgeSearchPurpose | undefined
  const refundStage = values['refund-stage']
  if (refundStage !== undefined && refundStage !== 'before_start' && refundStage !== 'after_start') {
    throw new Error('--refund-stage 须为 before_start 或 after_start。')
  }
  if (!query || (format !== undefined && format !== 'online' && format !== 'offline')) {
    throw new Error('用法：npm run knowledge:search -- "问题" [--db 数据库路径] [--samples | --purpose policy|fact|case|mixed] [--scenario 场景 --task 事项] [--campus 校区名称] [--format online|offline]')
  }
  if (purpose !== undefined && purpose !== 'policy' && purpose !== 'fact' && purpose !== 'case' && purpose !== 'mixed') {
    throw new Error('--purpose 须为 policy、fact、case 或 mixed。')
  }
  if (values.samples && purpose !== undefined) throw new Error('--purpose 用于正式检索，请移除 --samples。')
  const conditions: SearchConditions = {
    campus: values.campus?.trim() || undefined,
    format,
    courseType: values['course-type']?.trim() || undefined,
    learnerGroup: values['learner-group']?.trim() || undefined,
    refundStage,
  }
  const db = openDatabase(values.db)
  try {
    if (values.samples) {
      const matches = new KnowledgeStore(db).searchSamples(query, conditions).map(passage => documentCitation(passage))
      console.log(JSON.stringify({ query, dataset: 'sample', documents: matches }, null, 2))
      return
    }
    const service = new KnowledgeService(db)
    const viewer = { userId: 'local-preview', role: 'employee' } as const
    console.log(JSON.stringify({ query, dataset: 'reviewed', ...service.retrieve({ viewer, query, conditions, purpose, scenario: values.scenario, task: values.task }) }, null, 2))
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
