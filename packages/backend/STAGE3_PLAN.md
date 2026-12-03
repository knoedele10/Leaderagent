# TypeScript 后端 · 阶段三设计与实施规划（`STAGE3_PLAN.md`）

> **文档定位**：承接阶段一（7 大卡片 + 举一反三图谱 + `bge-m3` 语义检索）与阶段二（`state/brain.json` 账本 + 三层脱敏过滤 + 分层直通 + `Whisper` 轻问 + 动态编译 `skills/` 与 `prompts/`），定义如何将 Python 分析大脑无缝桥接挂载进 `@leader/backend`（[packages/backend/src/](file:///e:/Leader/packages/backend/src/app.ts)），并打通与 `@leader/shared`、`docs/API_CONTRACT.md` 对齐的线上问答、领导轻问复盘与管理员运营闭环。

---

### 向量类比与后台索引

- 已确认的公开卡发布后自动后台补算向量；发布不等待本机模型。设置 `WORKBENCH_EMBED_URL` 可指定独立的本机嵌入端点，`WORKBENCH_BRAIN_EMBED_REFRESH=disabled` 可停用后台补算。也可在隔离目录手动执行 `compile --mode auto`。
- 余弦 `>= 0.54` 可触发类比；直中另需字面证据。相似的案例只迁移方法，不复制原案具体承诺；引用必须来自实际使用且仍可用于新答复的出处。分数只在脑库内部及本机调试视图展示，不改共享接口。

### 实际启用边界

- 文件型 SQLite 默认启用脑库，可用 `WORKBENCH_BRAIN_MODE=disabled` 关闭；`:memory:` 默认关闭，除非显式注入开启的桥接。隔离环境需指定 `WORKBENCH_BRAIN_DIR` 和 `WORKBENCH_DB_PATH`；`WORKBENCH_PYTHON_BIN` 可指定 Python 3.13。不要把测试路径指向真实脑库。
- 未合并 `KnowledgeService` 开发分支：`knowledgeMode: mock` 是演示数据。真实服务接入时注入 `createKnowledgeServicePort(service)`；制度与原文授权仍由该服务负责。
- 管理员只看本人问答诊断；私密证据只授权领导。增强问答只接本机模型：低风险可注入公开风格和命中 Skill 流式润色，校验后按句发 SSE；高风险、冲突、待确认和追问保持确定性输出。脑库关闭时保留原模型路径。
- HTTP 上传在内存通过 stdio 传给 Python，SQLite 只存处理结果和元数据。失败重试需要原文时重新上传；有账本回执时直接重编译。冲突纠偏待领导拍板且发布成功后才标记已纠正。
- 本阶段未上线、未迁移 `.data/brain` 或 `workbench.sqlite`，不含独立深聊，不进 Git 的临时页面未修改。

## 一、阶段定位与工程红线

| 维度 | 阶段三核心约束 |
| --- | --- |
| **核心目标** | 1. 让在线 `ChatAgent` 挂载 `.data/brain/` 的图谱 1~2 跳检索、场景 `Skill` SOP、领导双版本系统提示词，完整跑通 **`direct`（直中）/ `analogical`（举一反三）/ `clarify`（最多 5 轮追问）** 三档应答。<br>2. 打通 `@leader/shared` 已定义的 **领导轻问/复盘纠偏飞轮** 与 **管理员语料投喂/账号管理路由**（零 Mock 假闭环，纠偏与投喂真实刷新 `.data/brain/` 并即刻作用于下一问）。 |
| **零跨包冲突** | 100% 代码改动严格限定在 `packages/backend/` 内；**不修改** `packages/shared/`、`packages/knowledge/` 与 `packages/frontend/`；临时测试页仅放在 `.data/` 下，绝不入 Git。 |
| **单文件 `< 300` 行** | 所有新增 `.ts` 模块严格控制在 **`< 300` 行**；对本阶段重点改造的 [ask-pipeline.ts](file:///e:/Leader/packages/backend/src/agent/ask-pipeline.ts)（现 683 行）与 [app.ts](file:///e:/Leader/packages/backend/src/app.ts)（现 708 行）同步按职责拆分为 `< 300` 行的清晰子模块。 |
| **三角色隔离红线** | 1. **过程隔离**：对话流中的 4 步 `trace`、`modelId`、`leaderTrace` **仅 `admin` 可见**；`employee` 与 `leader` 对话视角均仅接收纯净自然回复。<br>2. **数据隔离**：`employee` 仅读取 `prompts/employee_system_prompt.md` 与 `visibility = public` 证据，严禁读取 `leader_system_prompt.md`、`private` 卡片或内部轻问详情。 |

---

## 二、端到端线上问答与纠偏进化双闭环

```mermaid
flowchart TB
    subgraph Online["一、在线实时问答流（ChatAgent · packages/backend/src/agent/）"]
        Q["员工/领导发送问题"] --> U["1. understand.ts<br/>5 轮澄清上下文拼装 + 实时排班/流水拦截"]
        U --> R["2. brain-context.ts（双路召回）<br/>① KnowledgePort 原文检索<br/>② stdio-client 调 Python query（图谱 1~2 跳 + bge-m3 + 原型）"]
        R --> D{"3. 三档决策闸门（ask-draft.ts）"}
        D -- "direct（直中原案）" --> G1["核齐 decisive_conditions → 精确步骤 + 公开 citations"]
        D -- "analogical（举一反三）" --> G2["背景说清直接迁移母原则，严禁编造金额/条号<br/>普通标 medium · 涉钱/人事/承诺/CONFLICTS 标 low<br/>provisional_references 仅低置信提示不进 citations"]
        D -- "clarify（缺条件 / 含糊 / none）" --> G3["自然口吻反问 + 快捷气泡（上限 MAX_CLARIFY_ROUNDS = 5）<br/>满 5 轮封顶停问转人工/领导确认"]
        G1 & G2 & G3 --> P["4. ask-prompts.ts + model-gateway.ts<br/>按角色注入 employee / leader_system_prompt.md + 命中 Skill<br/>Step 1 白名单校验 → Step 2 真流式吐字"]
    end

    subgraph Loop["二、领导复盘与管理员运营闭环（packages/backend/src/routes/）"]
        AD["管理员 POST /api/admin/materials<br/>（JSON / multipart 投喂制度/纪要/脱敏聊天）"] --> ING["stdio-client.ingest（脱敏 + 三层漏斗）"]
        FB["员工反馈 / 低把握度 / 高风险回答"] --> RQ["GET /api/review/queue<br/>POST /api/review/queue/:id（confirm / correct）"]
        RQ -- "correct 领导纠偏" --> CORR["stdio-client.ingest(kind=correction)"]
        ING & CORR --> WH["GET /api/review/whispers<br/>POST /api/review/whispers/:id（confirm / amend / dismiss / later）"]
        WH -- "adopt_new / keep_old_as_exception" --> COMP["刷新 state/brain.json + graph/ + skills/ + prompts/<br/>prompt_manifest.json 版本号自增"]
    end

    COMP -. "下一轮提问按 SHA-256 与 version 热加载生效" .-> P
    G2 & G3 -. "low / 风险 / 报错自动汇总进复盘队列" .-> RQ
```

---

## 三、五大实施模块拆分（全 `< 300` 行设计）

### 模块 1：TS ↔ Python 安全桥接与产物热加载器（新增 `src/brain-bridge/`）

| 文件 | 目标行数 | 核心职责 |
| --- | --- | --- |
| `src/brain-bridge/stdio-client.ts` | `< 220` 行 | 使用 `node:child_process` 的 `spawn(pythonBin, ['-B', '-m', 'analysis_agent.cli', 'stdio'], { shell: false, env: { PYTHONUTF8: '1' } })` 安全通信；封装 `query` / `ingest` / `listWhispers` / `resolveWhisper` / `compile` / `build`；支持超时熔断（默认 `query <= 10s`、`ingest/compile <= 45s`）、stdout 上限控制与环境变量配置（`WORKBENCH_PYTHON_BIN`、`WORKBENCH_BRAIN_DIR`）。若本机未构建 `.data/brain` 或超时，返回结构化降级信号而不阻塞在线 `ChatAgent` 主对话。 |
| `src/brain-bridge/artifact-loader.ts` | `< 160` 行 | 读取 `prompts/prompt_manifest.json`，校验 `version` 与 `artifacts` 中文件真实 `sha256`，仅在版本变化时热刷新缓存：<br>• `role === 'employee'` **只允许**读取 `prompts/employee_system_prompt.md` 与 `skills/SKILL-*.md`；<br>• `role === 'leader' \| 'admin'` 才可读取 `prompts/leader_system_prompt.md`。 |
| `src/brain-bridge/index.ts` | `< 40` 行 | 统一导出 `BrainBridge` 接口、默认 `createBrainBridge()` 实现及类型定义，方便单元测试注入内存替身。 |

### 模块 2：`ChatAgent` 大脑挂载与 `src/agent/` 模块化重构

将现行 683 行的 [ask-pipeline.ts](file:///e:/Leader/packages/backend/src/agent/ask-pipeline.ts) 拆分为 4 个职责单一且均 `< 300` 行的模块：

| 文件 | 目标行数 | 核心职责 |
| --- | --- | --- |
| `src/agent/brain-context.ts` | `< 180` 行 | 在 `retrieving` 阶段并行调用 `knowledge.retrieve()` 与 `brainBridge.query({ query, viewerRole, conditions })`：<br>1. 融合 `matched_skills`、母原则 `transfer_guidance`、`guardrail_alerts`（`CONFLICTS`/`EXCEPTION_OF`/`SUPERSEDES`）与 `provisional_references`；<br>2. 将 Python 返回的 `kb_citation_ids` 与 `knowledge.retrieve()` 候选对齐成合法 `publicCitations` 白名单；<br>3. 若启用服务模式桥接，确保非 `leader/admin` 物理看不到任何 `private_cards` 与私密 `leaderTrace`。 |
| `src/agent/ask-draft.ts` | `< 240` 行 | 承载三档确定性底座与护栏封装：<br>1. **`direct`**：存在 `CONFLICTS` 或缺制度高危承诺时硬拦截为 `low`；条件齐备则出精确步骤；<br>2. **`analogical`**：`matchMode === 'analogical'` 且问题边界明确（`!isUnderspecified && missingConditions.length === 0`）时，**不空转追问**，直接按 `transfer_guidance` 构造类比步骤与参考依据——无高危风险且无 `CONFLICTS` 时稳妥给出 **`medium`**（`pendingLeaderConfirm = false`），命中 `money / personnel / external_commitment / irreversible` 或 `CONFLICTS` 时标 **`low`**（`pendingLeaderConfirm = true`）并附缓冲核实话术；<br>3. **`clarify`**：缺决定性条件、语义含糊或 `matchMode === 'none'` 且 `activeClarifyRounds < 5` 时进入 1~5 轮自然追问（`clarifications` 气泡 + `pendingQuestion` 累积），满 5 轮封顶转人工/领导拍板。 |
| `src/agent/ask-prompts.ts` | `< 160` 行 | 通过 `artifact-loader.ts` 加载当前角色对应的动态 `System Prompt` 与命中的 `skills/SKILL-*.md`（仅摘要安全片段，隔离原卡文字防 prompt 注入），装配 Step 1（JSON 规划器）与 Step 2（流式表达器）提示词，明确要求：**举一反三题不得杜撰制度条号、具体金额或未审定天数；正文禁现系统阶段术语**。 |
| `src/agent/ask-pipeline.ts` | `< 240` 行 | 串联 `understanding → retrieving → gating → composing` 四阶段主流程，协调 `MAX_CLARIFY_ROUNDS = 5`、`selectedCitationIds` 白名单二次核验与真流式 SSE `onDelta` 吐字。 |

### 模块 3：SQLite 持久化扩展（`src/store/ops-store.ts` + `database.ts`）

在 [database.ts](file:///e:/Leader/packages/backend/src/store/database.ts) 保持既有 `users / sessions / conversations / turns / runs / feedback` 表结构完全兼容的前提下，增量追加 3 张运营与复盘表，并拆分业务 CRUD 到独立的文件 `src/store/ops-store.ts`（`< 220` 行）：

- **`materials`**：`id, name, kind ('policy'|'meeting'|'chat_log'|'other'), status ('queued'|'processing'|'ready'|'failed'), source_id, uploaded_by, ingest_payload_json, card_ids_json, whisper_ids_json, error, created_at, updated_at`（注：仅存脱敏/处理摘要元数据，原始临时上传文本在 Python `ingest` 结束后立即删除）。
- **`review_resolutions`**：`answer_id PRIMARY KEY, status ('confirmed'|'corrected'), action, corrected_conclusion, rationale, conditions_note, resolved_by, created_card_id, whisper_id, resolved_at`。
- **`whisper_states`**：`whisper_id PRIMARY KEY, state ('queued'|'answered'|'deferred'), deferred_by, deferred_at, updated_at`（用于支撑前端点击 `later` 暂缓处理，不污染 Python 账本的 `pending` 状态）。

### 模块 4：领导轻问与复盘闭环路由（新增 `src/routes/review-routes.ts`，`< 240` 行）

严格对齐 [API_CONTRACT.md](file:///e:/Leader/docs/API_CONTRACT.md#L81-L89) 与 [review.ts](file:///e:/Leader/packages/shared/src/review.ts) 契约（**仅允许 `leader` 角色调用**，`employee` / `admin` 越权访问返回 `403 FORBIDDEN`）：

1. **`GET /api/review/queue`**：
   - 从 `runs + turns + users + feedback + review_resolutions` 聚合所有包含高风险（`riskFlags.length > 0`）、低把握度（`confidence === 'low'` 且 `pendingLeaderConfirm === true`）或收到 `feedback` 报错工单的问答，计算 `triggers: ReviewTriggerKind[]` 并返回 `{ items: ReviewQueueItem[] }`。
2. **`POST /api/review/queue/:id`**（体：`ResolveReviewRequest`）：
   - `action === 'confirm'`：落库确认状态；
   - `action === 'correct'`：校验必填 `correctedConclusion` 后，自动组装纠偏语料调用 `brainBridge.ingest({ kind: 'correction', leaderId: user.id, ... })` 将领导纠正回流外脑（触发重建与热更新 `leader_system_prompt.md` / `skills/`），并记录结果至 `review_resolutions`。
3. **`GET /api/review/whispers`**：
   - 调用 `brainBridge.listWhispers()` 获取 Python 账本中的待确认轻问，结合 `whisper_states` 映射为 `WhisperItem[]`（`triggerLabel` 映射 `conflict / promotion_confirm / directive_confirm / gap_clarify`，选项映射为中文动作标签或可选策略）。
4. **`POST /api/review/whispers/:id`**（体：`RespondWhisperRequest`）：
   - `action === 'confirm'`：映射为 `adopt_new` 或 `keep_old_as_exception`（按轻问合法 `options` 自动匹配或校验 `selectedOption`）调用 `brainBridge.resolveWhisper(...)`；
   - `action === 'not_applicable'`：调用 `brainBridge.resolveWhisper(..., decision: 'dismiss')`；
   - `action === 'amend'`：先将领导填写的 `answerText` 作为 `correction` 语料通过 `brainBridge.ingest()` 写入新卡，并将原轻问 `dismiss`；
   - `action === 'later'`：仅在 `whisper_states` 中将状态置为 `'deferred'`。

### 模块 5：管理员运营与语料投喂路由（新增 `src/routes/admin-routes.ts`，`< 260` 行）

严格对齐 [API_CONTRACT.md](file:///e:/Leader/docs/API_CONTRACT.md#L92-L103)（**仅允许 `admin` 角色调用**，非 `admin` 返回 `403 FORBIDDEN`），同时将 [app.ts](file:///e:/Leader/packages/backend/src/app.ts) 拆出鉴权/会话基础路由，使 `app.ts` 保持 `< 280` 行：

1. **账号运维接口**：
   - `GET /api/admin/users`：返回 `{ users: AuthUser[] }`（支持可选 `?role=&status=&q=` 查询筛选）；
   - `PATCH /api/admin/users/:id`（`AdminUpdateUserRequest`）：支持变更 `role`（如任命 `leader`）、启禁用账号或改显示名；**安全护栏**：禁止管理员将当前登录账号自身降级或禁用，否则返回 `400 INVALID_INPUT`；
   - `POST /api/admin/users/:id/reset-password`（`AdminResetPasswordRequest`）：重置密码并清理目标用户旧会话。
2. **原始素材管理接口**：
   - `GET /api/admin/materials`：返回 `{ materials: MaterialRecord[] }`；
   - `POST /api/admin/materials`：同时支持 JSON（`{ name, kind, content | entries, sourceId?, leaderId? }`）与 `multipart/form-data` 文件上传（零新增 npm 依赖，纯 Node `Buffer` 边界解析，体积上限 `1 MiB`）；创建 `materials` 记录后写临时文件投喂给 `brainBridge.ingest()`，同步更新状态为 `'ready'` 或 `'failed'`（带可读 `error`），并在 `finally` 中删除临时文件；
   - `POST /api/admin/materials/:id/retry`：对失败或待重试记录重新触发 `brainBridge.ingest()`；
   - `DELETE /api/admin/materials/:id`：删除素材运营记录（不影响已归档并获领导确认的外脑卡片真源）。

---

## 四、跨层字段映射备忘（避免集成错位）

| `@leader/shared` 字段 | Python Stage 2 (`analysis_agent`) 来源 | 映射规则 |
| --- | --- | --- |
| `MaterialRecord.kind` (`policy\|meeting\|chat_log\|other`) | `ingestor.KINDS` (`document\|chat_log\|interview\|correction`) | `policy -> document`、`meeting -> interview`、`chat_log -> chat_log`、`other -> document` |
| `WhisperItem.triggerLabel` | `whisper["kind"]` (`conflict\|promotion_confirm\|directive_confirm\|gap_clarify`) | 转为清晰中文触发说明（如“规则冲突需裁决”“推断满 3 次待确认”“高风险口径缺书面依据”） |
| `WhisperItem.status` | `pending` + `whisper_states.state` | 若 `whisper_states` 记为 `deferred` 返回 `'deferred'`，其余返回 `'queued'` |
| `WhisperAction` (`confirm\|amend\|not_applicable\|later`) | `whisper_engine.DECISIONS` (`adopt_new\|keep_old_as_exception\|dismiss`) | `confirm` 按允许项选 `adopt_new` 或 `keep_old_as_exception`；`not_applicable -> dismiss`；`amend` 走纠偏重录入 |
| `RunAnswer.confidence` & `pendingLeaderConfirm` | `query_graph()["match_mode", "recommended_confidence", "detected_risks"]` | 命中 `analogical` 且无高风险/冲突 → `medium`（不打确认标）；命中高风险或 `CONFLICTS` → `low` + `pendingLeaderConfirm = true` |

---

## 五、阶段三验收标准（Checklist）

- [ ] **模块化与体积门禁**：`packages/backend/src/` 所有新建及拆改的 `.ts` 文件严格 **`< 300` 行**，无任何 `packages/shared/`、`packages/knowledge/`、`packages/frontend/` 改动，Git 工作区不混入 `.data/` 调试页面。
- [ ] **`BrainBridge` 与降级健壮性**：正常模式通过 `stdio` JSON 真实调用 Python 完成建图、1~2 跳混合检索、语料投喂、轻问裁决与重编译；当 `.data/brain` 缺失或 `WORKBENCH_BRAIN_MODE=disabled` 时，`ChatAgent` 平顺退回既有 `KnowledgePort` 链路不报错。
- [ ] **`ChatAgent` 举一反三 + 5 轮追问实测**：
  - 无原词普通新问题（如“升班换班主任家长抱怨重复问问题”）→ 直接举一反三作答，`confidence === 'medium'`，附参考依据，不进入无效追问；
  - 无原词涉钱/承诺变种（如“报暑期班送教辅礼盒免工本费”）→ 举一反三作答并标 `confidence === 'low'`、`pendingLeaderConfirm === true`，拽出冲突/禁止松口护栏；
  - 缺失校区/形式或模糊提问 → 继续支持最多 **5 轮**（`MAX_CLARIFY_ROUNDS = 5`）渐进追问，第 5 轮已满后封顶。
- [ ] **角色与隐私防线回归**：
  - `employee` 提问不触发 `leader_system_prompt.md` 加载，不暴露 `private` 卡片、`leaderTrace`、`trace`、`modelId`；
  - `leader` 提问仍只见纯净对话回复（无 `trace`/`modelId`），但可调用 `/api/review/queue` 与 `/api/review/whispers`；
  - `admin` 仅可调用 `/api/admin/*` 与查看 `trace`/`modelId`，`employee` 与 `leader` 调管理接口稳定返回 `403`。
- [ ] **闭环热生效端到端测试**：新增 `test/brain-bridge.test.ts` 与 `test/review-admin-api.test.ts`，验证“管理员投喂 / 员工反馈报错 → 领导在队列纠偏或轻问拍板 → 编译清单刷新 → 下一问 `ChatAgent` 立即按新口径回答”全链路自动化通过。
- [ ] **全仓构建与全套单测**：
  - 根目录运行 `npm.cmd run check && npm.cmd run build && npm.cmd test` 全绿；
  - 运行 Python `python -m unittest discover -s packages/backend/python/tests -p "test_*.py" -v` **28 / 28** 全部通过。
