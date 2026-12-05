# 前端实现说明：见微 Trace 设计语言

> 面向前端负责人与联调同学。本文说明 `packages/frontend/` 重设计后的技术栈、页面结构、组件规范与当前接口依赖边界。
> 配套需求清单见 [前端页面与功能实现清单.md](./前端页面与功能实现清单.md)，视觉稿见 `deliverables/Leaderagent-见微Trace-视觉设计稿-2026-12-05.html`。

---

## 一、技术栈

| 项目 | 选型 | 说明 |
| --- | --- | --- |
| 框架 | React 19 + TypeScript | 组件化承载六个页面与三角色视图 |
| 构建 | Vite 8 | `npm run build -w @leader/frontend` 输出到 `dist/` |
| 路由 | 内置 hash 路由（`src/app/router.ts`） | 仅 6 条路由，不引入额外路由库 |
| 状态 | React Context | 会话、依据面板、工具弹窗三组 Provider |
| 样式 | 原生 CSS + 自定义属性 | 设计令牌集中在 `src/styles/workbench.css`，零 UI 框架依赖 |
| 字体 | 自托管 Inter | `src/assets/fonts/`，构建时由 Vite 指纹化产出 |

前端只消费 `@leader/shared` 契约与后端 `/api/*`，不直连知识库底层表结构。

### 目录

```text
packages/frontend/
├── index.html              # Vite 入口，只挂载 #root
├── vite.config.ts          # 构建配置，dev 模式把 /api 代理到 3001
├── serve.mjs               # 生产托管：同源提供 dist 静态资源 + /api 反向到后端 App
└── src/
    ├── main.tsx
    ├── api/client.ts       # 全部后端接口封装与 ApiRequestError
    ├── app/
    │   ├── App.tsx         # 应用外壳：顶栏、导航轨、角色守卫、主题切换
    │   ├── session.tsx     # 登录态 Provider（登录/注册/登出/过期）
    │   ├── inspector.tsx   # 依据抽屉 Provider（原文高亮 + 领导推理透视）
    │   ├── router.ts       # hash 路由
    │   ├── theme.ts        # 深浅色主题读写与持久化
    │   └── ui.tsx          # Toast / Modal / 四态面板
    ├── styles/
    │   ├── workbench.css   # 设计令牌与全部组件样式
    │   └── auth.css        # 登录与注册屏
    └── features/
        ├── auth/AuthScreen.tsx
        ├── chat/ChatWorkspace.tsx  # 问答工作台
        ├── chat/AnswerCard.tsx     # 答复卡片：把握度、风险条、依据徽章、轨迹阶梯
        ├── chat/ChatTools.tsx      # 知识库检索 / 我的记忆 / 行动草稿 / 候选经验
        ├── interview/InterviewWorkspace.tsx
        ├── review/ReviewWorkspace.tsx
        └── admin/AdminWorkspace.tsx
```

### 本地运行

```powershell
npm install
npm run build -w @leader/frontend   # vite build → packages/frontend/dist
npm run start -w @leader/frontend   # node serve.mjs，默认 127.0.0.1:3001
```

`npm run dev -w @leader/frontend` 启动 Vite 开发服务器（3012 端口），并把 `/api` 代理到 `127.0.0.1:3001` 的后端服务。

---

## 二、设计语言：见微 Trace

设计稿：`deliverables/Leaderagent-见微Trace-视觉设计稿-2026-12-05.html`（可直接用浏览器打开）。

核心主张是**把「依据」从附属说明升级为一等公民**：

- **依据优先**：制度 / 事实 / 案例 / 判断四类来源各用固定色相（`--ev-policy` / `--ev-fact` / `--ev-case` / `--ev-judgment`），全站一致。
- **过程可见**：`理解问题 → 检索外脑 → 条件核验 → 生成答复` 固化为轨迹阶梯组件，等待时也有反馈。
- **角色显性**：导航轨按角色实时裁剪，账号区常驻角色徽标。

### 令牌

