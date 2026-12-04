"""Read records from @leader/knowledge SQLite, JSON snapshot, or pilot seed."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
from pathlib import Path
import sqlite3
from typing import Any


@dataclass
class RawKnowledgeRecord:
    citation_id: str
    kind: str  # policy | fact | case | judgment
    title: str
    text: str
    locator: str
    version: str
    visibility: str = "public"
    scope: dict[str, Any] = field(default_factory=dict)
    status: str = "reviewed"
    applicability: str = ""
    exceptions: str = ""
    source_citation_ids: list[str] = field(default_factory=list)
    category: str = ""
    context: str = ""
    rule: dict[str, Any] = field(default_factory=dict)

    def to_anchor_dict(self) -> dict[str, Any]:
        anchor = {
            "citation_id": self.citation_id,
            "kind": self.kind,
            "title": self.title,
            "locator": self.locator,
            "version": self.version,
            "visibility": self.visibility,
            "scope": self.scope,
            "status": self.status,
            "text": self.text,
        }
        if self.category:
            anchor["category"] = self.category
        if self.context:
            anchor["context"] = self.context
        if self.rule:
            anchor["rule"] = self.rule
        return anchor


def _safe_json(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _doc_locator(row: sqlite3.Row, has_path: bool) -> str:
    section = str(row["section"])
    if has_path and row["section_path_json"]:
        try:
            path = json.loads(str(row["section_path_json"]))
            if isinstance(path, list) and len(path) > 1:
                section = " / ".join(str(x) for x in path[1:] if str(x).strip()) or section
        except Exception:
            pass
    return f"{row['source']} · {section}"


def _read_documents(
    conn: sqlite3.Connection,
    include_samples: bool,
    tables: set[str],
) -> list[RawKnowledgeRecord]:
    doc_cols = {r["name"] for r in conn.execute("PRAGMA table_info(knowledge_documents)").fetchall()}
    pas_cols = {r["name"] for r in conn.execute("PRAGMA table_info(knowledge_passages)").fetchall()}
    has_kind = "kind" in doc_cols
    has_withdrawn = "withdrawn" in doc_cols
    has_scope = "scope_json" in doc_cols
    has_published = "published" in doc_cols
    has_category = "category" in doc_cols
    has_context = "context_text" in pas_cols
    has_path = "section_path_json" in pas_cols
    has_rules = "knowledge_passage_rules" in tables

    priv_docs: set[tuple[str, str]] = set()
    if has_rules:
        priv_sql = (
            "SELECT DISTINCT p.document_id, p.version FROM knowledge_passage_rules r "
            "JOIN knowledge_passages p ON p.row_id = r.passage_row_id WHERE r.visibility = 'private'"
        )
        priv_docs = {(str(r["document_id"]), str(r["version"])) for r in conn.execute(priv_sql).fetchall()}

    cols = [
        "d.document_id", "d.version", "d.title", "d.source", "d.status", "p.passage_id", "p.section", "p.text",
        "d.kind AS doc_kind" if has_kind else "'fact' AS doc_kind",
        "d.scope_json AS scope_json" if has_scope else "NULL AS scope_json",
        "d.category AS doc_category" if has_category else "NULL AS doc_category",
        "p.context_text AS context_text" if has_context else "NULL AS context_text",
        "p.section_path_json AS section_path_json" if has_path else "NULL AS section_path_json",
        "r.visibility AS rule_vis" if has_rules else "'public' AS rule_vis",
        "r.rule_json AS rule_json" if has_rules else "NULL AS rule_json",
    ]
    where = ["d.active = 1"]
    if has_withdrawn:
        where.append("d.withdrawn = 0")
    if has_published:
        where.append("d.published = 1")
    if not include_samples:
        where.append("d.status = 'reviewed'")

    join_rule = "LEFT JOIN knowledge_passage_rules r ON r.passage_row_id = p.row_id " if has_rules else ""
    sql = (
        f"SELECT {', '.join(cols)} FROM knowledge_passages p "
        "JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version "
        f"{join_rule}WHERE {' AND '.join(where)} ORDER BY p.row_id ASC"
    )
    items: list[RawKnowledgeRecord] = []
    for row in conn.execute(sql).fetchall():
        doc_id, version, passage_id = str(row["document_id"]), str(row["version"]), str(row["passage_id"])
        cite_id = f"document:{doc_id}:{version}:{passage_id}" if has_kind else f"{doc_id}@{version}#{passage_id}"
        vis = "private" if has_rules and row["rule_vis"] == "private" else "public"
        raw_ctx = str(row["context_text"] or "").strip() if has_context else ""
        ctx = "" if (doc_id, version) in priv_docs and vis == "public" else raw_ctx
        items.append(
            RawKnowledgeRecord(
                citation_id=cite_id,
                kind=str(row["doc_kind"] or "fact"),
                title=str(row["title"]),
                text=str(row["text"]),
                locator=_doc_locator(row, has_path),
                version=version,
                visibility=vis,
                scope=_safe_json(row["scope_json"]),
                status=str(row["status"]),
                category=str(row["doc_category"] or "").strip() if has_category else "",
                context=ctx,
                rule=_safe_json(row["rule_json"]) if has_rules else {},
            )
        )
    return items


def _read_memories(
    conn: sqlite3.Connection,
    tables: set[str],
) -> list[RawKnowledgeRecord]:
    sql = (
        "SELECT row_id, memory_id, revision, kind, title, conclusion, "
        "applicability, exceptions, scope_json, visibility "
        "FROM knowledge_memory_revisions "
        "WHERE status = 'published' ORDER BY row_id ASC"
    )
    doc_cols = {r["name"] for r in conn.execute("PRAGMA table_info(knowledge_documents)")}
    withdrawn = "d.withdrawn" if "withdrawn" in doc_cols else "0"
    published = "d.published" if "published" in doc_cols else "1"
    kind_column = "d.kind" if "kind" in doc_cols else "'fact'"
    src_sql = (
        "SELECT p.document_id, p.version, p.passage_id, d.status, d.active, "
        f"{withdrawn} AS withdrawn, {published} AS published, {kind_column} AS kind "
        "FROM knowledge_memory_sources s "
        "LEFT JOIN knowledge_passages p ON p.row_id = s.source_passage_id "
        "LEFT JOIN knowledge_documents d ON d.document_id = p.document_id AND d.version = p.version "
        "WHERE s.revision_id = ? ORDER BY s.position ASC"
    )
    items: list[RawKnowledgeRecord] = []
    for row in conn.execute(sql).fetchall():
        mem_id = str(row["memory_id"])
        rev = int(row["revision"])
        mem_kind = str(row["kind"])
        mapped_kind = "judgment" if mem_kind == "principle" else "case"

        source_ids: list[str] = []
        if {"knowledge_memory_sources", "knowledge_documents", "knowledge_passages"} <= tables:
            sources = conn.execute(src_sql, (row["row_id"],)).fetchall()
            if not sources or any(
                s["status"] != "reviewed"
                or s["withdrawn"]
                or not s["published"]
                or (s["kind"] == "policy" and not s["active"])
                for s in sources
            ):
                continue
            for s in sources:
                if s["active"]:
                    source_ids.append(f"document:{s['document_id']}:{s['version']}:{s['passage_id']}")

        app_note = str(row["applicability"] or "").strip()
        exc_note = str(row["exceptions"] or "").strip()
        parts = [str(row["conclusion"])]
        if app_note:
            parts.append(f"适用条件：{app_note}")
        if exc_note:
            parts.append(f"例外：{exc_note}")

        locator = "共享经验 · 原则" if mem_kind == "principle" else "共享经验 · 案例"
        items.append(
            RawKnowledgeRecord(
                citation_id=f"memory:{mem_id}:{rev}",
                kind=mapped_kind,
                title=str(row["title"]),
                text="\n".join(parts),
                locator=locator,
                version=str(rev),
                visibility=str(row["visibility"]),
                scope=_safe_json(row["scope_json"]),
                status="reviewed",
                applicability=app_note,
                exceptions=exc_note,
                source_citation_ids=source_ids,
            )
        )
    return items


def read_from_knowledge_sqlite(
    db_path: Path,
    include_samples: bool = False,
) -> list[RawKnowledgeRecord]:
    """Read active documents and published shared memories safely."""
    if not db_path.exists() or db_path.stat().st_size == 0:
        return []

    conn = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("BEGIN")  # Use one snapshot for documents, rules, and shared memories.
        rows = conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        ).fetchall()
        tables = {str(r["name"]) for r in rows}
        records: list[RawKnowledgeRecord] = []
        if "knowledge_documents" in tables and "knowledge_passages" in tables:
            records.extend(_read_documents(conn, include_samples, tables))
        if "knowledge_memory_revisions" in tables:
            records.extend(_read_memories(conn, tables))
        return records
    finally:
        conn.close()


def load_from_json_file(json_path: Path) -> list[RawKnowledgeRecord]:
    data = json.loads(json_path.read_text(encoding="utf-8"))
    items = data if isinstance(data, list) else data.get("records", [])
    records: list[RawKnowledgeRecord] = []
    for item in items:
        records.append(
            RawKnowledgeRecord(
                citation_id=str(item["citation_id"]),
                kind=str(item.get("kind", "fact")),
                title=str(item["title"]),
                text=str(item["text"]),
                locator=str(item.get("locator", "")),
                version=str(item.get("version", "1")),
                visibility=str(item.get("visibility", "public")),
                scope=dict(item.get("scope", {})),
                status=str(item.get("status", "reviewed")),
                applicability=str(item.get("applicability", "")),
                exceptions=str(item.get("exceptions", "")),
                source_citation_ids=list(item.get("source_citation_ids", [])),
                category=str(item.get("category", "")),
                context=str(item.get("context", "")),
                rule=dict(item.get("rule", {})),
            )
        )
    return records


def load_builtin_pilot_records() -> list[RawKnowledgeRecord]:
    return load_from_json_file(Path(__file__).with_name("pilot_seed.json"))


def load_kb_records(
    db_path: Path | None = None,
    json_path: Path | None = None,
    include_samples: bool = False,
    fallback_to_pilot: bool = True,
) -> tuple[list[RawKnowledgeRecord], str]:
    if json_path is not None:
        return load_from_json_file(json_path), "json"

    if db_path is not None:
        records = read_from_knowledge_sqlite(db_path, include_samples=include_samples)
        if records or not fallback_to_pilot:
            return records, "knowledge_sqlite"

    return load_builtin_pilot_records(), "builtin_pilot"
