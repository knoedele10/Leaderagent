import type {
  ActionDraftResponse,
  AdminUpdateUserRequest,
  ApiErrorEnvelope,
  AuthSessionResponse,
  AuthUser,
  CitationDetail,
  ConfirmInterviewSummaryRequest,
  ConfirmInterviewSummaryResponse,
  ConversationDetail,
  ConversationSummary,
  CreateExperienceCandidateRequest,
  CreatePersonalMemoryRequest,
  ExperienceCandidate,
  KnowledgeSearchResponse,
  LoginRequest,
  MaterialRecord,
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
    this.name = 'ApiRequestError'
  }
}

/** 把服务端错误统一转成 ApiRequestError，界面据此区分「未登录 / 无权 / 可重试」。 */
export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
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

export interface HealthResponse {
  ok: boolean
  knowledgeMode: 'mock' | 'service'
  knowledgeReady: boolean
  knowledgeReason?: string
  modelMode: string
}

export const workbenchApi = {
  health: () => requestJson<HealthResponse>('/api/health'),
  models: () => requestJson<ModelCatalogResponse>('/api/workbench/models'),
  listConversations: () => requestJson<{ conversations: ConversationSummary[] }>('/api/conversations'),
  createConversation: (payload: { id: string; mode?: 'ask' | 'interview'; direction?: string; topic?: string }) =>
    requestJson<ConversationDetail>('/api/conversations', { method: 'POST', body: JSON.stringify(payload) }),
  getConversation: (id: string) =>
    requestJson<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  deleteConversation: (id: string) =>
    requestJson<{ ok: true; id: string }>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sendMessage: (conversationId: string, payload: SendMessageRequest) =>
    requestJson<SendMessageResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getRun: (runId: string) => requestJson<RunSnapshot>(`/api/runs/${encodeURIComponent(runId)}`),
  retryRun: (runId: string) =>
    requestJson<SendMessageResponse>(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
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

export interface AdminUserQuery {
  q?: string
  role?: string
  status?: string
}

export interface MaterialUploadPayload {
  name: string
  kind: string
  content: string
  sourceId?: string
  deferSync?: boolean
}

export interface BrainCard {
  id: string
  card_type: string
  title: string
  statement: string
  cue?: string
  steps?: string[]
  exclusions?: string[]
  boundary_note?: string
  status?: string
  confidence?: number
  updated_at?: string
  kb_citation_ids?: string[]
  relations?: Array<{ relation_type: string; target_id: string; note?: string }>
  tags?: {
    category?: string
    stability?: string
    visibility?: string
    question_types?: string[]
    topics?: string[]
    scenes?: string[]
    risks?: string[]
  }
}

export interface BrainOverview {
  enabled: boolean
  generatedAt: string | null
  extractorMode: string
  summary: { cardCount: number; nodeCount: number; edgeCount: number; kbRecordCount: number }
  vectors: { modelId: string | null; embeddingMode: string; count: number }
  artifactsVersion: string | null
  cards: BrainCard[]
  anchors: Record<string, { title?: string; locator?: string; kind?: string; version?: string }>
}

export interface KnowledgeCatalog {
  documents: Array<{
    documentId: string
    version: string
    title: string
    category?: string
    kind?: string
    scope?: string
  }>
  scenarios: Array<{
    scenario: string
    task?: string
    category?: string
    citationId: string
    title: string
    locator: string
    requiredConditions: string[]
  }>
}

export interface ModelProvider {
  label: string
  url?: string
  modelId: string
}

export interface ModelSettingsView {
  source?: 'override' | 'env' | 'fallback'
  provider?: string
  baseUrl?: string
  modelId?: string
  modelLabel?: string
  modelLabelIsDefault?: boolean
  supportsImage?: boolean
  hasApiKey?: boolean
  apiKeyMask?: string
  remoteConfigured?: boolean
  cloudChatEnabled?: boolean
  storageScope?: 'file' | 'memory'
  updatedAt?: string
  providers?: Record<string, ModelProvider>
}

export const knowledgeApi = {
  catalog: () => requestJson<KnowledgeCatalog>('/api/knowledge/catalog'),
}

export const adminApi = {
  createUser: (payload: { username: string; password: string; displayName: string; role: string }) =>
    requestJson<{ user: AuthUser }>('/api/admin/users', { method: 'POST', body: JSON.stringify(payload) }),
  deleteUser: (id: string) =>
    requestJson<{ ok: true }>('/api/admin/users/' + encodeURIComponent(id), { method: 'DELETE' }),
  listUsers: (query: AdminUserQuery = {}) => {
    const params = new URLSearchParams()
    if (query.q) params.set('q', query.q)
    if (query.role) params.set('role', query.role)
    if (query.status) params.set('status', query.status)
    const suffix = params.toString() ? '?' + params.toString() : ''
    return requestJson<{ users: AuthUser[] }>('/api/admin/users' + suffix)
  },
  updateUser: (id: string, payload: AdminUpdateUserRequest) =>
    requestJson<{ user: AuthUser }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  resetPassword: (id: string, newPassword: string) =>
    requestJson<{ ok: true }>(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword }),
    }),
  listMaterials: () => requestJson<{ materials: MaterialRecord[] }>('/api/admin/materials'),
  uploadMaterial: (payload: MaterialUploadPayload) =>
    requestJson<MaterialRecord>('/api/admin/materials', { method: 'POST', body: JSON.stringify(payload) }),
  retryMaterial: (id: string) =>
    requestJson<MaterialRecord>(`/api/admin/materials/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  deleteMaterial: (id: string) =>
    requestJson<{ ok: true }>(`/api/admin/materials/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  brainOverview: () => requestJson<BrainOverview>('/api/admin/brain'),
  rebuildBrain: (mode: 'rule' | 'auto' = 'auto') =>
    requestJson<BrainOverview & { ok: boolean }>('/api/admin/brain/rebuild', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  modelSettings: () => requestJson<ModelSettingsView>('/api/admin/settings/model'),
  saveModelSettings: (payload: Record<string, unknown>) =>
    requestJson<ModelSettingsView>('/api/admin/settings/model', { method: 'PUT', body: JSON.stringify(payload) }),
  resetModelSettings: () => requestJson<ModelSettingsView>('/api/admin/settings/model', { method: 'DELETE' }),
  testModelSettings: (payload: Record<string, unknown>) =>
    requestJson<{ ok: boolean; message?: string; models?: string[]; detail?: string }>('/api/admin/settings/model/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export const preferenceApi = {
  get: () => requestJson<{ style: 'brief' | 'steps' }>('/api/me/answer-preference'),
  save: (style: 'brief' | 'steps') =>
    requestJson<{ style: 'brief' | 'steps' }>('/api/me/answer-preference', {
      method: 'PUT',
      body: JSON.stringify({ style }),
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
