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
    └── frontend/                     # @leader/frontend：👤 前端负责人独占（API 客户端与各页面模块骨架）
```

### 协作边界与防腐机制

| 角色 | 独占写入范围 | 关键协作约定 |
| --- | --- | --- |
| **知识库负责人** | `packages/knowledge/` | 独立维护 `.data/knowledge.sqlite`；对外仅通过 `src/index.ts` 导出；接口暂不定死，可随时从 FTS5 切片演进为卡片 + 标签 + 图谱 + 条件闸门 |
| **后端负责人** | `packages/backend/`、`packages/shared/` | 负责登录注册（`employee` / `leader` / `admin`）、对话与深聊 SSE 流、复盘持久化；通过 `knowledge-adapter/port.ts` 与 `mock.ts` 先行支撑前端联调，后期单文件接入真实知识库 |
| **前端负责人** | `packages/frontend/` | 仅消费 `@leader/shared` 契约与后端 `/api/*` 接口，严禁直接耦合知识库底层表结构 |

---

## 环境要求与快速开始

需要 **Node.js 24.x**（利用原生 `node:sqlite`、`Intl.Segmenter` 与 `node:test` 运行时，核心包零多余三方运行时依赖）。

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

# 向独立知识库 .data/knowledge.sqlite 导入 Markdown 资料
npm run knowledge:import -- ./path/to/doc.md

# 单独运行知识库单测（在内存库中执行，不污染 .data/）
npm test -w @leader/knowledge

# 查询本地样例资料和来源
npm run knowledge:search -- "预约试听前要核实哪些信息？" --samples
```

---

## 项目文档导航

| 文档 | 适用对象 | 说明 |
| --- | --- | --- |
| [知识库运行手册](docs/RUNBOOK.md) | 知识库 | 本地验证、入库和备份 |
| [实施进度](docs/PROGRESS.md) | 项目成员 | 知识库交付与联调事项 |
| [API_CONTRACT.md](docs/API_CONTRACT.md) | 前端、后端 | 登录鉴权、三角色权限、SSE 事件流、深聊与复盘后台完整接口契约 |
| [前端页面与功能实现清单.md](docs/前端页面与功能实现清单.md) | 前端、产品 | 三角色菜单权限矩阵、对话主工作台、领导深聊确认单、复盘中心与四态规范 |
| [知识库架构设计参考.md](docs/知识库架构设计参考.md) | 知识库、后端 | 三层写入、候选晋升、14 类卡片、7 维标签、图谱扩展与 9 步条件闸门参考 |
