import type { ConversationMode, InterviewDirection, KnowledgeDecisionTrace, RunAnswer, TracePhase, TurnRole } from '@leader/shared'
import type { BrainBridge } from '../brain-bridge/index.js'
import type { KnowledgeConditions, KnowledgePort, ViewerContext } from '../knowledge-adapter/port.js'
import { executeAskPipeline } from './ask-pipeline.js'
import { buildInterviewOpening, executeInterviewPipeline, interviewDirectionLabel } from './interview-pipeline.js'
import { confirmInterviewTakeaways, InterviewWorkflowError, summarizeInterviewConversation } from './interview-summarize.js'
import type { BusinessRecordPort } from './business-records.js'
import { createModelGateway, type ModelGateway } from './model-gateway.js'

export {
  buildInterviewOpening,
  confirmInterviewTakeaways,
  executeInterviewPipeline,
  interviewDirectionLabel,
  InterviewWorkflowError,
  summarizeInterviewConversation,
}

export {
  executeAskPipeline,
  type AskPipelineInput,
  type AskPipelineOutput,
} from './ask-pipeline.js'
export {
  LOCAL_FALLBACK_MODEL_ID,
  createModelGateway,
  loadModelGatewayConfig,
  type JsonCompletionParams,
  type ModelGateway,
  type ModelGatewayConfig,
  type TextStreamParams,
} from './model-gateway.js'
export {
  createModelSettingsStore,
  MODEL_PROVIDERS,
  ModelSettingsValidationError,
  type AdminModelSettingsView,
  type ModelProviderId,
  type ModelSettingsInput,
  type ModelSettingsStore,
} from './model-settings.js'
export type { BusinessRecord, BusinessRecordInquiry, BusinessRecordLookupResult, BusinessRecordPort } from './business-records.js'
export { analyzeTurn, type RealtimeQueryKind, type TurnIntent, type UnderstandResult } from './understand.js'

/** Agent 编排层运行时：支撑 ask（员工提问）与 interview（领导深聊）双模式。 */
export interface AgentRuntimeDeps {
  knowledge: KnowledgePort
  businessRecords?: BusinessRecordPort
  gateway?: ModelGateway
  brain?: BrainBridge
}

export interface AgentRunRequest {
  mode: ConversationMode
  viewer: ViewerContext
  prompt: string
  historyTurns?: Array<{ role: TurnRole; content: string }>
  previousConditions?: KnowledgeConditions
  previousClarifyRounds?: number
  interviewDirection?: InterviewDirection
  interviewTopic?: string
  modelId?: string
  answerStyle?: 'brief' | 'steps'
  signal?: AbortSignal
  onTrace: (phase: TracePhase, knowledge?: KnowledgeDecisionTrace) => void | Promise<void>
  onDelta: (chunk: string) => void | Promise<void>
}

export interface AgentRunResult {
  answer: RunAnswer
  finalText: string
  nextConditions: KnowledgeConditions
  nextClarifyRounds: number
}

export interface AgentRuntime {
  knowledge: KnowledgePort
  gateway: ModelGateway
  run(request: AgentRunRequest): Promise<AgentRunResult>
}

export function createAgentRuntime(deps: AgentRuntimeDeps): AgentRuntime {
  const gateway = deps.gateway ?? createModelGateway()

  return {
    knowledge: deps.knowledge,
    gateway,
    async run(request: AgentRunRequest): Promise<AgentRunResult> {
      if (request.mode === 'interview') {
        const res = await executeInterviewPipeline({
          prompt: request.prompt,
          ...(request.historyTurns ? { historyTurns: request.historyTurns } : {}),
          ...(request.interviewDirection ? { interviewDirection: request.interviewDirection } : {}),
          ...(request.interviewTopic ? { interviewTopic: request.interviewTopic } : {}),
          ...(request.modelId ? { modelId: request.modelId } : {}),
          gateway,
          ...(request.signal ? { signal: request.signal } : {}),
          onTrace: request.onTrace,
          onDelta: request.onDelta,
        })
        return { ...res, nextConditions: request.previousConditions ?? {}, nextClarifyRounds: request.previousClarifyRounds ?? 0 }
      }
      return executeAskPipeline({
        viewer: request.viewer,
        prompt: request.prompt,
        ...(request.historyTurns ? { historyTurns: request.historyTurns } : {}),
        ...(request.previousConditions ? { previousConditions: request.previousConditions } : {}),
        ...(request.previousClarifyRounds !== undefined
          ? { previousClarifyRounds: request.previousClarifyRounds }
          : {}),
        ...(request.modelId ? { modelId: request.modelId } : {}),
        ...(request.answerStyle ? { answerStyle: request.answerStyle } : {}),
        knowledge: deps.knowledge,
        ...(deps.businessRecords ? { businessRecords: deps.businessRecords } : {}),
        ...(deps.brain ? { brain: deps.brain } : {}),
        gateway,
        ...(request.signal ? { signal: request.signal } : {}),
        onTrace: request.onTrace,
        onDelta: request.onDelta,
      })
    },
  }
}
