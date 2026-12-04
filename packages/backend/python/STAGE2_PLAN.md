# Python 分析 Agent · 阶段二设计与实施规划（`STAGE2_PLAN.md`）

> **文档定位**：这是阶段二的原始设计稿。实际命令与数据边界以 [README.md](./README.md) 为准。实现使用独立卡片账本和显式 `source_id`；无冲突的公开待确认卡只进入低置信度参考区，不参与正式证据或提示词编译。TS 接线仍属于 Stage 3。
> **工程约束**：纯 Python 3.13 标准库实现（零第三方依赖），代码严格保留在 `packages/backend/python/` 下，**每个 `.py` 文件 `< 300` 行、单行 `<= 120` 字符**，避免任何跨包修改（不触碰队友的 `packages/knowledge/` 与 `packages/frontend/`）。

---

## 一、三阶段演进全貌对照

| 阶段 | 核心定位 | 关键产出与能力 | 当前状态 |
| --- | --- | --- | --- |
| **阶段一** | **底座建图 + 举一反三** | 7 大认知卡片、5 类通用问题原型（`SELF-ARCH-*` / `FW-ARCH-*`）、`bge-m3` 本地向量索引、`direct / analogical / none` 混合 1~2 跳检索、`CONFLICTS / EXCEPTION_OF` 护栏、三角色视野隔离 | ✅ 已完成并测试通过 |
| **阶段二** | **语料摄取 + 晋升门禁 + 编译器** | 多源语料脱敏与防内生污染、三层记忆漏斗、分层直通与 3 次候选池、`Whisper` 轻问闭环与 `SUPERSEDES` 替代、`skills/*.md` 三档 SOP 编译、`ChatAgent` 动态 `System Prompt` 编译 | 🎯 **本阶段实施** |
| **阶段三** | **TS 后端桥接 + 线上挂载** | TS ↔ Python `stdio` JSON 桥接、`workbench.sqlite` 同步、`ask-pipeline.ts` 动态加载 `Skill` + `leader_system_prompt.md` + 举一反三 `medium/low` 闸门（1~5 轮追问）、管理员语料投喂与轻问接口 | ⏳ 阶段二验收后启动 |

---

## 二、阶段二端到端认知摄取与编译流程

```mermaid
flowchart TD
    IN["多源输入语料<br/>（会议纪要 / 群聊片段 / 领导深聊 / 历史纠偏）"] --> M1["1. ingestor.py（清洗与三层漏斗）<br/>SHA-256 去重 · 手机号/姓名脱敏<br/>硬拦截 assistant 自产发言（防内生污染）"]
    M1 --> T{"三层记忆分流"}
    T -- "surface（早/收到/表情）" --> DROP["仅留原文归档 · 丢弃"]
    T -- "working（仅限本次排期事务）" --> WORK["保留当次摘要 · 不进长期库"]
    T -- "long_term（原则/制度/打法/理由决定/纠偏）" --> R["2. triage.py（分层直通路由）"]

    R -- "明确制度 / 领导纠偏 / 明确一般指令且无冲突 / 有理由案例" --> DIRECT["直通成卡<br/>（纠偏/制度 → confirmed · 指令 → unconfirmed）"]
    R -- "日常推断习惯 / 多案例归纳原则" --> CAND["入 staging/candidates.json 候选池<br/>按 (candidate_id, source_key) 去重累计"]
    CAND -- "跨 >= 3 个独立来源" --> PROMO["自动晋升成卡（unconfirmed）"]
    CAND -- "180 天未再现" --> EXPIRE["自动淘汰归档"]

    DIRECT & PROMO --> CONF{"3. whisper_engine.py（冲突与确认检查）<br/>是否矛盾旧长期卡 / 刚满 3 次晋升 / 高危待裁决？"}
    CONF -- "无冲突且已确认" --> PUB["写入外脑并重建图谱 + bge-m3 向量"]
    CONF -- "存在冲突 / 需领导一句话拍板" --> WHISP["挂起不覆盖旧卡 · 生成 Whisper 轻问卡<br/>（10秒可答：出处 + 冲突点 + A/B 选项）"]
    WHISP -. "领导拍板 resolve-whisper" .-> SUP["新卡升格 confirmed（>=0.85）<br/>旧卡标 superseded + 连 SUPERSEDES 边"]
    SUP --> PUB

    PUB --> SC["4. skill_compiler.py<br/>编译 .data/brain/skills/SKILL-*.md<br/>（含 direct / analogical / clarify 三档 SOP）"]
    PUB --> PC["5. prompt_compiler.py<br/>编译 .data/brain/prompts/leader_system_prompt.md<br/>（领导口吻 + 禁编条款 + 隐私隔离规则）"]
```