全部走 CSS 自定义属性，亮暗两套只在 `[data-theme="dark"]` 下换值，组件本身零分支。

| 组 | 变量 | 亮色 | 暗色 |
| --- | --- | --- | --- |
| 品牌 | `--brand` | `#5B4BE8` | `#8E7FFF` |
| 画布 | `--canvas` | `#F5F4F1` | `#0E0F13` |
| 面板 | `--surface` / `--surface-2` | `#FFFFFF` / `#FAF9F6` | `#16181D` / `#1C1F26` |
| 正文 | `--ink` / `--ink-2` / `--ink-3` | `#17181C` / `#55575F` / `#8B8D96` | `#E9EAEE` / `#A6A9B3` / `#767A85` |
| 状态 | `--ok` / `--warn` / `--danger` / `--info` | 绿 / 琥珀 / 红 / 蓝 | 同色相提亮版 |
| 依据 | `--ev-policy` / `--ev-fact` / `--ev-case` / `--ev-judgment` | 靛 / 青 / 琥珀 / 紫 | 同色相提亮版 |

圆角 `--r-xs/sm/md/lg` = 6/9/12/16px；阴影 `--sh-1/2/3` 三档；动效 140ms（悬停）/ 220ms（面板滑入）。

### 布局骨架

```text
┌──────────────────────────── 顶栏：品牌 · 知识库状态 · 主题切换 · 账号菜单 ───────────────────────────┐
├── 导航轨 ──┬──────── 上下文列 ────────┬──────────────────────── 画布 ─────────────────────────┤
│  按角色裁剪 │ 该工作区的条目列表        │  对话流 / 访谈流 / 复盘卡片 / 管理表格                   │
│  88px      │  264px（≤1179px 收窄）   │  minmax(0, 1fr)                                        │
└───────────┴─────────────────────────┴──────────────────────────────────────────────────────────┘
                                                                                    依据抽屉（覆盖式，380px）
```

每个工作区自持「列表列 + 画布」两栏，因此深聊、复盘、管理页可以自由决定要不要列表列。

### 响应式断点

| 宽度 | 变化 |
| --- | --- |
| ≥1280px | 导航轨 + 列表列 + 画布 + 依据抽屉同屏 |
| 1180–1279px | 依据抽屉改为覆盖式浮层 |
| 820–1179px | 列表列收窄至 224px |
| ≤819px | 列表列与依据抽屉均改为覆盖式浮层；导航轨保留 |
| ≤560px | 导航轨收至 62px，账号区只留头像，隐藏知识库状态胶囊 |

---

## 三、页面与角色矩阵（实现现状）

| 页面 | 路由 | 员工 | 领导 | 管理员 | 实现状态 |
| --- | --- | --- | --- | --- | --- |
| 登录 / 注册 | `#/`（未登录） | ✅ | ✅ | ✅ | 已完成，含注册态字段切换与就地校验 |
| 分身对话工作台 | `#/chat` | ✅ | ✅ | ✅ | 已完成 |
| 领导深聊采集 | `#/interview` | 隐藏 | ✅ | 隐藏 | 前端已完成，**受服务端能力限制**，见第五节 |
| 复盘与轻问 | `#/review` | 隐藏 | ✅ | 隐藏 | 已完成 |
| 账号与角色 | `#/admin`（账号页签） | 隐藏 | 隐藏 | ✅ | 已完成，含开号、删号、改角色、启停、重置密码 |
| 素材投递 | `#/admin`（素材页签） | 隐藏 | 隐藏 | ✅ | 已完成，支持多文件批量投入与逐份结果 |
| 模型与密钥 | `#/admin`（模型页签） | 隐藏 | 隐藏 | ✅ | 已完成，可配置服务商 / 模型 ID / API 密钥并测试连接 |
| 知识卡片 | `#/admin`（卡片页签） | 隐藏 | 隐藏 | ✅ | 已完成，读取 `/api/admin/brain` 的已确认卡片与图谱 |
| 知识库目录 | `#/admin`（目录页签） | 隐藏 | 隐藏 | ✅ | 已完成，读取 `/api/knowledge/catalog` 的资料版本与场景 |

