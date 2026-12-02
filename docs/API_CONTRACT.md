# 前后端 API 与 SSE 联调契约

> 本文档与 [packages/shared/src](../packages/shared/src) 中的 TypeScript 类型定义严格对齐，面向**前端负责人**与**后端负责人**联调使用。知识库底层接口暂不定死，由后端通过 `knowledge-adapter` 防腐层隔离并透传调用方 `ViewerContext`。

---

## 一、通用约定与错误处理

- **鉴权方式**：基于服务端 HttpOnly 会话 Cookie（浏览器端调用需开启 `credentials: 'include'`）。
- **错误响应格式**（`ApiErrorEnvelope`）：

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "当前账号无权执行该操作。"
  }
}
```

| HTTP 状态码 | `error.code` | 触发场景 |
| --- | --- | --- |
| `400` | `INVALID_INPUT` | 参数缺失、格式不合法或超出长度上限 |
| `401` | `UNAUTHORIZED` | 未登录或会话已过期（前端统一跳回 `/login`） |
| `403` | `FORBIDDEN` | 已登录但角色越权，或普通员工尝试查看 `private` 私密依据 |
| `404` | `NOT_FOUND` | 会话/运行/引用不存在、不属于本人，或资料已撤回 |
| `409` | `REQUEST_CONFLICT` / `RUN_ACTIVE` | `requestId` 重复提交但内容冲突，或同一会话仍有生成中的任务 |
| `504` | `AGENT_TIMEOUT` | 模型或推理执行超时 |
| `500` | `INTERNAL_ERROR` | 未预期的服务端异常 |

---

## 二、认证与账号体系（三角色 RBAC）

角色枚举 `UserRole`：`employee`（普通员工）、`leader`（领导本尊）、`admin`（管理员）。

| 方法与路径 | 权限 | 请求体 | 成功响应 | 说明 |
| --- | --- | --- | --- | --- |
| `GET /api/health` | 公开 | — | `{ ok, service, knowledgeMode, workbenchDb, agentReady }` | 服务存活与运行模式自检 |
| `GET /api/auth/me` | 已登录 | — | `{ user: AuthUser }` | 恢复登录态；未登录返回 `401` |
| `POST /api/auth/login` | 公开 | `LoginRequest` | `{ user: AuthUser }` | 校验账号密码并下发会话 Cookie |
| `POST /api/auth/register` | 公开 | `RegisterRequest` | `{ user: AuthUser }` | 自助注册固定为 `employee`，禁止自选高权限角色 |
| `POST /api/auth/logout` | 已登录 | — | `{ ok: true }` | 注销当前会话并清理 Cookie |

---

## 三、分身对话与 SSE 流式契约

| 方法与路径 | 权限 | 请求体 | 成功响应 | 说明 |
| --- | --- | --- | --- | --- |
| `GET /api/workbench/models` | 已登录 | — | `ModelCatalogResponse` | 返回可用模型列表与默认模型（不含密钥与服务地址） |
| `GET /api/conversations` | 已登录 | — | `{ conversations: ConversationSummary[] }` | 仅返回当前登录用户自己的会话（含 `ask` 与 `interview`） |
| `POST /api/conversations` | 已登录（`interview` 仅限 `leader`） | `CreateConversationRequest` | `ConversationDetail` | `mode` 默认 `ask`；深聊传 `mode: 'interview'`、可选 `direction` 与 `topic` |
| `GET /api/conversations/:id` | 本人 | — | `ConversationDetail` | 返回会话详情与完整轮次记录 |
| `POST /api/conversations/:id/messages` | 本人 | `SendMessageRequest` | `202` `SendMessageResponse` | 以 `requestId`（UUID）做幂等去重；返回 `{ turnId, runId }` |
| `GET /api/runs/:id` | 本人 | — | `RunSnapshot` | 查询单次运行快照，用于断线兜底 |
| `GET /api/runs/:id/events` | 本人 | — | `text/event-stream` (`RunSseEvent`) | 订阅实时思考轨迹与逐字流 |
| `POST /api/runs/:id/retry` | 本人 | — | `202` `SendMessageResponse` | 重试失败或中断的运行 |
| `GET /api/citations/:citationId` | 本人 + 可见性校验 | — | `CitationDetail` | 预览引用正文与高亮；`private` 依据对非 `leader` 返回 `403`，撤回返回 `404` |
| `POST /api/answers/:answerId/feedback` | 本人 | `SubmitFeedbackRequest` | `SubmitFeedbackResponse` | 员工提交「反馈有误 / 请领导复核」 |

### SSE 事件序列（`RunSseEvent`）

1. **`snapshot`**：连接建立时立即发送一次完整 `RunSnapshot`（若运行已结束，客户端据此直接落态并关闭连接）。
2. **`trace`**：阶段变更事件，`phase` 取 `understanding` / `retrieving` / `gating` / `composing`。
3. **`delta`**：正文增量 `{ sequence, text }`。
4. **`final` / `failed`**：终态完整 `RunSnapshot`（含结构化 `answer` 或 `error`），发送后服务端关闭流。
   - 若当前调用方为 `leader`，`answer.leaderTrace` 额外携带本次推理参考的 `privateItems` 与被条件闸门拦截的 `blockedItems`。

---

## 四、领导深聊专属接口（仅 `leader`）

| 方法与路径 | 请求体 | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `POST /api/interviews/:id/summarize` | — | `SummarizeInterviewResponse` | 结束深聊对话，从对话提炼 `InterviewTakeawayItem[]`（原话摘录 + 信号/应对/条件） |
| `POST /api/interviews/:id/confirm` | `ConfirmInterviewSummaryRequest` | `ConfirmInterviewSummaryResponse` | 领导逐条选定 `principle` / `case_only` / `discard` 并修改后确认归档 |

---

## 五、领导复盘与轻问接口（仅 `leader`）

| 方法与路径 | 请求体 | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `GET /api/review/queue` | — | `{ items: ReviewQueueItem[] }` | 聚合高风险提问、低把握度回答与员工报错工单 |
| `POST /api/review/queue/:id` | `ResolveReviewRequest` | `ReviewQueueItem` | 执行 `confirm`（确认无误）或 `correct`（纠正写回结论与条件） |
| `GET /api/review/whispers` | — | `{ items: WhisperItem[] }` | 获取待处理轻问卡片 |
| `POST /api/review/whispers/:id` | `RespondWhisperRequest` | `WhisperItem` | 回应轻问：`confirm` / `amend` / `not_applicable` / `later` |

---

## 六、管理员运营接口（仅 `admin`）

| 方法与路径 | 请求体 | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `GET /api/admin/users` | — | `{ users: AuthUser[] }` | 获取账号列表（支持后续扩展搜索/角色筛选参数） |
| `PATCH /api/admin/users/:id` | `AdminUpdateUserRequest` | `{ user: AuthUser }` | 修改角色（含任命 `leader`）、启用/禁用账号 |
| `POST /api/admin/users/:id/reset-password` | `AdminResetPasswordRequest` | `{ ok: true }` | 重置指定用户密码 |
| `GET /api/admin/materials` | — | `{ materials: MaterialRecord[] }` | 查看投递的原始素材及处理状态 |
| `POST /api/admin/materials` | 文件上传 | `201` `MaterialRecord` | 上传制度、纪要或脱敏聊天记录 |
| `POST /api/admin/materials/:id/retry` | — | `MaterialRecord` | 重试解析失败的素材 |
| `DELETE /api/admin/materials/:id` | — | `{ ok: true }` | 删除素材记录 |

---

## 七、后端 ↔ 知识库内部适配边界

后端通过 [port.ts](../packages/backend/src/knowledge-adapter/port.ts) 中的 `KnowledgePort` 与知识库解耦，目前先由 [mock.ts](../packages/backend/src/knowledge-adapter/mock.ts) 支撑前后端联调：

- `retrieve({ viewer, query, conditions? })`：透传 `{ userId, role }`，返回前端可展示的 `citations`（以及仅向 `leader` 返回的 `leaderTrace`）。
- `preview(viewer, citationId)`：按角色校验 `private` 与撤回状态，分别返回 `ok` / `forbidden` / `not_found`。

## 八、知识库包接口

后端可在适配器内用 `new KnowledgeService(openDatabase())` 初始化知识库。服务调用是同步 TypeScript 接口，由适配器封装到现有异步 `KnowledgePort`。调用方从登录态派生操作者身份，引用 ID 作为不透明字符串透传。

| 方法 | 输入 | 返回 |
| --- | --- | --- |
| `retrieve` | `{ viewer, query, conditions?, purpose? }`，条件支持 `campus`、`format` | `{ documents, memories, matchStatus, missingConditions, evidence? }`。命中项带引用 ID、类别、可见性和文本，私密经验仅领导可见。 |
| `preview` | `(viewer, citationId)` | `ok` 与详情、`forbidden` 或 `not_found`。经验详情带适用条件、例外和出处。 |
| `saveMemoryDraft` | `{ actor, requestId, memoryId?, expectedRevision?, kind, title, conclusion, sourceCitationIds, applicability?, exceptions?, scope?, visibility }` | `{ memoryId, revision, status: 'draft' }` |
| `publishMemory` | `{ actor, requestId, memoryId, revision }` | `{ memoryId, revision, status: 'published', citationId }` |
| `withdrawMemory` | `{ actor, requestId, memoryId, expectedRevision, reason }` | `{ memoryId, revision, status: 'withdrawn' }` |

写操作只接受 `leader`。权限、版本冲突、来源不可用等通过 `KnowledgeWriteError.code` 区分。同一操作者针对同一操作重试相同请求 ID 和参数时，返回首次成功结果。换参复用请求 ID 会报冲突。发布需要已审核的资料引用。依赖已替换制度的经验退出新检索，仍可按权限回查。撤回关闭该经验的所有版本；换版后的旧引用受当前可见性及原出处约束。

适配器应分别处理制度、事实、案例和判断，限制私密经验流入面向员工的回答。候选命中不代表答案有依据，回答侧仍需核对原文是否支持结论。个体学员实时状态由业务系统提供。后端接入深聊确认或复盘纠错时，先准备经确认的脱敏出处，再用固定请求 ID 调用经验发布流程。

问题已指定校区或试听形式时，制度与原则的对应范围须明确覆盖该条件。范围为 `unknown` 或缺少字段的制度与原则无法支持这类指定范围的检索。已有历史引用是否可预览仍按权限、来源和撤回状态处理。

### 按用途检索

调用方根据问题传入 `purpose`。省略时沿用通用检索，返回格式也保持原样。

| 用途 | 返回的依据 |
| --- | --- |
| `policy` | 当前有效且已审核的制度资料。 |
| `case` | 已审核的案例资料，以及有权查看的已发布共享案例。优先返回资料库案例，剩余名额补共享案例。两种来源合计最多 6 条。 |
| `mixed` | 制度和案例独立检索，各最多 6 条。制度排在案例资料前，共享案例仍在 `memories` 中。 |

仅显式指定用途时返回 `evidence`，按请求的类别包含 `policy`、`case` 或两者。每类的 `status` 为 `candidates`、`missing_conditions` 或 `no_match`。缺少适用条件且没有可用候选时，该类状态带上 `missingConditions`。顶层 `missingConditions` 汇总尚缺条件的类别，`matchStatus` 表示本轮是否找到任一类候选。

例如混合查找可以同时返回 `policy: { status: 'no_match' }` 和 `case: { status: 'candidates' }`。这表示可以提供案例参考，办理结论仍缺制度依据。后端接入时保留各类状态。
