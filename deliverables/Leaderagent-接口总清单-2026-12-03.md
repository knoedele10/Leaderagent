# Leaderagent 按钮与接口总清单

2026 年 12 月 3 日 · 依据本地 Codex 分支 `collab/20261202-codex`。新增接口采用现有登录 Cookie 与工作台数据库。同一个编号不同的 HTTP 方法分别计算。

## 1. 员工工作台现有接口（15 个）

1. `GET /api/health` · 服务自检，公开。返回 `ok, service, knowledgeMode, workbenchDb, agentReady, modelMode`。供联调查看知识和模型运行模式。
2. `GET /api/auth/me` · 恢复登录，已登录。返回 `{ user }`，会话过期返回 401。
3. `POST /api/auth/login` · 登录，公开。传 `username, password`，返回 `{ user }` 并设置登录 Cookie。
4. `POST /api/auth/register` · 注册，公开。传 `username, password, displayName`，创建员工账号并返回 `{ user }`。
5. `POST /api/auth/logout` · 退出，已登录。返回 `{ ok: true }` 并清除登录 Cookie。
6. `GET /api/workbench/models` · 模型目录，已登录。返回 `{ models, defaultModelId }`。工作台可以继续使用默认模型。
7. `GET /api/conversations` · 历史，已登录。返回本人的 `{ conversations }`。
8. `POST /api/conversations` · 新建对话，已登录。传 `id, mode: 'ask', topic?`，返回会话详情。当前只开放普通问答。
9. `GET /api/conversations/:id` · 打开历史，限会话本人。返回 `ConversationDetail`，包含轮次、回答，以及原答复上的反馈和生成过的回复草稿。
10. `POST /api/conversations/:id/messages` · 发送与追问，限会话本人。传 `requestId, content, modelId?`，返回 202 和 `{ turnId, runId }`。补条件沿用此接口。
11. `GET /api/runs/:id` · 读取运行结果，限本人。返回 `RunSnapshot`，供断线后恢复。
12. `GET /api/runs/:id/events` · 接收流式回答，限本人。事件为 `snapshot, delta, final, failed`，当前实现只给管理员发送 `trace`。新答复的可选 `answer.replyDraft` 随快照和完成事件返回；历史旧答复在无此字段时仍可打开。
13. `POST /api/runs/:id/retry` · 重试失败或中断的回答，限本人。返回 202 和 `{ turnId, runId }`。
14. `GET /api/citations/:citationId` · 查看原文，已登录并校验资料可见性。返回标题、定位、正文和高亮等字段；无权限为 403，撤回或找不到为 404。知识库搜索结果也用此接口打开原文。
15. `POST /api/answers/:answerId/feedback` · 提交或修改反馈，限答复本人。传 `{ reason }`，返回 `{ feedbackId }`；同一答复改原因沿用编号。从历史和运行接口读回最新反馈。

「复制回复草稿」「复制结论」「复制行动草稿」使用浏览器剪贴板。回复草稿跟随原答复保存，行动草稿通过下面的读取接口生成。

## 2. 本次已实现的新增后端接口（7 个）

1. `GET /api/memory/items` · 「我的记忆」。返回本人 `{ items: PersonalMemoryItem[] }`，每项有 `id, content, createdAt, source?`。来源为 `{ answerId, conversationId }`，跳回原会话复用会话详情。
2. `POST /api/memory/items` · 「记住这点」。传 `{ requestId, content, answerId? }`，正文 1–1000 字；带回答编号时须属于本人。首次返回 201 和保存记录，同编号同内容重试返回原记录和 200，同编号换内容返回 409。个人记忆限本人读取，当前作为可回查笔记保存，问答目前只使用既有会话上下文和知识来源。
3. `DELETE /api/memory/items/:id` · 删除自己的记忆。成功返回 `{ ok: true }`；不存在或属于别的账号返回 404。删除按钮的布局和确认方式待定。
4. `GET /api/knowledge/search?q=试听&campus=徐汇校区&format=offline` · 「知识库」搜索。必填 `q`，最多 200 字；`campus` 可省略，`format` 可省略或取 `online/offline`。返回 `{ items, missingConditions, mode }`。仅返回公开资料摘要；原文走引用接口。当前网站使用 `mock` 演示资料，正式环境需要注入已审核的知识服务。
5. `GET /api/answers/:answerId/action-draft` · 「生成行动草稿」。限本人已完成答复。按原答复结论和步骤返回 `{ source, draft }`。已核对、待确认、跟进人、计划完成时间由同事核对填写。请求可重复读取。
6. `POST /api/answers/:answerId/experience-candidate` · 「沉淀为候选经验」。限本人有公开依据的已完成答复。传 `{ summary }`，脱敏摘要 2–1000 字。服务端从原答复取得公开引用编号。首次返回 201，原样重试返回 200，已提交后换摘要返回 409。结果为 `{ id, source, summary, citationIds, status: 'pending_review', createdAt }`。
7. `GET /api/experience-candidates` · 读取本人已提交候选，用于从同一答复回查「待审核」。返回 `{ items: ExperienceCandidate[] }`。当前待审核记录已经落库，领导审核和发布仍待接入。

