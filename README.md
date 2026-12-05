# Leaderagent（Leader 数字分身工作台）

面向企业团队的**「领导数字分身」工作台**：从领导的日常决策、制度规范与深度访谈中沉淀其判断原则、业务经验与表达习惯，为普通员工提供 7×24 答疑与可核验依据；领导本人可通过「深聊访谈」与「复盘轻问」持续校准分身，管理员负责三角色账号管理与原始素材投递。

---

## 仓库结构与三人分工

本项目采用 **npm Workspaces** 四包架构，实现**目录物理隔离、双 SQLite 拆库、知识库接口延迟绑定**：

```text
Leaderagent/
├── package.json                      # 根 workspace 配置与统一 check / build / test 脚本
├── tsconfig.base.json                # 全仓严格 TypeScript 编译基线
├── .data/                            # 本地运行数据目录（Git 忽略，按职责双库物理隔离）
│   ├── knowledge.sqlite              #   @leader/knowledge，存放资料、引用和共享经验
│   └── workbench.sqlite              #   @leader/backend 专用（账号、会话、SSE、复盘记录）
├── docs/
│   ├── API_CONTRACT.md               # 前后端 HTTP / SSE 接口与 RBAC 契约
│   ├── 前端页面与功能实现清单.md        # 前端页面、三角色视图、深聊交互与 UI 四态规范
│   └── 知识库架构设计参考.md            # 知识库分层、标签/图谱、9 步条件闸门演进参考
└── packages/
    ├── shared/                       # @leader/shared：前后端共享 TypeScript 契约（认证/对话/深聊/复盘）
    ├── knowledge/                    # @leader/knowledge：👤 知识库负责人独占（资料检索、引用和共享经验）
    ├── backend/                      # @leader/backend：👤 后端负责人独占（服务骨架 + knowledge-adapter 防腐层）
    └── frontend/                     # @leader/frontend：👤 前端负责人独占（React 19 + Vite 8：六大页面、三角色视图、SSE 流式渲染、深浅主题与 UI 四态）
```

### 协作边界与防腐机制

| 角色 | 独占写入范围 | 关键协作约定 |
| --- | --- | --- |
| **知识库负责人** | `packages/knowledge/` | 独立维护 `.data/knowledge.sqlite`；对外仅通过 `src/index.ts` 导出；接口暂不定死，可随时从 FTS5 切片演进为卡片 + 标签 + 图谱 + 条件闸门 |
| **后端负责人** | `packages/backend/`、`packages/shared/` | 负责登录注册（`employee` / `leader` / `admin`）、对话与深聊 SSE 流、复盘持久化；通过 `knowledge-adapter/port.ts` 接入演示适配器或真实知识库，正式试用用 `/api/ready` 核对固定引用 |
| **前端负责人** | `packages/frontend/` | 仅消费 `@leader/shared` 契约与后端 `/api/*` 接口，严禁直接耦合知识库底层表结构；技术栈为 React 19 + Vite 8 |

---

## 环境要求与快速开始

需要 **Node.js 24.x**（利用原生 `node:sqlite`、`Intl.Segmenter` 与 `node:test` 运行时，后端与知识库核心包零多余三方运行时依赖；前端为 React 19 + Vite 8）。

### 1. 安装依赖与初始化空知识库

```powershell
npm install
npm run knowledge:init
```

### 2. 全仓检查、编译与测试

```powershell
npm run check     # 按依赖顺序构建 shared/knowledge 并对全仓跑 tsc --noEmit
npm run build     # 编译全部 4 个 workspace 包到各自 dist/
npm test          # 运行 @leader/knowledge 与 @leader/backend 的自动化测试
```

### 3. 单独开发各模块

