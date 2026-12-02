import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { KnowledgeDocumentKind, KnowledgeScope, SearchConditions } from "./contracts.js";
import { buildMatch, decodeScope, retrievalLimit, selectScopedMatches, tokenize } from "./retrieval.js";

export type KnowledgePassage = {
  documentId: string;
  version: string;
  passageId: string;
  title: string;
  section: string;
  source: string;
  status: "sample" | "reviewed";
  kind?: KnowledgeDocumentKind;
  text: string;
  scope?: KnowledgeScope;
};

type DocumentMetadata = Pick<KnowledgePassage, "documentId" | "version" | "title" | "source" | "status" | "kind" | "scope">;
type Passage = Pick<KnowledgePassage, "passageId" | "section" | "text">;

const selectedPassage = `
  d.document_id AS documentId,
  d.version,
  p.passage_id AS passageId,
  d.title,
  p.section,
  d.source,
  d.status,
  d.kind,
  p.text
`;

const schema = `
  CREATE TABLE IF NOT EXISTS knowledge_documents (
    document_id TEXT NOT NULL,
    version TEXT NOT NULL,
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sample', 'reviewed')),
    markdown TEXT NOT NULL,
    kind TEXT CHECK (kind IN ('policy', 'fact', 'case')),
    scope_json TEXT,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
    PRIMARY KEY (document_id, version),
    CHECK (active = 0 OR withdrawn = 0)
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_active_version
    ON knowledge_documents (document_id) WHERE active = 1;

  CREATE TABLE IF NOT EXISTS knowledge_passages (
    row_id INTEGER PRIMARY KEY,
    document_id TEXT NOT NULL,
    version TEXT NOT NULL,
    passage_id TEXT NOT NULL,
    section TEXT NOT NULL,
    text TEXT NOT NULL,
    UNIQUE (document_id, version, passage_id),
    FOREIGN KEY (document_id, version) REFERENCES knowledge_documents (document_id, version)
  ) STRICT;

  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_search
    USING fts5(title_terms, section_terms, passage_terms, tokenize = 'unicode61');
`;

const metadataKeys = new Set(["id", "version", "title", "source", "status", "kind", "scope"]);
const safeIdentifier = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
function parseMetadata(lines: string[]): DocumentMetadata {
  const fields = new Map<string, string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = /^([a-z]+):\s*(\S.*?)\s*$/.exec(line);
    const key = match?.[1];
    const raw = match?.[2];
    if (!key || !raw || !metadataKeys.has(key) || fields.has(key)) {
      throw new Error("资料头包含无效、未知或重复的字段。");
    }

    const quoted = raw.match(/^(["'])(.*?)\1$/);
    const value = (quoted?.[2] ?? raw).trim();
    if (!value) throw new Error(`资料头字段 ${key} 不能为空。`);
    fields.set(key, value);
  }

  const documentId = fields.get("id");
  const version = fields.get("version");
  const title = fields.get("title");
  const source = fields.get("source");
  const status = fields.get("status");
  if (!documentId || !version || !title || !source || (status !== "sample" && status !== "reviewed")) {
    throw new Error("资料头须包含 id、version、title、source，以及 sample 或 reviewed 状态。");
  }
  if (!safeIdentifier.test(documentId) || !safeIdentifier.test(version)) {
    throw new Error("资料 id 和 version 须由 1–80 位字母、数字、点、下划线或连字符组成，并以字母或数字开头。");
  }

  const scope = fields.get("scope");
  const kind = fields.get("kind");
  if (kind !== undefined && kind !== "policy" && kind !== "fact" && kind !== "case") {
    throw new Error("资料头 kind 须为 policy、fact 或 case。");
  }
  return { documentId, version, title, source, status, kind, ...(scope ? { scope: decodeScope(scope) } : {}) };
}

function splitPassages(body: string[], title: string): Passage[] {
  const passages: Passage[] = [];
  let section = title;
  let lines: string[] = [];
  let fence: string | undefined;

  function appendPassage() {
    const text = lines.join("\n").trim();
    if (text) passages.push({ passageId: `p${passages.length + 1}`, section, text });
    lines = [];
  }

  for (const line of body) {
    // Keep nearby paragraphs together, and cut long sections on paragraph boundaries.
    if (!fence && !line.trim() && lines.join("\n").length >= 800) {
      appendPassage();
      continue;
    }
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = fenceMarker?.[1];
    const heading = !fence && /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (heading && !marker) {
      appendPassage();
      section = heading.trim();
      continue;
    }

    if (marker) {
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !fenceMarker?.[2]?.trim()) {
        fence = undefined;
      }
    }
    lines.push(line);
  }
  appendPassage();

  if (passages.length === 0) throw new Error("资料须包含可供检索的 Markdown 正文。");
  return passages;
}

function parseMarkdown(raw: string) {
  const markdown = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  const lines = markdown.split("\n");
  const separator = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || separator === -1) {
    throw new Error("Markdown 顶部须包含以 --- 开始和结束的资料头。");
  }

  const metadata = parseMetadata(lines.slice(1, separator));
  return { metadata, markdown, passages: splitPassages(lines.slice(separator + 1), metadata.title) };
}

function toPassage(row: Record<string, SQLOutputValue>): KnowledgePassage {
  return {
    documentId: row.documentId as string,
    version: row.version as string,
    passageId: row.passageId as string,
    title: row.title as string,
    section: row.section as string,
    source: row.source as string,
    status: row.status as KnowledgePassage["status"],
    text: row.text as string,
    ...(typeof row.kind === "string" ? { kind: row.kind as KnowledgeDocumentKind } : {}),
    ...(typeof row.scopeJson === "string" ? { scope: decodeScope(row.scopeJson) } : {}),
  };
}

