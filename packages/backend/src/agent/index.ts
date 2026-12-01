import type { ConversationMode } from '@leader/shared'
import type { KnowledgePort, ViewerContext } from '../knowledge-adapter/port.js'

/** Agent 编排层占位：区分 ask（员工提问）与 interview（领导深聊）双模式。 */
export interface AgentRuntimeDeps {
  knowledge: KnowledgePort
}

export interface AgentRunRequest {
  mode: ConversationMode
  viewer: ViewerContext
  prompt: string
}

export function createAgentRuntime(deps: AgentRuntimeDeps) {
  return {
    knowledge: deps.knowledge,
  }
}