## 3. 后续页面涉及的接口

1. **领导深聊，仅领导。** 复用 `POST /api/conversations`（`mode: 'interview', direction?, topic?`）、会话历史、消息发送和流式回答。新增契约为 `POST /api/interviews/:id/summarize`（返回 `{ items }`）和 `POST /api/interviews/:id/confirm`（传确认后的 `{ items }`，返回归档时间和原则、案例、丢弃条数）。现行后端对员工拒绝创建深聊，对领导提示暂未开放，另两个深聊路由尚未实现。
2. **领导复盘与轻问，仅领导。** `GET /api/review/queue` 返回复盘条目，`POST /api/review/queue/:id` 提交 `confirm/correct` 与纠正后的结论、理由和条件。 `GET /api/review/whispers` 返回待处理轻问，`POST /api/review/whispers/:id` 提交 `confirm/amend/not_applicable/later` 和可选回答。四个接口已有契约，现行后端尚未开放。
3. **候选经验审核，仅领导。** 拟由 `GET /api/review/experience-candidates` 提供审核列表，`POST /api/review/experience-candidates/:id` 提交审核决定、适用条件和出处核对结果。路径和审核字段待定。知识库内部已有 `saveMemoryDraft / publishMemory / withdrawMemory`，通过经审核的来源和版本控制发布；员工的候选暂只落在待审核记录里。
4. **账号管理，仅管理员。** `GET /api/admin/users` 查询账号，`PATCH /api/admin/users/:id` 更新 `role/status/displayName`，`POST /api/admin/users/:id/reset-password` 传 `newPassword` 重置。三条已有契约，现行后端尚未开放。
5. **资料管理，仅管理员。** `GET /api/admin/materials` 返回资料和解析状态，`POST /api/admin/materials` 上传并返回资料记录，`POST /api/admin/materials/:id/retry` 重试解析，`DELETE /api/admin/materials/:id` 删除资料。四条已有契约，现行后端尚未开放。入库和问答使用前须接正式来源及现行版本的审核流程。
6. **模型状态，仅管理员。** 管理页面规划已列出，拟用 `GET /api/admin/models` 返回模型和可用状态。详细契约、实现和部署配置待定。
7. **对话附件，限会话本人。** 旧版有 `POST /api/conversations/:id/attachments` 上传和 `GET /api/conversations/:id/attachments/:attachmentId` 预览，现行账号版尚未迁移。发送时如何关联附件、移除、限额与模型支持需和上传/预览一起确认。管理员资料上传与员工对话附件走各自入口。

## 4. 联调约定

- 未登录通常返回 401。字段格式问题返回 400。角色无权为 403。本人资源不存在或属于其他账号为 404。重复编号与内容冲突为 409。错误体为 `{ error: { code, message } }`。
- 员工工作台已接入「知识库」「我的记忆」「记住这点」「生成行动草稿」「沉淀为候选经验」和「复制回复草稿」。最新项目空壳使用浏览器内的合成数据。删除记忆已有接口，当前确认稿与员工页面未提供删除按钮。
- 本地原文、试听案例和回复模板用于技术测试。正式试用应接入教务确认的资料，再用同一题核对试听形式、校区、线上条件和引用。
