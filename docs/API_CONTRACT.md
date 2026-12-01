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
