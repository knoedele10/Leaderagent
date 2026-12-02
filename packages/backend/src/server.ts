import { startWorkbenchServer } from './app.js'

const running = await startWorkbenchServer()
console.log(`@leader/backend listening at ${running.baseUrl} (db: ${running.app.store.db ? 'ready' : 'unknown'})`)

const handleSignal = () => {
  void running.close().finally(() => {
    process.exit(0)
  })
}

process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)
