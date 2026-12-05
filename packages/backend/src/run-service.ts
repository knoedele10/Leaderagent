import type { ApiError, RunSnapshot, RunSseEvent } from '@leader/shared'
import type { AgentRuntime } from './agent/index.js'
import type { ViewerContext } from './knowledge-adapter/port.js'
import type { WorkbenchStore } from './store/workbench-store.js'

export interface StartRunJobInput {
  runId: string
  conversationId: string
  viewer: ViewerContext
  prompt: string
  modelId?: string
}

export type RunSubscriber = (event: RunSseEvent) => void

interface ActiveRunEntry {
  abortController: AbortController
  timedOut: boolean
  shuttingDown: boolean
  subscribers: Set<RunSubscriber>
  promise: Promise<void>
}

export const DEFAULT_RUN_TIMEOUT_MS = Number(process.env.WORKBENCH_RUN_TIMEOUT_MS ?? 90_000)

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class RunService {
  private readonly active = new Map<string, ActiveRunEntry>()
  private readonly runTimeoutMs: number
  private readonly knowledgeMode: 'mock' | 'service'

  constructor(
    private readonly store: WorkbenchStore,
    private readonly agent: AgentRuntime,
    options?: { runTimeoutMs?: number; knowledgeMode?: 'mock' | 'service' },
  ) {
    this.runTimeoutMs = options?.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
    this.knowledgeMode = options?.knowledgeMode ?? 'mock'
  }

  startRun(input: StartRunJobInput): void {
    const abortController = new AbortController()
    const entry: ActiveRunEntry = {
      abortController,
      timedOut: false,
      shuttingDown: false,
      subscribers: new Set(),
      promise: Promise.resolve(),
    }
    this.active.set(input.runId, entry)

    const timer = setTimeout(() => {
      entry.timedOut = true
      abortController.abort(new DOMException('Run timeout', 'AbortError'))
    }, this.runTimeoutMs)
    timer.unref?.()

    entry.promise = (async () => {
      try {
        const convState = this.store.getConversationStateForUser(input.conversationId, input.viewer.userId)
        if (!convState) {
          throw new Error(`Conversation ${input.conversationId} not found for user ${input.viewer.userId}`)
        }

        const historyTurns = convState.turns
          .filter((turn) => turn.content.trim().length > 0)
          .slice(0, -1)
          .map((turn) => ({ role: turn.role, content: turn.content }))

        const result = await this.agent.run({
          mode: convState.mode,
          viewer: input.viewer,
          prompt: input.prompt,
          historyTurns,
          previousConditions: convState.knownConditions,
          previousClarifyRounds: convState.clarifyRounds,
          ...(convState.interviewDirection ? { interviewDirection: convState.interviewDirection } : {}),
          ...(convState.interviewTopic ? { interviewTopic: convState.interviewTopic } : {}),
          answerStyle: this.store.getAnswerStyle(input.viewer.userId),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          signal: abortController.signal,
          onTrace: (phase, knowledge) => {
            const step = this.store.appendRunTrace(
              input.runId,
              phase,
              undefined,
              knowledge ? { ...knowledge, mode: this.knowledgeMode } : undefined,
            )
            this.broadcast(entry, {
              type: 'trace',
              payload: {
                ...step,
                runId: input.runId,
              },
            })
          },
          onDelta: (chunk) => {
            if (!chunk) return
            const delta = this.store.appendRunDelta(input.runId, chunk)
            this.broadcast(entry, {
              type: 'delta',
              payload: {
                sequence: delta.sequence,
                text: chunk,
              },
            })
          },
        })

        this.store.updateConversationMemory(input.conversationId, {
          knownConditions: result.nextConditions,
          clarifyRounds: result.nextClarifyRounds,
        })

        const finalSnapshot = this.store.completeRun(input.runId, result.answer, result.finalText)
        this.broadcast(entry, {
          type: 'final',
          payload: finalSnapshot,
        })
      } catch (error) {
        const apiError: ApiError = entry.timedOut
          ? {
              code: 'AGENT_TIMEOUT',
              message: '分身推理超时，请点击重试。',
            }
          : entry.shuttingDown || isAbortError(error)
            ? {
                code: 'INTERNAL_ERROR',
                message: '推理任务被中断，请点击重试。',
              }
            : {
                code: 'INTERNAL_ERROR',
                message: '推理执行异常，请稍后重试。',
              }

        try {
          const failedSnapshot = this.store.failRun(input.runId, apiError)
          this.broadcast(entry, {
            type: 'failed',
            payload: failedSnapshot,
          })
        } catch {
          // store may already be closed during forced shutdown
        }
      } finally {
        clearTimeout(timer)
        entry.subscribers.clear()
        this.active.delete(input.runId)
      }
    })()
  }

  /**
   * 原子读取当前快照并（如仍在运行）订阅后续实时事件，避免 snapshot 与首个 trace/delta 之间的竞态漏包。
   */
  attachSseObserver(
    runId: string,
    userId: string,
    subscriber: RunSubscriber,
  ): { snapshot: RunSnapshot; unsubscribe: () => void } | null {
    const snapshot = this.store.getRunForUser(runId, userId)
    if (!snapshot) return null

    const entry = this.active.get(runId)
    if (!entry || snapshot.status !== 'running') {
      return {
        snapshot,
        unsubscribe: () => {},
      }
    }

    entry.subscribers.add(subscriber)
    return {
      snapshot,
      unsubscribe: () => {
        entry.subscribers.delete(subscriber)
      },
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()].map((item) => item.promise))
    }
  }

  async shutdown(): Promise<void> {
    for (const entry of this.active.values()) {
      entry.shuttingDown = true
      entry.abortController.abort(new DOMException('Server shutting down', 'AbortError'))
    }
    await this.waitForIdle()
  }

  private broadcast(entry: ActiveRunEntry, event: RunSseEvent): void {
    for (const subscriber of entry.subscribers) {
      try {
        subscriber(event)
      } catch {
        // ignore closed subscriber errors
      }
    }
  }
}