---

## 三、核心模块职责与详细规则（共 5 个新模块）

### 1. `ingestor.py` —— 原始语料脱敏与三层记忆漏斗
- **输入格式支持**：纯文本/Markdown（`document`）、群聊/纪要分条 JSON（`chat_log`）、领导深聊问答（`interview`）、领导纠正历史回复（`correction`）。
- **SHA-256 去重与来源键**：每份材料生成稳定 `source_key`（如 `sha256` 前缀），供候选池跨来源去重计数。
- **隐私脱敏规则**：正则表达式清洗中国大陆手机号、微信号/QQ 号、身份证号、银行卡号、具体学员与家长姓名（替换为 `[手机已脱敏]` / `[学员A]` / `[家长A]`）。
- **防内生污染硬门禁**：严格过滤 `speaker_role == "assistant"`（分身过往生成内容），除非该片段附带 `correction` 标记（领导明确点名“以后改成这样/这条对了”）。
- **三层分流判定**（规则 + 可选本地 `qwen2.5:7b` 辅助）：
  - `surface`：寒暄、纯情绪感叹、礼貌回执 → 不进入抽取与候选池；
  - `working`：仅含特定日期/临时改会/一次性杂务、无普遍判断结构 → 仅记当次摘要，不进外脑；
  - `long_term`：出现规范要求、因果理由、明确取舍偏好、流程门禁或领导纠偏 → 送入 `triage.py`。

### 2. `triage.py` —— 候选池累计与「分层直通」晋升路由
| 内容来源与信号 | 路由去向 | 初始状态与稳定性 |
| --- | --- | --- |
| 正式制度文本 / 同伴库 `reviewed` 段落 | **直通成卡**（`policy_rule`） | `confirmed` · `相对稳定` |
| 领导明确纠偏（`source_level = "correction"`） | **直通成卡**（`judgment`） | `confirmed` · `相对稳定`（`confidence >= 0.90`） |
| 领导明确指令（“以后都… / 原则上… / 记住…”） | 若无矛盾则**直通成卡** | `unconfirmed` · `相对稳定` + 发确认 `Whisper` |
| 有明确决策理由的具体事件 | **直通成卡**（`case_summary`） | 按来源 `confirmed/unconfirmed` · 自动打 `archetypes` |
| 日常聊天推断习惯、多事件归纳原则 | **进候选池**（`candidates.json`） | `counting`，**跨 `>= 3` 个独立 `source_key` 方可晋升**；同一材料多次提及只计 `1` 次；超 `180` 天未再现置为 `discarded` |

- **安全降级红线**：继承阶段一 `models.py` 校验逻辑——任何未获领导确认（`status != "confirmed"`）的分析推断，禁止直接标为 `长期不变`，一律降至 `相对稳定`。

### 3. `whisper_engine.py` —— 冲突挂起与轻问核实闭环
- **轻问触发三场景**：
  1. **长期规则冲突（`conflict`）**：新内容与已有 `confirmed` 或 `长期不变` 卡片同一主题/原型下结论相反——**禁止静默覆盖旧卡**，保留原卡并挂起冲突。
  2. **推断满 3 次晋升确认（`promotion_confirm`）**：候选池满 3 个来源晋升出的卡片，向领导发一条轻问确认“是否长期按此执行”。
  3. **高危盲区与歧义边界（`gap_clarify`）**：高频触发 `money` / `external_commitment` 但尚无书面制度定调（例如“非活动期赠品礼盒与工本费到底归谁批”）。
