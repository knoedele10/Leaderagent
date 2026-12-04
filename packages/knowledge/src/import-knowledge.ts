import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { openDatabase } from "./database.js";
import { KnowledgeStore } from "./knowledge.js";
import { KnowledgeService } from "./service.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

function read(path: string) {
  return decoder.decode(readFileSync(path));
}

function resolveManifest(path: string) {
  const content: unknown = JSON.parse(read(path));
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error("导入清单须包含至少一份资料。");
  }
  const folder = realpathSync(dirname(path));
  return content.map((item: unknown) => {
    if (!item || typeof item !== "object" || !("path" in item) || typeof item.path !== "string"
      || !("category" in item) || typeof item.category !== "string"
      || !("id" in item) || typeof item.id !== "string" || !("version" in item) || typeof item.version !== "string") {
      throw new Error("清单条目须包含 path、category、id 和 version。");
    }
    if (isAbsolute(item.path)) throw new Error("清单中的资料路径须相对清单。");
    const source = realpathSync(resolve(folder, item.path));
    const within = relative(folder, source);
    if (!within || isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) {
      throw new Error("清单中的资料必须在清单目录内。");
    }
    return {
      markdown: read(source),
      category: item.category,
      expected: { documentId: item.id, version: item.version },
    };
  });
}

function readVersion(value: string) {
  const match = /^([^@]+)@([^@]+)$/.exec(value);
  if (!match) throw new Error("请以 资料ID@版本 指定资料。");
  return { documentId: match[1]!, version: match[2]! };
}

function main(args: string[]): void {
  const [mode, ...rest] = args;
  const workingDirectory = process.env.INIT_CWD || process.cwd();
  const usage = [
    "npm run knowledge:init",
    "npm run knowledge:import -- <Markdown 路径> [其他路径]",
    "npm run knowledge:import -- --manifest <JSON 路径>",
    "npm run knowledge:publish -- <资料ID@版本> [其他资料ID@版本]",
    "npm run knowledge:restore -- <资料ID@版本> [其他资料ID@版本]",
    "npm run knowledge:withdraw -- <资料ID@版本>",
  ].join("\n");
  if (!mode) throw new Error(usage);
  if ((mode === "--init" && rest.length !== 0)
    || ((mode === "--publish" || mode === "--restore") && rest.length === 0)
    || (mode === "--withdraw" && rest.length !== 1)
    || (mode === "--manifest" && rest.length !== 1)) {
    throw new Error(usage);
  }
  const entries = mode === "--manifest"
    ? resolveManifest(resolve(workingDirectory, rest[0]!))
    : !mode.startsWith("--")
      ? args.map(path => ({ markdown: read(resolve(workingDirectory, path)) }))
      : undefined;
  const db = openDatabase();
  try {
    if (mode === "--init") {
      new KnowledgeService(db);
      console.log("知识库结构已就绪");
      return;
    }
    const store = new KnowledgeStore(db);
    if (mode === "--publish" || mode === "--restore") {
      for (const item of store.publishDocuments(rest.map(readVersion), { restore: mode === "--restore" })) {
        console.log(item.published
          ? `已发布 ${item.documentId} @ ${item.version}`
          : `已是现行版 ${item.documentId} @ ${item.version}`);
      }
      return;
    }
    if (mode === "--withdraw") {
      const { documentId, version } = readVersion(rest[0]!);
      if (!store.withdraw(documentId, version)) throw new Error("未找到可撤回的指定版本。");
      console.log(`已撤回 ${documentId} @ ${version}`);
      return;
    }
    if (!entries) throw new Error(usage);
    for (const item of store.stageDocuments(entries)) {
      if (item.imported) console.log(`已登记 ${item.documentId} @ ${item.version}（${item.passageCount} 段）`);
      else console.log(`已存在版本，跳过 ${item.documentId} @ ${item.version}`);
    }
  } finally {
    db.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
