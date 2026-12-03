import { KnowledgeService, openDatabase } from '@leader/knowledge'
import { startWorkbenchServer, type RunningWorkbenchServer } from './app.js'
import { loadPilotManifest } from './knowledge-adapter/pilot-readiness.js'
import { createKnowledgeServicePort } from './knowledge-adapter/service-bridge.js'

const serviceMode = process.env.KNOWLEDGE_MODE === 'service'
const knowledgeDb = serviceMode ? openDatabase() : undefined
let running: RunningWorkbenchServer
try {
  running = await startWorkbenchServer(knowledgeDb ? {
    knowledge: createKnowledgeServicePort(
      new KnowledgeService(knowledgeDb),
      loadPilotManifest(process.env.KNOWLEDGE_PILOT_MANIFEST),
    ),
    knowledgeMode: 'service',
    seedDefaultUsers: false,
  } : {})
} catch (error) {
  knowledgeDb?.close()
  throw error
}
console.log(`@leader/backend listening at ${running.baseUrl} (knowledge: ${serviceMode ? 'service' : 'mock'})`)

let closing = false
const handleSignal = async () => {
  if (closing) return
  closing = true
  try {
    await running.close()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    knowledgeDb?.close()
  }
}

process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)
