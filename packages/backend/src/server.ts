import { startWorkbenchServer } from './app.js'

const host = process.env.HOST?.trim() || '127.0.0.1'
const configuredMode = process.env.KNOWLEDGE_MODE ?? process.env.WORKBENCH_KNOWLEDGE_MODE
const knowledgeMode = configuredMode === 'service' || configuredMode === 'mock' ? configuredMode : undefined
const localHost = host === '127.0.0.1' || host === 'localhost' || host === '::1'
const demoAccounts = process.env.WORKBENCH_SEED_DEFAULT_USERS === 'true'
  && process.env.NODE_ENV !== 'production' && localHost

// Use app-owned live KnowledgeService so readiness, formal imports and Python synchronization share one adapter.
const running = await startWorkbenchServer({
  host, ...(knowledgeMode ? { knowledgeMode } : {}), seedDefaultUsers: demoAccounts,
})
console.log(`@leader/backend listening at ${running.baseUrl} (demo accounts: ${demoAccounts ? 'enabled' : 'off'})`)

let closing = false
const handleSignal = async () => {
  if (closing) return
  closing = true
  try {
    await running.close()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}

process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)
