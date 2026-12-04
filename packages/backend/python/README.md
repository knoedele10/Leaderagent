# Python 分析 Agent（Stage 1 检索 + Stage 2 本地蒸馏）

本模块纯使用 **Python 3.13 标准库**实现（零第三方依赖），作为与同伴 `@leader/knowledge`（真实案例与原文证据底座）配合的上层「认知编译大脑」，支持**精确直中**与**问题原型 + `bge-m3` 语义向量类比迁移（举一反三）**。

> Stage 2 设计背景见 [STAGE2_PLAN.md](./STAGE2_PLAN.md)；Stage 3（TypeScript `ChatAgent` 挂载与全闭环 API）规划见 [STAGE3_PLAN.md](../STAGE3_PLAN.md)。

## 目录结构（所有 `.py` 文件严格低于 300 行）

```text
packages/backend/python/
├── analysis_agent/
│   ├── models.py               # 7 大卡片、8 维标签（含 archetypes）、确定性可信度公式、图谱节点/边类型
│   ├── kb_reader.py            # 读取 .data/knowledge.sqlite（兼容新旧表结构）/ JSON / 内置试点样例
│   ├── llm_client.py           # 可选对接本地 Ollama chat JSON 接口 (自动剥离 <think>)
│   ├── semantic_index.py       # 本地 Ollama bge-m3:latest 向量索引、指纹缓存与余弦相似度计算
│   ├── archetypes.py           # 5 类问题原型抽象 + 去名目母原则与防幻觉边界蒸馏
│   ├── tag_rules.py            # 主题/场景/风险/条件/实体规则提取
│   ├── extractor.py            # 原子卡片抽取 + 动态 CONFLICTS / EXCEPTION_OF / EXEMPLIFIES 连边
│   ├── synthesizer.py          # 场景与关系动态聚合 framework / style / skill 卡片
│   ├── graph_builder.py        # 构建含 tag:archetype 桥接节点的多层知识图谱
│   ├── graph_query.py          # 字面 + 问题原型 + 语义向量混合 1~2 跳检索与 direct/analogical 判别
│   ├── brain_writer.py         # 输出可读 Markdown 卡片、INDEX.md 与 graph/knowledge_graph.json
│   ├── brain_store.py          # state/brain.json 事务账本、排他锁、不可变历史修订与决断日志
│   ├── brain_projection.py     # 基于账本原子重建卡片、图谱、向量与编译产物投影
│   ├── derived_projection.py   # 旧脑迁移重投影 + 已确认公开 LOCAL 卡自动挂接 Skill 边
│   ├── embedding_projection.py # 增量指纹对账刷新本机向量索引（离线保留未变更缓存）
│   ├── ingestor.py             # 多源语料脱敏清洗、防 assistant 内生污染、三层记忆分流
│   ├── triage.py               # 分层直通路由 + 3 个独立来源累计候选池与 180 天过期淘汰
│   ├── whisper_engine.py       # 冲突检测（含无 claim_key 纯文本归一化）、轻问生成与 SUPERSEDES 拍板
│   ├── runtime_view.py         # 打分前角色物理隔离视图 + 待确认公开低置信参考通道
│   ├── compilers.py            # 编译双角色系统提示词（employee / leader）与三档 SOP 场景 Skill
│   ├── stage2.py               # 阶段二投喂、裁决、编译与轻问查询编排入口
│   └── cli.py                  # CLI 与 stdio JSON 入口
└── tests/
    ├── test_stage1_brain.py    # 阶段一 7 卡/图谱/举一反三与 <300 行代码规范门禁测试
    ├── test_brain_store.py     # 账本锁定、迁移保留与重构恢复测试
    ├── test_ingestion.py       # 脱敏、防污染、三层过滤与 3 独立来源晋升测试
    ├── test_whisper.py         # 冲突挂起、例外作用域、纯文本冲突与高危隔离测试
    ├── test_compilers.py       # 角色分离提示词、Skill 三档 SOP 与向量防覆盖测试
    ├── test_embedding_projection.py # 向量指纹复用与同模型增量补算测试
    ├── test_legacy_projection.py    # 旧脑公开重投影与 LOCAL 卡挂接 Skill 测试
    └── test_stage2_interfaces.py    # CLI 与 stdio 接口一致性验证
```

