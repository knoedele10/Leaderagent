import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openDatabase } from "./database.js";
import { KnowledgeStore } from "./knowledge.js";
import { KnowledgeService } from "./service.js";

function main(args: string[]): void {
  if (args.length === 1 && args[0] === "--init") {
    const db = openDatabase();
    try {
      new KnowledgeService(db);
      console.log("知识库结构已就绪");
    } finally {
      db.close();
    }
    return;
  }

  if (args.length === 0 || args.includes("--init")) {
    throw new Error("用法：npm run knowledge:init 或 npm run knowledge:import -- <Markdown 路径> [其他路径]");
  }

  const workingDirectory = process.env.INIT_CWD || process.cwd();
  const paths = args.map((path) => resolve(workingDirectory, path));
  const db = openDatabase();
  try {
    const store = new KnowledgeStore(db);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const path of paths) {
      try {
        const markdown = decoder.decode(readFileSync(path));
        const { documentId, version, imported, passageCount } = store.importMarkdown(markdown);
        if (imported) console.log(`已导入 ${documentId} @ ${version}（${passageCount} 段）`);
        else console.log(`已存在版本，跳过 ${documentId} @ ${version}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${path}：${message}`);
      }
    }
  } finally {
    db.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