角色守卫在导航轨与路由两层同时生效：不在角色可见集合内的路由会被重定向回 `#/chat`。

### 管理后台五个页签

| 页签 | 能力 | 接口 |
| --- | --- | --- |
| 账号与角色 | 按账号/姓名搜索、按角色与状态筛选；**新建账号**（可直接指定员工/领导/管理员）；改角色、启用/禁用、重置密码、**删除账号** | `GET/POST /api/admin/users`、`PATCH/DELETE /api/admin/users/:id`、`POST /api/admin/users/:id/reset-password` |
| 素材投递 | **一次可选多份** `.md/.markdown/.txt/.json` 批量投入，逐份显示「待投入 / 投入中 / 已投入 / 失败」与失败原因；列表跟踪排队、处理中、已入库、失败并支持重试与删除 | `GET/POST /api/admin/materials`、`POST /api/admin/materials/:id/retry`、`DELETE /api/admin/materials/:id` |
| 模型与密钥 | 选择服务商（Ollama / LM Studio / DeepSeek / 通义千问 / OpenAI 兼容 / 内置免密钥引擎），填写接口地址、**API 密钥**、模型 ID、显示名称与视觉能力标记；支持**测试连接**后再保存，也可清除后台配置回到默认。密钥只写入服务端，页面只回显掩码 | `GET/PUT/DELETE /api/admin/settings/model`、`POST /api/admin/settings/model/test`、`GET /api/workbench/models` |
| 知识卡片 | 知识图谱概览（已确认卡片、节点、关联边、资料锚点、向量条数）；卡片列表展示类型、结论、触发信号、应对做法、边界说明、例外与标签，可按关键词和类型过滤 | `GET /api/admin/brain` |
| 知识库目录 | 正式资料目录（标题、版本、板块、类别）与业务场景（可见条款、定位、必备条件）；模拟模式下如实提示「当前没有正式知识目录」 | `GET /api/knowledge/catalog` |

**删除账号的三条护栏**（服务端强制）：

1. 不能删除当前登录的账号。
2. 不能删除最后一个启用的管理员。
3. 账号若已投递素材、处理过复盘或写过轻问状态，返回 409 并提示「删除会破坏留痕，请改为禁用」——此时界面直接展示该原因，不静默失败。

删除账号时，该账号的会话、对话、答复与相关复盘留痕会一并清除（接口返回 `removedResolutions` 说明清理了几条复盘记录）。

### 账号菜单

顶栏右侧账号区常驻姓名、角色徽标与主题切换，展开菜单提供：答复偏好（`brief` / `steps`，走 `GET/PUT /api/me/answer-preference`）、知识库检索、我的记忆、退出登录。

### 对话工作台新增能力

- 把握度徽标（高 / 中 / 低三段计）、答复类型徽标、风险提示条（花钱 / 人事 / 对外承诺 / 不可逆 + 待领导确认）。
- 四段轨迹阶梯，反映 `TracePhase` 的实时进度。
- 依据徽章条：四类来源分色，点击直达右侧原文抽屉（含出处、版本、状态与关键词高亮）。
- 「回到最新」按钮：用户上滑阅读历史时浮现，流式输出不再强制拉底。
- 模型选择器：`GET /api/workbench/models` 返回多于一个模型时出现。
- 领导专属「推理透视」：展示本次参考的私密评价卡与被条件闸门拦下的依据。
- 反馈弹窗、行动草稿、候选经验均保留草稿，提交失败不清空。

---

## 四、接口消费清单

全部封装在 `src/api/client.ts`，统一走 `requestJson`，错误转成 `ApiRequestError(status, code, message)`；401 统一触发会话过期，403 单独提示无权。

