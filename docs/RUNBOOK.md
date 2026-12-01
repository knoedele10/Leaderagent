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

## 验证共享经验

使用临时库执行 `npm test -w @leader/knowledge`，其中包含从已审核来源创建经验、发布、按员工角色搜索和撤回的完整示例。联合调试时依次调用 `KnowledgeService.preview` 核对来源、`saveMemoryDraft` 保存经验、`publishMemory` 发布，最后用 `retrieve` 和 `preview` 验证员工看到的内容。对写接口重试时保留原请求 ID。