- **Whisper 卡片数据结构**：保存至 `.data/brain/whispers/whispers.json` 并生成可读总表 `WHISPERS.md`：
  - 字段：`whisper_id`、`kind`、`question`（≤ 60 字 10 秒可读）、`context_summary`、`target_card_id`、`candidate_card`、`options`（例如 `A: 按新口径替代旧卡` / `B: 保留旧卡，仅作例外` / `C: 补充说明`）、`status`（`pending` / `resolved` / `dismissed`）、`created_at`、`resolved_at`。
- **`resolve-whisper` 拍板闭环**：
  - 采纳新口径：`new_card.status = "confirmed"`、`confidence = max(score, 0.85)`，旧卡置为 `superseded`，自动在图中写入 `new_card --SUPERSEDES--> old_card` 护栏边；
  - 仅作例外：写入 `EXCEPTION_OF` 边并补充 `exclusions` / `conditions`；
  - 拍板完毕后自动触发重新建图、向量刷新与 `skills` / `prompts` 重编译。

### 4. `skill_compiler.py` —— 场景 `Skill` SOP 蒸馏器
为每张 `skill` 卡片独立生成 `.data/brain/skills/<SKILL-ID>.md` 与导航总表 `SKILLS_INDEX.md`，固定包含 5 节：
1. **触发条件与问题原型**：覆盖的 `scenes`、`topics`、`archetypes` 与高风险标记（`risks`）；
2. **关联母原则与通用框架**：1~2 跳关联到的 `judgment`（`SELF-*` / `SELF-ARCH-*`）与 `framework`（`FW-*` / `FW-ARCH-*`）；
3. **三档应答 SOP（直接对齐阶段三 `ChatAgent` 运行逻辑）**：
   - **`direct`（直中原案）**：检查 `decisive_conditions`（如校区、线上线下），条件齐全按实证条文分步回复并锁定公开 `kb_citation_ids`；
   - **`analogical`（举一反三）**：背景说清时直接迁移母原则步骤与缓和话术（普通问题 `medium`；涉及钱/人事/对外承诺标 `low` 并提示领导拍板），严禁编造数字金额、小时数或不存在的条文号；
   - **`clarify`（追问澄清）**：仅当缺少决定性条件或表达含糊时进入 **1～5 轮**自然追问，满 5 轮未明则停止追问转领导确认；
4. **冲突与例外硬护栏**：列出关联的 `CONFLICTS` / `EXCEPTION_OF` / `SUPERSEDES` 警告与禁承诺清单；
5. **允许引用白名单**：仅列出公开的 `kb_citation_ids` 及原文标题，严禁混入 `visibility = "private"` 条目。

### 5. `prompt_compiler.py` —— `ChatAgent` 动态提示词编译器
汇总 `STYLE-0001`、全部已确认公开/私有红线母原则与全局护栏，生成两份产物：
- `.data/brain/prompts/leader_system_prompt.md`：
  - **角色底色**：提炼自 `STYLE-0001`（先结论后动作、先共情时间成本再定边界、短句真人感、禁说系统术语）；
  - **Step 1（结构化规划器指令）**：规范 `direct / analogical / clarify` 三档决策、白名单 `selectedCitationIds` 核验、`medium` vs `low` 把握度边界及 5 轮追问规则；
  - **Step 2（流式润色指令）**：注入领导口吻、防编造约束（类比题严禁杜撰金额/条号）、以及 `leader_private` 内部底线“只准校准口径、绝不透露 ID 或原文”；
- `.data/brain/prompts/prompt_manifest.json`：记录提示词版本号、引用的母原则/风格卡 ID、哈希摘要与编译时间戳，供阶段三 TS 服务检测热更新。

---

## 四、与同伴 `@leader/knowledge` 及既有后端的对齐边界

