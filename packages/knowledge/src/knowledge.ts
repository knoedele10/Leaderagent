import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { KnowledgeDocumentKind, KnowledgeScope, SearchConditions } from "./contracts.js";
import { buildMatch, decodeScope, retrievalLimit, selectScopedMatches, tokenize } from "./retrieval.js";

type DocumentVersion = { documentId: string; version: string };
type StagedDocument = { markdown: string; category?: string; expected?: DocumentVersion };

export type KnowledgePassage = DocumentVersion & {
  passageId: string;
  title: string;
  section: string;
  source: string;
  status: "sample" | "reviewed";
  kind?: KnowledgeDocumentKind;
  text: string;
  scope?: KnowledgeScope;
  category?: string;
  sectionPath?: string[];
  context?: string;
};

type DocumentMetadata = Pick<KnowledgePassage, "documentId" | "version" | "title" | "source" | "status" | "kind" | "scope" | "category">;
type Passage = Pick<KnowledgePassage, "passageId" | "section" | "text" | "sectionPath" | "context">;

const selectedPassage = `
  d.document_id AS documentId,
  d.version,
  p.passage_id AS passageId,
  d.title,
  p.section,
  d.source,
  d.status,
  d.kind,
  d.category,
  d.scope_json AS scopeJson,
  p.section_path_json AS sectionPathJson,
  p.context_text AS context,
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
    category TEXT,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    sample_active INTEGER NOT NULL DEFAULT 0 CHECK (sample_active IN (0, 1)),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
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
    section_path_json TEXT,
    context_text TEXT,
    UNIQUE (document_id, version, passage_id),
    FOREIGN KEY (document_id, version) REFERENCES knowledge_documents (document_id, version)
  ) STRICT;

  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_search
    USING fts5(title_terms, section_terms, passage_terms, tokenize = 'unicode61');

  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_sample_search
    USING fts5(title_terms, section_terms, passage_terms, tokenize = 'unicode61');
`;

const documentColumns = {
  scope_json: "TEXT",
  kind: "TEXT CHECK (kind IN ('policy', 'fact', 'case'))",
  category: "TEXT",
  sample_active: "INTEGER NOT NULL DEFAULT 0 CHECK (sample_active IN (0, 1))",
  published: "INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1))",
};

const passageColumns = { section_path_json: "TEXT", context_text: "TEXT" };
const indexes = { reviewed: "knowledge_search", sample: "knowledge_sample_search" } as const;
const metadataKeys = new Set(["id", "version", "title", "source", "status", "kind", "scope", "category"]);
const safeIdentifier = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const applicabilityPattern = /^(?:[-*]\s+)?(?:\*\*)?[【[]?\s*(?:适用范围|适用对象|适用人群|适用场景|适用条件)[:：]/u;
const structuralOnly = /^(?:[ \t]*[-*_][ \t]*){3,}$/;

export function isSearchablePassage(text: string) {
  const trimmed = text.trim();
  if (!trimmed || structuralOnly.test(trimmed)) return false;
  const lines = trimmed.split(/\n/).map(line => line.trim()).filter(Boolean);
  // Scope labels belong in passage context, not as standalone evidence.
  if (lines.length > 0 && lines.every(line => applicabilityPattern.test(line))) return false;
  return true;
}

function checkedCategory(category: string | undefined) {
  if (category === undefined) return undefined;
  if (typeof category !== "string" || !category.trim() || category.length > 120 || /[\u0000-\u001f]/.test(category)) {
    throw new Error("资料分类须为 1–120 字的单行文字。");
  }
  return category.trim();
}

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
  return { documentId, version, title, source, status, kind, category: checkedCategory(fields.get("category")),
    ...(scope ? { scope: decodeScope(scope) } : {}) };
}

