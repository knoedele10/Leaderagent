import { startWorkbenchServer, type RunningWorkbenchServer } from './app.js'
import { openConfiguredKnowledge } from './knowledge-adapter/configured-knowledge.js'

const configuredKnowledge = openConfiguredKnowledge()
let running: RunningWorkbenchServer
try {
  running = await startWorkbenchServer(configuredKnowledge ? {
    knowledge: configuredKnowledge.knowledge,
    seedDefaultUsers: false,
  } : {})
} catch (error) {
  configuredKnowledge?.close()
  throw error
}
console.log(`@leader/backend listening at ${running.baseUrl} (knowledge: ${configuredKnowledge ? 'service' : 'mock'})`)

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
    configuredKnowledge?.close()
  }
}

process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)