1. **只读消费 & 权限不越权**：阶段二仍通过 [kb_reader.py](file:///e:/Leader/packages/backend/python/analysis_agent/kb_reader.py) 只读读取 `.data/knowledge.sqlite`；若未来需要向 `@leader/knowledge` 正式回写记忆，必须走阶段三 TS 胶水层校验 `actor.role === 'leader'` 与合法 `reviewed` 段落 `sourceCitationIds`。
2. **三角色可见性延续**：`private` 卡片、`leader_private` 锚点及仅含私有依据的冲突细节只参与 `leader` / `admin` 视角的推理校准与 `Whisper` 呈现，对外（`employee`）编译与查询结果一律物理剥离。
3. **追问上限统一**：所有编译产出的 `Skill` 与 `System Prompt` 中的澄清上限统一写为 **`5` 轮**，与 [ask-pipeline.ts](file:///e:/Leader/packages/backend/src/agent/ask-pipeline.ts#L59) 中的 `MAX_CLARIFY_ROUNDS = 5` 保持一致。

---

## 五、输出目录结构与 CLI / Stdio 新增命令

### 5.1 `.data/brain/` 阶段二完整目录

```text
.data/brain/
├── INDEX.md                      # 总览索引（新增候选池、轻问计数、Skill/Prompt 摘要）
├── cards/                        # 7 大认知卡片 Markdown（含 archetypes 与迁移边界）
├── graph/
│   ├── knowledge_graph.json      # 知识图谱（节点 + 关系边 + 原文锚点）
│   └── embeddings.json           # bge-m3 语义向量索引
├── staging/
│   └── candidates.json           # 候选池（未满 3 次的日常推断及 source_key 列表）
├── whispers/
│   ├── whispers.json             # 轻问队列（pending / resolved / dismissed）
│   └── WHISPERS.md               # 管理员/领导可读待确认汇总单
├── skills/
│   ├── SKILLS_INDEX.md           # 场景技能路由清单
│   └── SKILL-0001.md ...         # 各场景完整 SOP（含 direct/analogical/clarify）
└── prompts/
    ├── leader_system_prompt.md   # ChatAgent 动态双阶段系统提示词
    └── prompt_manifest.json      # 编译清单与哈希签名
```

### 5.2 `cli.py` 新增命令与 `stdio` 动作

- `python -m analysis_agent.cli ingest --input <file> --kind <chat_log|interview|correction|document> --out .data/brain`
  - 执行：脱敏 + 防污染 + 三层过滤 + 分层直通/候选池累计 + 生成轻问 + 重建图谱与向量 + 自动重新编译 `skills/` 与 `prompts/`。
- `python -m analysis_agent.cli resolve-whisper <whisper_id> --decision <adopt_new|keep_old_as_exception|dismiss> --note "..." --out .data/brain`
  - 执行：更新轻问与卡片状态（升格 `confirmed` / 置旧卡 `superseded` + 写 `SUPERSEDES` 边），并刷新图谱、`skills/`、`prompts/`。
- `python -m analysis_agent.cli compile --brain .data/brain`
  - 执行：仅基于现有图谱与卡片全量重编译 `skills/*.md` 与 `prompts/leader_system_prompt.md`。
- `stdio` JSON 协议同步新增 `"action": "ingest" | "resolve_whisper" | "compile"`，供阶段三 Node.js 后端直接调用。

---

## 六、阶段二验收 Checklist

- [ ] **代码规范门禁**：新增与修改的所有 `.py` 文件均为纯标准库、严格 `< 300` 行且单行 `<= 120` 字符。
- [ ] **清洗与防污染测试**：寒暄与短期排期细节不进外脑；`assistant` 历史回复无纠正标记时被硬拦截；手机号/姓名脱敏验证通过。
- [ ] **分层直通与 3 次晋升测试**：纠偏与“以后都这样”1 次成卡；同源材料重复提及 5 次仅算 1 次，跨 3 个不同 `source_key` 后方晋升成卡；超 180 天候选自动淘汰。
- [ ] **冲突与轻问闭环测试**：冲突输入不覆盖已有 `confirmed` 卡而是产生 `Whisper`；执行 `resolve-whisper` 后旧卡变为 `superseded` 且图谱出现 `SUPERSEDES` 边。
- [ ] **Skill 与 Prompt 编译测试**：验证 `.data/brain/skills/SKILL-*.md` 与 `prompts/leader_system_prompt.md` 成功生成，完整覆盖 `direct / analogical / clarify(5轮)` 与禁编条款。
- [ ] **全量回归通过**：阶段一 `test_stage1_brain.py` + 阶段二 `test_stage2_pipeline.py` 全部通过；可视化测试台 `http://127.0.0.1:3005/` 扩展可演示语料投喂、轻问审批与 Skill/Prompt 预览。
