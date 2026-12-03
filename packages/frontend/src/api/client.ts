import type {
  ActionDraftResponse,
  ApiErrorEnvelope,
  AuthSessionResponse,
  CitationDetail,
  ConfirmInterviewSummaryRequest,
  ConfirmInterviewSummaryResponse,
  ConversationDetail,
  ConversationSummary,
  CreateConversationRequest,
  CreateExperienceCandidateRequest,
  CreatePersonalMemoryRequest,
  ExperienceCandidate,
  KnowledgeSearchResponse,
  LoginRequest,
  ModelCatalogResponse,
  PersonalMemoryItem,
  RegisterRequest,
  ResolveReviewRequest,
  RespondWhisperRequest,
  ReviewQueueItem,
  RunSnapshot,
  RunSseEvent,
  SendMessageRequest,
  SendMessageResponse,
  SubmitFeedbackRequest,
  SubmitFeedbackResponse,
  SummarizeInterviewResponse,
  WhisperItem,
} from '@leader/shared'

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorEnvelope | null
    throw new ApiRequestError(
      response.status,
      body?.error?.code ?? 'INTERNAL_ERROR',
      body?.error?.message ?? '请求失败，请稍后重试。',
    )
  }
  return (await response.json()) as T
}

export const authApi = {
  me: () => requestJson<AuthSessionResponse>('/api/auth/me'),
  login: (payload: LoginRequest) =>
    requestJson<AuthSessionResponse>('/api/auth/login', { method: 'POST', body: JSON.stringify(payload) }),
  register: (payload: RegisterRequest) =>
    requestJson<AuthSessionResponse>('/api/auth/register', { method: 'POST', body: JSON.stringify(payload) }),
  logout: () => requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
}

export const workbenchApi = {
  health: () => requestJson<{ knowledgeMode: 'mock' | 'service' }>('/api/health'),
  models: () => requestJson<ModelCatalogResponse>('/api/workbench/models'),
  listConversations: () => requestJson<{ conversations: ConversationSummary[] }>('/api/conversations'),
  createConversation: (payload: CreateConversationRequest) =>
    requestJson<ConversationDetail>('/api/conversations', { method: 'POST', body: JSON.stringify(payload) }),
  getConversation: (id: string) =>
    requestJson<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  sendMessage: (conversationId: string, payload: SendMessageRequest) =>
    requestJson<SendMessageResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getRun: (runId: string) => requestJson<RunSnapshot>(`/api/runs/${encodeURIComponent(runId)}`),
  retryRun: (runId: string) => requestJson<SendMessageResponse>(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
  previewCitation: (citationId: string) =>
    requestJson<CitationDetail>(`/api/citations/${encodeURIComponent(citationId)}`),
  submitFeedback: (answerId: string, payload: SubmitFeedbackRequest) =>
    requestJson<SubmitFeedbackResponse>(`/api/answers/${encodeURIComponent(answerId)}/feedback`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export const workbenchToolsApi = {
  listMemories: () => requestJson<{ items: PersonalMemoryItem[] }>('/api/memory/items'),
  saveMemory: (payload: CreatePersonalMemoryRequest) =>
    requestJson<PersonalMemoryItem>('/api/memory/items', { method: 'POST', body: JSON.stringify(payload) }),
  deleteMemory: (id: string) =>
    requestJson<{ ok: true }>('/api/memory/items/' + encodeURIComponent(id), { method: 'DELETE' }),
  searchKnowledge: (query: string, filters?: { campus?: string; format?: 'online' | 'offline' }) => {
    const params = new URLSearchParams({ q: query })
    if (filters?.campus) params.set('campus', filters.campus)
    if (filters?.format) params.set('format', filters.format)
    return requestJson<KnowledgeSearchResponse>('/api/knowledge/search?' + params.toString())
  },
  getActionDraft: (answerId: string) =>
    requestJson<ActionDraftResponse>('/api/answers/' + encodeURIComponent(answerId) + '/action-draft'),
  listCandidates: () => requestJson<{ items: ExperienceCandidate[] }>('/api/experience-candidates'),
  submitCandidate: (answerId: string, payload: CreateExperienceCandidateRequest) =>
    requestJson<ExperienceCandidate>('/api/answers/' + encodeURIComponent(answerId) + '/experience-candidate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export const interviewApi = {
  summarize: (conversationId: string) =>
    requestJson<SummarizeInterviewResponse>(`/api/interviews/${encodeURIComponent(conversationId)}/summarize`, {
      method: 'POST',
    }),
  confirm: (conversationId: string, payload: ConfirmInterviewSummaryRequest) =>
    requestJson<ConfirmInterviewSummaryResponse>(`/api/interviews/${encodeURIComponent(conversationId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export const reviewApi = {
  listQueue: () => requestJson<{ items: ReviewQueueItem[] }>('/api/review/queue'),
  resolve: (id: string, payload: ResolveReviewRequest) =>
    requestJson<ReviewQueueItem>(`/api/review/queue/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listWhispers: () => requestJson<{ items: WhisperItem[] }>('/api/review/whispers'),
  respondWhisper: (id: string, payload: RespondWhisperRequest) =>
    requestJson<WhisperItem>(`/api/review/whispers/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export function subscribeRunEvents(
  runId: string,
  onEvent: (event: RunSseEvent) => void,
  onConnectionError?: () => void,
): () => void {
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`, { withCredentials: true })
  const handle = (type: RunSseEvent['type']) => (message: MessageEvent<string>) => {
    const payload = JSON.parse(message.data) as RunSseEvent['payload']
    onEvent({ type, payload } as RunSseEvent)
    if (type === 'final' || type === 'failed') source.close()
  }
  source.addEventListener('snapshot', handle('snapshot'))
  source.addEventListener('trace', handle('trace'))
  source.addEventListener('delta', handle('delta'))
  source.addEventListener('final', handle('final'))
  source.addEventListener('failed', handle('failed'))
  if (onConnectionError) source.addEventListener('error', onConnectionError)
  return () => source.close()
}
