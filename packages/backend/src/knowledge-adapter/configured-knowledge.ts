import { KnowledgeService, openDatabase } from '@leader/knowledge'
import { loadPilotManifest } from './pilot-readiness.js'
import { createKnowledgeServicePort } from './service-bridge.js'

export function openConfiguredKnowledge() {
  if (process.env.KNOWLEDGE_MODE !== 'service') return undefined

  const database = openDatabase()
  try {
    const knowledge = createKnowledgeServicePort(
      new KnowledgeService(database),
      loadPilotManifest(process.env.KNOWLEDGE_PILOT_MANIFEST),
    )
    return { knowledge, close: () => database.close() }
  } catch (error) {
    database.close()
    throw error
  }
}