export class KnowledgeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(schema);
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = db.prepare("PRAGMA table_info(knowledge_documents)").all();
      if (!columns.some(({ name }) => name === "scope_json")) {
        db.exec("ALTER TABLE knowledge_documents ADD COLUMN scope_json TEXT");
      }
      if (!columns.some(({ name }) => name === "kind")) {
        db.exec("ALTER TABLE knowledge_documents ADD COLUMN kind TEXT CHECK (kind IN ('policy', 'fact', 'case'))");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  importMarkdown(raw: string, options: { seed?: boolean } = {}) {
    const { metadata, markdown, passages } = parseMarkdown(raw);
    return this.publish(metadata, markdown, passages, options.seed);
  }

  private publish(metadata: DocumentMetadata, markdown: string, passages: Passage[], seed = false) {
    const { documentId, version, title, source, status, kind, scope } = metadata;
    this.db.exec("BEGIN IMMEDIATE");

    try {
      if (seed && this.db.prepare("SELECT 1 FROM knowledge_documents WHERE document_id = ?").get(documentId)) {
        this.db.exec("COMMIT");
        return { documentId, version, imported: false, passageCount: passages.length };
      }
      const existing = this.db.prepare(`
        SELECT markdown FROM knowledge_documents WHERE document_id = ? AND version = ?
      `).get(documentId, version);

      if (existing) {
        if (existing.markdown !== markdown) {
          throw new Error(`资料 ${documentId} 的版本 ${version} 已存在且内容不同。请使用新版本号。`);
        }

        this.db.exec("COMMIT");
        return { documentId, version, imported: false, passageCount: passages.length };
      }

      this.db.prepare("UPDATE knowledge_documents SET active = 0 WHERE document_id = ? AND active = 1").run(documentId);
      this.db.prepare(`
        INSERT INTO knowledge_documents (document_id, version, title, source, status, kind, markdown, active, scope_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(documentId, version, title, source, status, kind ?? null, markdown, scope ? JSON.stringify(scope) : null);

      const insertPassage = this.db.prepare(`
        INSERT INTO knowledge_passages (document_id, version, passage_id, section, text) VALUES (?, ?, ?, ?, ?)
      `);
      const insertIndex = this.db.prepare(`
        INSERT INTO knowledge_search (rowid, title_terms, section_terms, passage_terms) VALUES (?, ?, ?, ?)
      `);
      const titleTerms = tokenize(title).join(" ");

      for (const { passageId, section, text } of passages) {
        const { lastInsertRowid } = insertPassage.run(documentId, version, passageId, section, text);
        insertIndex.run(lastInsertRowid, titleTerms, tokenize(section).join(" "), tokenize(text).join(" "));
      }

      this.db.exec("COMMIT");
      return { documentId, version, imported: true, passageCount: passages.length };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(query: string, conditions: SearchConditions = {}): KnowledgePassage[] {
    return [...this.rankedPassages(buildMatch(query), conditions, null, retrievalLimit)];
  }

  searchSamples(query: string, conditions: SearchConditions = {}): KnowledgePassage[] {
    return [...this.rankedPassages(buildMatch(query), conditions, "sample", retrievalLimit)];
  }

  searchReviewed(query: string, conditions: SearchConditions, kind: KnowledgeDocumentKind | null = null) {
    return selectScopedMatches(this.rankedPassages(buildMatch(query), conditions, "reviewed", -1, kind), conditions);
  }

  private *rankedPassages(
    match: string,
    conditions: SearchConditions,
    status: KnowledgePassage["status"] | null,
    limit: number,
    kind: KnowledgeDocumentKind | null = null,
  ) {
    if (!match) return;
    const rows = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson
      FROM knowledge_search
      JOIN knowledge_passages p ON p.row_id = knowledge_search.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE knowledge_search MATCH ? AND d.active = 1 AND d.withdrawn = 0
        AND (? IS NULL OR d.status = ?)
        AND (? IS NULL OR d.kind = ?)
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.campus.kind'), 'unknown') <> 'specific'
          OR EXISTS (SELECT 1 FROM json_each(d.scope_json, '$.campus.names') WHERE value = ?))
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.format'), 'unknown') IN ('unknown', 'any', ?))
      ORDER BY bm25(knowledge_search, 3.0, 2.0, 1.0), p.row_id
      LIMIT ?
    `).iterate(
      match, status, status, kind, kind,
      conditions.campus ?? null, conditions.campus ?? null,
      conditions.format ?? null, conditions.format ?? null, limit,
    );
    for (const row of rows) yield toPassage(row);
  }

  preview(documentId: string, version: string, passageId: string): KnowledgePassage | null {
    const row = this.db.prepare(`
      SELECT ${selectedPassage}, d.scope_json AS scopeJson
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ? AND d.withdrawn = 0
    `).get(documentId, version, passageId);

    return row ? toPassage(row) : null;
  }

  isCurrent(documentId: string, version: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM knowledge_documents WHERE document_id = ? AND version = ? AND active = 1").get(documentId, version));
  }

  withdraw(documentId: string, version: string): boolean {
    const result = this.db.prepare(`
      UPDATE knowledge_documents SET active = 0, withdrawn = 1
      WHERE document_id = ? AND version = ? AND withdrawn = 0
    `).run(documentId, version);

    return Number(result.changes) > 0;
  }
}
