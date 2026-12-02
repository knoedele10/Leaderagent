import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthUser } from '@leader/shared'
import type { AuthService } from '../auth/index.js'
import type { KnowledgePort } from '../knowledge-adapter/port.js'
import type { RunService } from '../run-service.js'
import type { WorkbenchStore } from '../store/index.js'

export interface RouteContext {
  method: string
  pathname: string
  req: IncomingMessage
  res: ServerResponse
  store: WorkbenchStore
  auth: AuthService
  runService: RunService
  knowledge: KnowledgePort
  requireAuthenticatedUser: (req: IncomingMessage, res: ServerResponse) => AuthUser | null
  openSseResponses: Set<{ close: () => void }>
}