function splitPassages(body: string[], title: string): Passage[] {
  const passages: Passage[] = [];
  const headings: Array<{ level: number; title: string; scope: string[] }> = [{ level: 0, title, scope: [] }];
  let lines: string[] = [];
  let fence: string | undefined;

  function appendPassage() {
    const text = lines.join("\n").trim();
    const current = headings[headings.length - 1]!;
    lines = [];
    if (!text) return;
    // Scope labels are heading context only. Dividers may still be stored, but are not searchable.
    const onlyScope = text.split(/\n/).map(line => line.trim()).filter(Boolean)
      .every(line => applicabilityPattern.test(line));
    if (onlyScope) return;
    const scope = headings.slice(0, -1).flatMap(heading => heading.scope);
    passages.push({
      passageId: `p${passages.length + 1}`,
      section: current.title,
      sectionPath: headings.map(heading => heading.title),
      text,
      ...(scope.length ? { context: [...new Set(scope)].join("\n").slice(0, 400) } : {}),
    });
  }

  for (const line of body) {
    // Retain the legacy heading/paragraph cut and its citation IDs.
    if (!fence && !line.trim() && lines.join("\n").length >= 800) {
      appendPassage();
      continue;
    }
    const fenceMarker = /^\s{0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    const marker = fenceMarker?.[1];
    const heading = !fence && /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line);
    if (heading && !marker) {
      appendPassage();
      const level = heading[1]!.length;
      while (headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, title: heading[2]!.trim(), scope: [] });
      continue;
    }

    if (marker) {
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !fenceMarker?.[2]?.trim()) {
        fence = undefined;
      }
      lines.push(line);
      continue;
    }

    if (!fence && applicabilityPattern.test(line.trim())) {
      const scope = headings[headings.length - 1]!.scope;
      if (scope.length < 3) scope.push(line.trim().slice(0, 180));
      // Keep scope as heading context only; never create a citation from the label alone.
      continue;
    }
    lines.push(line);
  }
  appendPassage();

  if (passages.length === 0) throw new Error("资料须包含可供检索的 Markdown 正文。");
  return passages;
}

function parseMarkdown(raw: string, category?: string) {
  const markdown = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  const lines = markdown.split("\n");
  const separator = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || separator === -1) {
    throw new Error("Markdown 顶部须包含以 --- 开始和结束的资料头。");
  }

  const metadata = parseMetadata(lines.slice(1, separator));
  const externalCategory = checkedCategory(category);
  if (externalCategory !== undefined) {
    if (metadata.category && metadata.category !== externalCategory) {
      throw new Error("导入清单的分类与资料头不一致。");
    }
    metadata.category = externalCategory;
  }
  const passages = splitPassages(lines.slice(separator + 1), metadata.title);
  if (passages.every(passage => !isSearchablePassage(passage.text))) {
    throw new Error("资料须包含可供检索的 Markdown 正文。");
  }
  return { metadata, markdown, passages };
}

function toMetadata(row: Record<string, SQLOutputValue>): DocumentMetadata {
  return {
    documentId: row.documentId as string,
    version: row.version as string,
    title: row.title as string,
    source: row.source as string,
    status: row.status as KnowledgePassage["status"],
    ...(typeof row.kind === "string" ? { kind: row.kind as KnowledgeDocumentKind } : {}),
    ...(typeof row.scopeJson === "string" ? { scope: decodeScope(row.scopeJson) } : {}),
    ...(typeof row.category === "string" ? { category: row.category } : {}),
  };
}

function toPassage(row: Record<string, SQLOutputValue>): KnowledgePassage {
  return {
    ...toMetadata(row),
    passageId: row.passageId as string,
    section: row.section as string,
    text: row.text as string,
    ...(typeof row.sectionPathJson === "string" ? { sectionPath: JSON.parse(row.sectionPathJson) as string[] } : {}),
    ...(typeof row.context === "string" ? { context: row.context } : {}),
  };
}