## Stage 2：本地投喂、领导确认、编译

PowerShell（在仓库根目录执行）：

```powershell
$env:PYTHONUTF8 = '1'
$env:PYTHONPATH = 'packages/backend/python'
python -B -m analysis_agent.cli ingest --kind interview --input interview.json --source-id meeting-01 --leader-id leader-01
python -B -m analysis_agent.cli list-whispers
python -B -m analysis_agent.cli resolve-whisper W-xxx --decision adopt_new --leader-id leader-01 --note '已本人确认'
python -B -m analysis_agent.cli compile
```

- `document`：UTF-8 文本 / Markdown / JSON；只有引用已导入知识库的 `citation_id` 才能按已审核资料处理，自填文本不能成为制度。
- `interview`、`correction`：UTF-8 文本或 JSON；代录领导讲话/纠偏须有 `--leader-id`。
- `chat_log`：JSON 数组或 `{ "entries": [...] }`，每条需提供 `speaker_role`。分身回复一律不成卡，纠偏应填写领导本人的新说法。
- JSON 条目必有 `text`，可加 `title`、`source_id`、`visibility`、`claim_key`、`position`（`allow` / `deny`）、`conditions`、`decisive_conditions`。同一判断跨不同表达时建议填写相同 `claim_key`；一次上传只提交一个原始来源的材料。
- 投喂、裁决与编译默认离线，保留仍有效的向量。`--mode auto` 用本机模型补算；模型不可用时，已有有效向量照常保留，未索引卡走规则召回。脱敏基于规则，投喂前仍需人工检查。
- `stdio` 从标准输入读单个 JSON，支持 `ingest`、`list_whispers`、`resolve_whisper` 和 `compile`。路径字段使用 `brain_dir`，投喂为 `input`；失败返回 `{ "ok": false, "error": "..." }` 和退出码 1。查询还可传 `conditions`（CLI 用 `--condition key=value`）。

**保存与发布：** `state/brain.json` 是本地账本，含卡片、来源、历史和裁决；首次迁移在 `state/legacy_cards/` 留存原 Markdown。`cards/`、`graph/`、`skills/`、`prompts/` 都是投影，不应直接编辑为知识真源。只需复制账本即可重编译；备份或进 Git 时必须用私有仓库。默认 `.data/` 被 Git 忽略。`employee_system_prompt.md` 为员工输出，`leader_system_prompt.md` 和完整清单仅供内部。已发布图谱不包含待确认卡；普通提问可单独收到无冲突的公开低置信度参考。

临时演示不是后端功能，也不进 Git。若本机已有 `.data/stage2_ui.py` 和 `.data/stage2_ui.html`，可单独运行 `python -B .data/stage2_ui.py --port 3006`；默认使用 `.data/demo-brain`，领导标识仅供代录，不代表认证。

## Stage 1 快速命令（PowerShell，在仓库根目录 `e:\Leader` 执行）

### 1. 运行单元测试
```powershell
$env:PYTHONUTF8='1'
$env:PYTHONPATH='e:\Leader\packages\backend\python'
python -m unittest discover -s packages/backend/python/tests -p "test_*.py" -v
```

### 2. 扫描知识库并生成 `.data/brain/`（含 7 大卡片、图谱与 `bge-m3` 向量）
```powershell
$env:PYTHONUTF8='1'
$env:PYTHONPATH='e:\Leader\packages\backend\python'
python -m analysis_agent.cli build --out .data/brain --mode auto
```

### 3. 图谱 1~2 跳混合检索测试（支持直中与举一反三）
```powershell
python -m analysis_agent.cli query "老学员刚升班换了新班主任，家长抱怨两边问重了怎么办？" --role employee
python -m analysis_agent.cli query "家长问报暑期班能不能免费送一套教辅礼盒再免掉工本费？" --role employee
python -m analysis_agent.cli query "重点客户交付和内部探索冲突怎么排期？" --role admin
```