| 分组 | 接口 |
| --- | --- |
| 认证 | `GET /api/auth/me`、`POST /api/auth/login`、`POST /api/auth/register`、`POST /api/auth/logout` |
| 对话 | `GET/POST /api/conversations`、`GET /api/conversations/:id`、`POST /api/conversations/:id/messages`、`GET /api/runs/:id`、`POST /api/runs/:id/retry`、`GET /api/runs/:id/events`（SSE） |
| 依据 | `GET /api/citations/:citationId`、`POST /api/answers/:id/feedback` |
| 员工工具 | `GET/POST /api/memory/items`、`DELETE /api/memory/items/:id`、`GET /api/knowledge/search`、`GET /api/answers/:id/action-draft`、`GET/POST /api/experience-candidates` |
| 领导复盘 | `GET /api/review/queue`、`POST /api/review/queue/:id`、`GET /api/review/whispers`、`POST /api/review/whispers/:id` |
| 领导深聊 | `POST /api/interviews/:id/summarize`、`POST /api/interviews/:id/confirm` |
| 管理 | `GET/POST /api/admin/users`、`PATCH/DELETE /api/admin/users/:id`、`POST /api/admin/users/:id/reset-password`、`GET/POST /api/admin/materials`、`POST /api/admin/materials/:id/retry`、`DELETE /api/admin/materials/:id`、`GET /api/admin/brain`、`POST /api/admin/brain/rebuild`、`GET/PUT/DELETE /api/admin/settings/model`、`POST /api/admin/settings/model/test`、`GET /api/knowledge/catalog` |
| 其他 | `GET /api/health`、`GET /api/workbench/models`、`GET/PUT /api/me/answer-preference` |

---

## 五、当前未覆盖项（均为服务端边界，非前端待办）

| 需求项 | 现状 | 说明 |
| --- | --- | --- |
| 修改昵称 / 修改本人密码 | 未实现 | 后端只开放管理员改他人密码（`POST /api/admin/users/:id/reset-password`）与管理员改角色，**没有本人自助修改昵称/密码的接口**。前端未放置无效入口，等后端补齐后再接。 |
| 轻问卡片回应 | 前端已实现，服务端暂无数据 | `GET /api/review/whispers` 正常返回，但当前脑库没有攒出轻问，`respondWhisper` 的四个动作（确认 / 修正 / 不适用 / 稍后处理）没有真实数据可跑；待脑库产出轻问后补测。 |
| 领导深聊 | 见下一节 | 服务端接口未开放。 |

---

## 六、深聊页的当前边界

前端已按 `docs/API_CONTRACT.md` 的契约完整实现深聊页：6 大采集方向选择、自由命题发起、访谈流渲染、结束提炼、逐条定性（一贯原则 / 仅此一例 / 丢弃）、行内编辑、确认归档与归档统计。

但**服务端尚未开放该能力**，具体表现为：

- `POST /api/conversations` 传入 `mode: 'interview'` 会返回 400「领导深聊（interview）接口将在第二批开放」。
- `POST /api/conversations/:id/messages` 对非 ask 模式会话返回 400「当前批次回合仅支持 ask 对话模式」。
- `/api/interviews/*` 两个端点尚未实现。

因此深聊页在服务端放开前会**如实展示服务端的拒绝原因**，并说明前端已按契约就绪，而不是静默失败或白屏。服务端放开后本页无需改动即可直接使用。

---

## 七、四态与可达性约定

所有数据面板、抽屉与弹窗提交必须具备四态，由 `src/app/ui.tsx` 的 `AsyncSection` 统一承载：

| 态 | 表现 |
| --- | --- |
| Loading | 骨架条 + `aria-busy` |
| Empty | 说明文案 + 可选引导操作（不只写「暂无数据」） |
| Error | 错误原因 + 可点击重试 |
| Normal | 正常内容 |

可达性约定：

- 焦点环统一 2px 品牌色外扩 2px，不移除默认轮廓。
- 错误提示使用 `role="status"` / `role="alert"`，提交失败保留用户草稿。
- 依据徽章不靠颜色单独表意，始终带文字标签。
- 弹窗使用原生 `<dialog>` + `showModal()`，关闭后焦点回到触发按钮。
- 流式输出与骨架动画尊重 `prefers-reduced-motion`。
