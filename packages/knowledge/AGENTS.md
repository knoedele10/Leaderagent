# 知识库开发约定

- 从根目录用 Windows PowerShell 和 npm 执行命令。主要验证命令是 `npm test -w @leader/knowledge`、`npm run check`、`npm run build` 和 `npm test`。
- 对外集成使用 `src/index.ts` 导出的接口。数据库迁移保持原有资料版本和引用可用。测试优先使用内存库或独立临时库。
- 维护 [对接契约](../../docs/API_CONTRACT.md)、[运行手册](../../docs/RUNBOOK.md) 和 [实施进度](../../docs/PROGRESS.md)。涉及跨模块接口或数据库结构的变更先完成规划，再同步相关文档和验证结果。