```powershell
# 启动后端引导服务（默认监听 http://127.0.0.1:3001，健康检查 GET /api/health）
npm run dev -w @leader/backend

# 构建前端（Vite → packages/frontend/dist）并与后端同源托管
npm run build -w @leader/frontend
npm run start -w @leader/frontend

# 前端热更新开发模式（3012 端口，/api 代理到 127.0.0.1:3001）
npm run dev -w @leader/frontend

# 暂存 Markdown 资料。正式发布与回滚命令见运行手册
npm run knowledge:import -- ./path/to/doc.md

# 单独运行知识库单测（在内存库中执行，不污染 .data/）
npm test -w @leader/knowledge

# 查询本地样例资料和来源
npm run knowledge:search -- "预约试听前要核实哪些信息？" --samples
```

### 4. 验证云端对话模型

管理员在「模型设置」保存带密钥的 HTTPS 接口后，Brain 可生成寒暄并改写低风险、已核验的公开答复。检索、选卡与风险核验仍在本地。云端改写先整段校验再展示，失败则回退本地稿。仅有环境变量配置不会启用此用法。

寒暄只发送意图类型，开放式追问只发送脱敏后的本轮问题。Brain 业务润色另附公开答复稿，引用原文用占位符代替并在本地还原，不向云端附带历史或 Brain Prompt / Skill。规则脱敏可能漏掉无法识别的敏感信息，请勿在问题中填写秘密或个人敏感信息。

「测试连接」分别探测模型列表和当前 Model ID 的实际对话。能列出模型，不代表当前 ID 能完成对话。DeepSeek 的 `deepseek-flash` 是[官方模型 ID](https://api-docs.deepseek.com/quick_start/pricing/)，已有设置不会被自动替换。

浏览器从独立前端域名访问时，在 `WORKBENCH_ALLOWED_ORIGINS` 中以逗号分隔列出允许的完整源（含协议与端口）。同源界面无需配置。

管理员上传 `kb_rules` 可修改当前有效的已发布规则，规则和全文检索索引会在同一个 SQLite 事务更新。历史版与已撤回版不能通过规则上传或重传文件重新激活；文档正文变更仍需新版本。

### 5. 一键安装本地检索模型（bge-m3）

Python 大脑语义检索默认通过本地 Ollama 的 `bge-m3:latest` 生成向量。Windows 环境可直接运行一键安装脚本：

```bat
scripts\install-bge-m3.bat
```

脚本执行逻辑：

1. 自动检测本地 Ollama；如未安装且系统存在 `winget`，尝试安装 `Ollama.Ollama`。
2. 若脚本同目录、当前工作目录或 `.data\` 下已放置离线包 `bge-m3-ollama.zip`，则直接离线解压；否则从 GitHub Release（tag `models-bge-m3`）自动下载并校验 SHA-256（可通过环境变量 `BGE_M3_URL` 覆盖下载地址）。
3. 解压 `manifests` 与 `blobs` 到 `%OLLAMA_MODELS%`（未设置时默认 `%USERPROFILE%\.ollama\models`），校对主权重 blob 校验和后验证 `http://127.0.0.1:11434/v1/embeddings` 可用性。
4. 自动化/非交互调用可传 `--no-pause` 或设置 `BGE_M3_NO_PAUSE=1`。

---

## 项目文档导航

| 文档 | 适用对象 | 说明 |
| --- | --- | --- |
| [知识库运行手册](docs/RUNBOOK.md) | 知识库 | 本地验证、入库和备份 |
| [实施进度](docs/PROGRESS.md) | 项目成员 | 知识库交付与联调事项 |
| [API_CONTRACT.md](docs/API_CONTRACT.md) | 前端、后端 | 登录鉴权、三角色权限、SSE 事件流、深聊与复盘后台完整接口契约 |
| [前端页面与功能实现清单.md](docs/前端页面与功能实现清单.md) | 前端、产品 | 三角色菜单权限矩阵、对话主工作台、领导深聊确认单、复盘中心与四态规范 |
| [前端实现说明-见微Trace.md](docs/前端实现说明-见微Trace.md) | 前端、联调 | 「见微 Trace」设计语言令牌、页面骨架、接口消费清单与深聊页的服务端边界 |
| [知识库架构设计参考.md](docs/知识库架构设计参考.md) | 知识库、后端 | 三层写入、候选晋升、14 类卡片、7 维标签、图谱扩展与 9 步条件闸门参考 |