export class KnowledgeStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(schema);
    this.transaction(() => {
      const oldDocuments = this.addMissingColumns("knowledge_documents", documentColumns);
      const oldPassages = this.addMissingColumns("knowledge_passages", passageColumns);
      if (!oldDocuments.has("published")) {
        this.db.exec(`
          UPDATE knowledge_documents SET sample_active = active, active = 0 WHERE status = 'sample';
          UPDATE knowledge_documents SET published = 1 WHERE status = 'reviewed';
        `);
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS knowledge_active_sample
          ON knowledge_documents (document_id) WHERE sample_active = 1;
      `);
      if (!oldPassages.has("section_path_json")) this.migratePassageMetadata();
      if (!oldDocuments.has("published") || !oldPassages.has("section_path_json")) {
        this.rebuildIndexes();
      }
    });
  }

  private addMissingColumns(table: "knowledge_documents" | "knowledge_passages", columns: Record<string, string>) {
    const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    return existing;
  }

  private transaction<T>(apply: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = apply();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migratePassageMetadata() {
    const documents = this.db.prepare(`
      SELECT document_id, version, title, markdown FROM knowledge_documents
    `).all();
    const update = this.db.prepare(`
      UPDATE knowledge_passages SET section_path_json = ?, context_text = ?
      WHERE document_id = ? AND version = ? AND passage_id = ? AND section = ? AND text = ?
    `);
    for (const row of documents) {
      const lines = (row.markdown as string).split("\n");
      const delimiter = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
      if (delimiter === -1 || !lines.slice(delimiter + 1).some(line => line.trim())) continue;
      for (const passage of splitPassages(lines.slice(delimiter + 1), row.title as string)) {
        update.run(JSON.stringify(passage.sectionPath), passage.context ?? null,
          row.document_id!, row.version!, passage.passageId, passage.section, passage.text);
      }
    }
  }

  private rebuildIndexes() {
    this.db.exec("DELETE FROM knowledge_search; DELETE FROM knowledge_sample_search;");
    const visible = this.db.prepare(`
      SELECT document_id, version, status FROM knowledge_documents
      WHERE withdrawn = 0 AND (active = 1 OR sample_active = 1)
    `).all();
    for (const row of visible) {
      this.insertIndex({ documentId: row.document_id as string, version: row.version as string },
        row.status as KnowledgePassage["status"]);
    }
  }

  /** Compatibility entry point for trusted library callers installing reviewed fixtures. */
  importMarkdown(raw: string, options: { seed?: boolean } = {}) {
    const parsed = parseMarkdown(raw);
    return this.transaction(() => {
      const result = this.insertDocument(parsed, options.seed);
      if (result.imported && parsed.metadata.status === "reviewed") {
        this.activate(parsed.metadata, "reviewed");
      }
      return result;
    });
  }

  stageMarkdown(raw: string) {
    return this.stageDocuments([{ markdown: raw }])[0]!;
  }

  stageDocuments(entries: StagedDocument[]) {
    const documents = entries.map(entry => {
      const parsed = parseMarkdown(entry.markdown, entry.category);
      if (entry.expected && (entry.expected.documentId !== parsed.metadata.documentId || entry.expected.version !== parsed.metadata.version)) {
        throw new Error(`清单中的 ${entry.expected.documentId} @ ${entry.expected.version} 与资料头不一致。`);
      }
      return parsed;
    });
    return this.transaction(() => documents.map(document => this.insertDocument(document)));
  }

  private insertDocument(
    { metadata, markdown, passages }: ReturnType<typeof parseMarkdown>,
    seed = false,
  ) {
    const { documentId, version, title, source, status, kind, scope, category } = metadata;
    const skip = { documentId, version, imported: false, passageCount: passages.length };
    if (seed && this.db.prepare("SELECT 1 FROM knowledge_documents WHERE document_id = ?").get(documentId)) {
      return skip;
    }
    const existing = this.db.prepare(`
      SELECT markdown, category FROM knowledge_documents WHERE document_id = ? AND version = ?
    `).get(documentId, version);
    if (existing) {
      if (existing.markdown !== markdown) {
        throw new Error(`资料 ${documentId} 的版本 ${version} 已存在且内容不同。请使用新版本号。`);
      }
      if (category && existing.category !== category) {
        if (existing.category !== null) throw new Error(`资料 ${documentId} 的版本 ${version} 已有其他分类。`);
        this.db.prepare("UPDATE knowledge_documents SET category = ? WHERE document_id = ? AND version = ?")
          .run(category, documentId, version);
      }
      return skip;
    }

    this.db.prepare(`
      INSERT INTO knowledge_documents (document_id, version, title, source, status, kind, markdown, active, scope_json, category)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(documentId, version, title, source, status, kind ?? null, markdown, scope ? JSON.stringify(scope) : null, category ?? null);
    const insertPassage = this.db.prepare(`
      INSERT INTO knowledge_passages (document_id, version, passage_id, section, text, section_path_json, context_text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const { passageId, section, text, sectionPath, context } of passages) {
      insertPassage.run(documentId, version, passageId, section, text, JSON.stringify(sectionPath), context ?? null);
    }
    if (status === "sample") this.activate(metadata, "sample");
    return { documentId, version, imported: true, passageCount: passages.length };
  }

  publishDocuments(versions: DocumentVersion[], { restore = false }: { restore?: boolean } = {}) {
    const seen = new Set<string>();
    for (const { documentId, version } of versions) {
      if (!safeIdentifier.test(documentId) || !safeIdentifier.test(version) || seen.has(documentId)) {
        throw new Error("一批发布中的每份资料须指定一个有效版本，且资料不能重复。");
      }
      seen.add(documentId);
    }
    return this.transaction(() => {
      const read = this.db.prepare(`
        SELECT status, active, published, withdrawn FROM knowledge_documents WHERE document_id = ? AND version = ?
      `);
      const pending = versions.map(item => {
        const row = read.get(item.documentId, item.version);
        if (row?.status !== "reviewed" || row.withdrawn !== 0) {
          throw new Error(`资料 ${item.documentId} @ ${item.version} 未登记为已审核版本，或已撤回。`);
        }
        if (restore && row.published !== 1) {
          throw new Error(`资料 ${item.documentId} @ ${item.version} 尚未发布，无法恢复。`);
        }
        if (!restore && row.published === 1 && row.active !== 1) {
          throw new Error(`资料 ${item.documentId} @ ${item.version} 是历史已发布版本，请使用恢复操作。`);
        }
        return { ...item, published: row.active !== 1 };
      });
      for (const item of pending) {
        if (item.published) this.activate(item, "reviewed");
      }
      return pending;
    });
  }

  private activate({ documentId, version }: DocumentVersion, status: KnowledgePassage["status"]) {
    this.deactivateCurrent(documentId, status);
    if (status === "reviewed") this.deactivateCurrent(documentId, "sample");
    const flag = status === "reviewed" ? "active" : "sample_active";
    this.db.prepare(`
      UPDATE knowledge_documents SET ${flag} = 1${status === "reviewed" ? ", published = 1" : ""}
      WHERE document_id = ? AND version = ?
    `).run(documentId, version);
    this.insertIndex({ documentId, version }, status);
  }

  private deactivateCurrent(documentId: string, status: KnowledgePassage["status"]) {
    const flag = status === "reviewed" ? "active" : "sample_active";
    const index = indexes[status];
    this.db.prepare(`
      DELETE FROM ${index} WHERE rowid IN (
        SELECT p.row_id FROM knowledge_passages p
        JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
        WHERE d.document_id = ? AND d.${flag} = 1
      )
    `).run(documentId);
    this.db.prepare(`UPDATE knowledge_documents SET ${flag} = 0 WHERE document_id = ? AND ${flag} = 1`)
      .run(documentId);
  }

  private insertIndex({ documentId, version }: DocumentVersion, status: KnowledgePassage["status"]) {
    const index = indexes[status];
    const restricted = status === "reviewed" && this.versionHasPrivatePassages(documentId, version);
    const rows = this.db.prepare(`
      SELECT d.title, p.row_id, p.section, p.section_path_json, p.context_text, p.text
      FROM knowledge_passages p JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ? AND p.version = ?
    `).all(documentId, version);
    const insert = this.db.prepare(`
      INSERT INTO ${index} (rowid, title_terms, section_terms, passage_terms) VALUES (?, ?, ?, ?)
    `);
    for (const row of rows) {
      if (!isSearchablePassage(row.text as string)) continue;
      const headings = !restricted && typeof row.section_path_json === "string"
        ? (JSON.parse(row.section_path_json) as string[]).slice(1).join(" ")
        : row.section as string;
      insert.run(row.row_id!, tokenize(row.title as string).join(" "),
        tokenize(headings || row.section as string).join(" "),
        tokenize([row.text, restricted ? null : row.context_text].filter(Boolean).join(" ")).join(" "));
    }
  }

  private versionHasPrivatePassages(documentId: string, version: string) {
    const rules = this.db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'knowledge_passage_rules'",
    ).get();
    if (!rules) return false;
    return Boolean(this.db.prepare(`
      SELECT 1 FROM knowledge_passage_rules r
      JOIN knowledge_passages p ON p.row_id = r.passage_row_id
      WHERE p.document_id = ? AND p.version = ? AND r.visibility = 'private'
      LIMIT 1
    `).get(documentId, version));
  }

  search(query: string, conditions: SearchConditions = {}): KnowledgePassage[] {
    const match = buildMatch(query);
    const reviewed = [...this.rankedPassages(match, conditions, "reviewed", retrievalLimit)];
    return [...reviewed, ...this.rankedPassages(match, conditions, "sample", retrievalLimit - reviewed.length)];
  }

  searchSamples(query: string, conditions: SearchConditions = {}): KnowledgePassage[] {
    return [...this.rankedPassages(buildMatch(query), conditions, "sample", retrievalLimit)];
  }

  reviewedCandidates(query: string, conditions: SearchConditions, kind: KnowledgeDocumentKind | null = null) {
    return this.rankedPassages(buildMatch(query), conditions, "reviewed", -1, kind);
  }

  searchReviewed(query: string, conditions: SearchConditions, kind: KnowledgeDocumentKind | null = null) {
    return selectScopedMatches(this.reviewedCandidates(query, conditions, kind), conditions);
  }

  private *rankedPassages(
    match: string,
    conditions: SearchConditions,
    status: KnowledgePassage["status"],
    limit: number,
    kind: KnowledgeDocumentKind | null = null,
  ) {
    if (!match || limit === 0) return;
    const index = indexes[status];
    const current = status === "reviewed" ? "d.active = 1 AND d.published = 1" : "d.sample_active = 1";
    const rows = this.db.prepare(`
      SELECT ${selectedPassage}
      FROM ${index}
      JOIN knowledge_passages p ON p.row_id = ${index}.rowid
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE ${index} MATCH ? AND ${current} AND d.withdrawn = 0 AND d.status = ?
        AND (? IS NULL OR COALESCE(d.kind, 'fact') = ?)
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.campus.kind'), 'unknown') <> 'specific'
          OR EXISTS (SELECT 1 FROM json_each(d.scope_json, '$.campus.names') WHERE value = ?))
        AND (? IS NULL OR COALESCE(json_extract(d.scope_json, '$.format'), 'unknown') IN ('unknown', 'any', ?))
      ORDER BY bm25(${index}, 3.0, 2.0, 1.0), p.row_id
      LIMIT ?
    `).iterate(
      match, status, kind, kind,
      conditions.campus ?? null, conditions.campus ?? null,
      conditions.format ?? null, conditions.format ?? null, limit,
    );
    for (const row of rows) yield toPassage(row);
  }

  listPublishedDocuments() {
    const rows = this.db.prepare(`
      SELECT document_id AS documentId, version, title, kind, category, scope_json AS scopeJson
      FROM knowledge_documents
      WHERE active = 1 AND published = 1 AND withdrawn = 0 AND status = 'reviewed'
      ORDER BY category, title, document_id
    `).all();
    return rows.map(row => ({
      documentId: row.documentId as string,
      version: row.version as string,
      title: row.title as string,
      ...(typeof row.kind === "string" ? { kind: row.kind as KnowledgeDocumentKind } : {}),
      ...(typeof row.category === "string" ? { category: row.category } : {}),
      ...(typeof row.scopeJson === "string" ? { scope: decodeScope(row.scopeJson) } : {}),
    }));
  }

  readiness() {
    return {
      activeReviewedDocuments: Number(this.db.prepare(`
        SELECT count(*) AS count FROM knowledge_documents
        WHERE active = 1 AND published = 1 AND withdrawn = 0 AND status = 'reviewed'
      `).get()?.count ?? 0),
      activeReviewedPassages: Number(this.db.prepare("SELECT count(*) AS count FROM knowledge_search").get()?.count ?? 0),
    };
  }

  preview(documentId: string, version: string, passageId: string): KnowledgePassage | null {
    const row = this.db.prepare(`
      SELECT ${selectedPassage}
      FROM knowledge_passages p
      JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version
      WHERE p.document_id = ? AND p.version = ? AND p.passage_id = ? AND d.withdrawn = 0
        AND (d.status = 'sample' OR d.published = 1)
    `).get(documentId, version, passageId);
    return row ? toPassage(row) : null;
  }

  isCurrent(documentId: string, version: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM knowledge_documents WHERE document_id = ? AND version = ? AND (active = 1 OR sample_active = 1)
    `).get(documentId, version));
  }

  withdraw(documentId: string, version: string): boolean {
    return this.transaction(() => {
      const existent = this.db.prepare(`
        SELECT status FROM knowledge_documents WHERE document_id = ? AND version = ? AND withdrawn = 0
      `).get(documentId, version);
      if (!existent) return false;
      const index = indexes[existent.status as KnowledgePassage["status"]];
      this.db.prepare(`
        DELETE FROM ${index} WHERE rowid IN (
          SELECT row_id FROM knowledge_passages WHERE document_id = ? AND version = ?
        )
      `).run(documentId, version);
      this.db.prepare(`
        UPDATE knowledge_documents SET active = 0, sample_active = 0, withdrawn = 1
        WHERE document_id = ? AND version = ?
      `).run(documentId, version);
      return true;
    });
  }
}
