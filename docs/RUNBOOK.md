# 知识库运行手册

## 本地验证

在仓库根目录使用 Node.js 24 和 PowerShell。

```powershell
npm test -w @leader/knowledge
npm run check
npm run build
npm test
```

知识库测试使用内存 SQLite 或独立的临时数据库。实际业务 Markdown 的来源和版本需要经过业务方审核，`status: sample` 用于演示和评测，`status: reviewed` 用于问答检索及经验发布的依据。文件头可选用 `kind: policy`、`kind: fact` 或 `kind: case`，未指定按事实资料处理。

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

正式检索可用 `--purpose policy` 查制度、`--purpose case` 查案例、`--purpose mixed` 查两类，输出中按类报告候选、缺条件或无命中。样例查询通过 `--samples` 独立运行。当前本机库里的样例仍可用来演示，正式用途的验收使用隔离的合成已审核资料。

本机业务素材按来源保存在 Git 忽略的 `.data/academic-corpus/`。复现整理流程可查看目录内的资料台账、`Prepare.ps1` 和 `Prepare-Workbook.py`。台账中的 K01–K20 在单独的本地参考库。团队成员可以用仓库自带的脱敏样例运行自动化测试，并单独导入有权使用的业务资料。

正式资料的试用前核对见 [教务试用核对](教务试用核对.md)。

## 验证共享经验

使用临时库执行 `npm test -w @leader/knowledge`，其中包含从已审核来源创建经验、发布、按员工角色搜索和撤回的完整示例。联合调试时依次调用 `KnowledgeService.preview` 核对来源、`saveMemoryDraft` 保存经验、`publishMemory` 发布，最后用 `retrieve` 和 `preview` 验证员工看到的内容。对写接口重试时保留原请求 ID。
