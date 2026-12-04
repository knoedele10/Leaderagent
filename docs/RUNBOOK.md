# 知识库运行手册

## 本地验证

在仓库根目录使用 Node.js 24 和 PowerShell。

```powershell
npm test -w @leader/knowledge
npm run check
npm run build
npm test
```

知识库测试使用内存 SQLite 或独立的临时数据库。实际业务 Markdown 的来源和版本需要经过业务方审核，`status: sample` 用于演示和评测，`status: reviewed` 的资料审核并发布后，可作为正式问答和经验发布的出处。文件头可选用 `kind: policy`、`kind: fact` 或 `kind: case`，未指定按事实资料处理。

## 初始化、导入与备份

`npm run knowledge:init` 初始化或升级现有数据结构，`npm run knowledge:import -- <Markdown 路径>` 导入资料。默认路径是根目录下的 `.data/knowledge.sqlite`；可通过 `KNOWLEDGE_DB_PATH` 指向独立测试库。

共享经验本身保存在知识库中。升级或恢复前，停掉使用该数据库的进程，保留数据库文件及仍存在的同名 `-wal`、`-shm` 辅助文件，先在备份副本上验证。恢复时使用同一组备份文件，重新打开后检查既有资料、经验版本和引用能否读取。

本地接口及联调约定见 [API 契约](API_CONTRACT.md#八知识库包接口)。

## 查资料和核对版本

```powershell
npm run knowledge:search -- "孩子试听时间有冲突怎么换" --samples
npm run knowledge:search -- "试听安排" --campus "武汉校区" --format online
npm run knowledge:search -- "试听临时取消怎么回复" --db .data/knowledge-reference.sqlite --samples
npm run knowledge:search -- "线下试听能改期吗？怎么回复家长？" --campus "武汉校区" --format offline --purpose mixed
```

默认查询按员工角色读取已审核资料和已发布的共享经验。加 `--samples` 单独查样例。结果包含命中的章节、版本、引用和原文。导入新内容时递增资料版本，校区和试听形式未核定时可标记为 `unknown`。旧资料需作废时按版本撤回，便于已有引用正确失效。

正式检索可指定制度 `policy`、事实 `fact`、案例 `case` 或混合 `mixed`，输出按类报告候选、缺条件、冲突或无命中。样例查询通过 `--samples` 独立运行。当前本机库里的样例仍可用来演示，正式用途的验收使用隔离的合成已审核资料。

本机业务素材按来源保存在 Git 忽略的 `.data/academic-corpus/`。复现整理流程可查看目录内的资料台账、`Prepare.ps1` 和 `Prepare-Workbook.py`。台账中的 K01–K20 在单独的本地参考库。团队成员可以用仓库自带的脱敏样例运行自动化测试，并单独导入有权使用的业务资料。

正式资料的试用前核对见 [教务试用核对](教务试用核对.md)。

## 验证共享经验

使用临时库执行 `npm test -w @leader/knowledge`，其中包含从已审核来源创建经验、发布、按员工角色搜索和撤回的完整示例。联合调试时依次调用 `KnowledgeService.preview` 核对来源、`saveMemoryDraft` 保存经验、`publishMemory` 发布，最后用 `retrieve` 和 `preview` 验证员工看到的内容。对写接口重试时保留原请求 ID。

## 正式规则的导入和发布

先为资料确认来源、版本和类别，再暂存。Markdown 标为 `sample` 的资料只进入样例检索。标为 `reviewed` 的新资料暂存后仍需显式发布。资料清单可用 `path` 与 `category` 批量导入，相对路径以清单目录为准。

```powershell
$env:KNOWLEDGE_DB_PATH = '.data/academic-staging.sqlite'
npm run knowledge:import -- './资料/退款制度.md'
npm run knowledge:rules -- './资料/退款规则.json'
npm run knowledge:publish -- 'refund-policy@1'
npm run knowledge:search -- "取消报名后费用怎么算" --purpose policy --scenario refund --task amount
npm run knowledge:search -- "已经开课了" --purpose policy --scenario refund --task amount --refund-stage after_start
```

规则文件是 JSON 数组。下面用合成 ID 示意，换成教务核对过的真实出处和条件。入口接受暂存规则的显式声明，系统不从历史对话自动生成现行条款。

```json
[
  {
    "citationId": "document:refund-policy:1:p2",
    "scenario": "refund",
    "task": "amount",
    "appliesWhen": { "refundStage": ["after_start"] },
    "exclusions": [{ "learnerGroup": ["协议特批"] }],
    "decision": { "key": "amount", "outcome": "after_start" },
    "visibility": "public"
  }
]
```

`appliesWhen` 的字段都要匹配，字段内任一值即可。每条例外按同样方式判断，多条例外命中任一条即排除。缺少会影响结论的条件时先追问。对同场景同事项同决定，不同已核对条款给出不同办理结果时报告冲突。可用条件为 `campus`、`format`、`courseType`、`learnerGroup`、`refundStage`。每条规则定位到具体版本和段落。已发布规则如需修改，新增资料版本。

- `npm run knowledge:restore -- 'refund-policy@1'` 显式恢复曾发布且未撤回的版本。暂存或重试发布不会意外恢复旧规则。
- `npm run knowledge:withdraw -- 'refund-policy@1'` 撤回指定版本。撤回前先确认旧引用是否也应失效；普通换版保留历史引用。
- 用 `KNOWLEDGE_MODE=service` 和 `KNOWLEDGE_DB_PATH` 接入知识库，通过 `WORKBENCH_DB_PATH` 指向独立的授权账号与会话库。正式模式启动时不会创建演示账号。发布前用 [教务试用核对](教务试用核对.md) 生成并核对快照，设置 `KNOWLEDGE_PILOT_MANIFEST` 指向含预期引用的核对文件。核对题可以写明 `purpose`、`scenario`、`task` 和条件。
- `GET /api/health` 表示服务进程可达，`GET /api/ready` 核对当前挂载的正式库能否检索并打开预期版本。模拟、空库、缺验收文件或引用不匹配均返回 `503`。

## 用正式知识库启动员工网页

团队联调时，用同一个进程在 `3001` 提供员工网页、管理工作台和 API。将以下路径替换为已发布的知识库快照、对应的引用核对清单和现有员工工作台库。未设置 `KNOWLEDGE_MODE=service` 时，网页仍使用演示资料。

```powershell
npm run build
$env:PORT = '3001'
Remove-Item Env:WORKBENCH_API_UPSTREAM -ErrorAction SilentlyContinue
$env:KNOWLEDGE_MODE = 'service'
$env:KNOWLEDGE_DB_PATH = '.data/pilot-frozen.sqlite'
$env:KNOWLEDGE_PILOT_MANIFEST = '.data/pilot-confirmed.json'
$env:WORKBENCH_DB_PATH = '.data/workbench.sqlite'
node packages/frontend/serve.mjs
```

在 `http://localhost:3001/login` 使用原来的员工账号登录，管理工作台入口是 `/app`。启动后检查 `/api/ready` 返回 `200` 且 `knowledgeMode` 为 `service`。按清单提问，从回答打开「查看原文」，核对出处、版本和摘录。

如果本机已有单独运行的后端，也可以仅启动前端，沿用那个后端的账号、对话和知识库。

```powershell
npm run build -w @leader/frontend
$env:PORT = '3015'
$env:WORKBENCH_API_UPSTREAM = 'http://127.0.0.1:3001'
npm run start -w @leader/frontend
```
