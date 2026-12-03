"""Tests adapting Python AnalysisAgent to new @leader/knowledge passage rules and context."""

from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from analysis_agent.cli import run_build, run_query
from analysis_agent.kb_reader import read_from_knowledge_sqlite


def _create_kb(db_path: Path, docs: list[dict], rules: list[dict]) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE knowledge_documents (
                document_id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL,
                source TEXT NOT NULL, status TEXT NOT NULL, markdown TEXT NOT NULL,
                kind TEXT, scope_json TEXT, category TEXT,
                active INTEGER NOT NULL, sample_active INTEGER NOT NULL DEFAULT 0,
                published INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (document_id, version)
            );
            CREATE TABLE knowledge_passages (
                row_id INTEGER PRIMARY KEY, document_id TEXT NOT NULL, version TEXT NOT NULL,
                passage_id TEXT NOT NULL, section TEXT NOT NULL, text TEXT NOT NULL,
                section_path_json TEXT, context_text TEXT
            );
            CREATE TABLE knowledge_passage_rules (
                passage_row_id INTEGER PRIMARY KEY, scenario TEXT NOT NULL, task TEXT,
                visibility TEXT NOT NULL, rule_json TEXT NOT NULL
            );
            """
        )
        for doc in docs:
            conn.execute(
                "INSERT INTO knowledge_documents VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?)",
                (
                    doc["id"], doc["ver"], doc["title"], doc["source"], "reviewed",
                    doc.get("kind", "policy"), json.dumps(doc.get("scope")) if doc.get("scope") else None,
                    doc.get("category"), doc.get("active", 1), doc.get("published", 1), doc.get("withdrawn", 0),
                ),
            )
            for idx, pas in enumerate(doc["passages"], start=1):
                cur = conn.execute(
                    "INSERT INTO knowledge_passages (document_id, version, passage_id, section, text, "
                    "section_path_json, context_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        doc["id"], doc["ver"], f"p{idx}", pas["section"], pas["text"],
                        json.dumps(pas.get("path", [doc["title"], pas["section"]])), pas.get("context"),
                    ),
                )
                pas["row_id"] = cur.lastrowid
        for rule in rules:
            conn.execute(
                "INSERT INTO knowledge_passage_rules VALUES (?, ?, ?, ?, ?)",
                (rule["row_id"], rule["scenario"], rule.get("task"), rule.get("visibility", "public"),
                 json.dumps(rule["json"], ensure_ascii=False)),
            )
        conn.commit()
    finally:
        conn.close()


class KbArchitectureRulesTests(unittest.TestCase):
    def test_private_passage_rule_and_refund_stage_exclusions_and_conflicts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path, brain_dir = root / "knowledge.sqlite", root / "brain"
            docs = [
                {
                    "id": "refund-rules", "ver": "1", "title": "退费标准", "source": "制度手册",
                    "category": "办理规范与异常处理",
                    "passages": [
                        {"section": "开课前", "text": "未开课退费需提交缴费凭证并按原路全额退回。",
                         "context": "适用范围：常规班退费"},
                        {"section": "开课后", "text": "已开课退费按已消课时比例折算扣除后办理。",
                         "context": "适用范围：常规班退费"},
                        {"section": "内部底线", "text": "恶意退费纠纷须走内部雪豹法务复核。",
                         "context": "适用范围：内部督导复核"},
                    ],
                },
                {
                    "id": "invoice-rules", "ver": "1", "title": "发票办理", "source": "财务规范",
                    "category": "办理规范与异常处理",
                    "passages": [
                        {"section": "口径A", "text": "线下课程统一开具电子普票。"},
                        {"section": "口径B", "text": "线下课程也可申请纸质专票。"},
                    ],
                },
            ]
            rules_factory = [
                (p["section"], {
                    "开课前": ("refund", "amount", "public", {
                        "citationId": "document:refund-rules:1:p1", "scenario": "refund", "task": "amount",
                        "appliesWhen": {"refundStage": ["before_start"]},
                        "exclusions": [{"learnerGroup": ["协议特批"]}],
                        "decision": {"key": "amount", "outcome": "full_refund"}, "visibility": "public",
                    }),
                    "开课后": ("refund", "amount", "public", {
                        "citationId": "document:refund-rules:1:p2", "scenario": "refund", "task": "amount",
                        "appliesWhen": {"refundStage": ["after_start"]},
                        "exclusions": [{"learnerGroup": ["协议特批"]}],
                        "decision": {"key": "amount", "outcome": "prorated_refund"}, "visibility": "public",
                    }),
                    "内部底线": ("refund", "escalation", "private", {
                        "citationId": "document:refund-rules:1:p3", "scenario": "refund", "task": "escalation",
                        "visibility": "private",
                    }),
                    "口径A": ("invoice", "type", "public", {
                        "citationId": "document:invoice-rules:1:p1", "scenario": "invoice", "task": "type",
                        "decision": {"key": "type", "outcome": "electronic"}, "visibility": "public",
                    }),
                    "口径B": ("invoice", "type", "public", {
                        "citationId": "document:invoice-rules:1:p2", "scenario": "invoice", "task": "type",
                        "decision": {"key": "type", "outcome": "paper_special"}, "visibility": "public",
                    }),
                }[p["section"]])
                for d in docs for p in d["passages"]
            ]
            _create_kb(db_path, docs, [])
            conn = sqlite3.connect(db_path)
            try:
                rows = conn.execute("SELECT row_id, section FROM knowledge_passages ORDER BY row_id").fetchall()
                spec = dict(rules_factory)
                for row_id, section in rows:
                    sc, tk, vis, payload = spec[section]
                    conn.execute("INSERT INTO knowledge_passage_rules VALUES (?, ?, ?, ?, ?)",
                                 (row_id, sc, tk, vis, json.dumps(payload, ensure_ascii=False)))
                conn.commit()
            finally:
                conn.close()

            records = read_from_knowledge_sqlite(db_path)
            by_id = {r.citation_id: r for r in records}
            self.assertEqual(by_id["document:refund-rules:1:p3"].visibility, "private")
            self.assertEqual(by_id["document:refund-rules:1:p1"].context, "")
            self.assertEqual(by_id["document:refund-rules:1:p1"].category, "办理规范与异常处理")

            built = run_build(db_path=db_path, out_dir=brain_dir, mode="rule", fallback_to_pilot=False)
            self.assertTrue(built["ok"])

            # Mutually exclusive before_start vs after_start must NOT create CONFLICTS; public sibling strips private.
            missing = run_query("退费怎么扣费？", brain_dir=brain_dir, viewer_role="employee")
            self.assertIn("refundStage", missing["missing_conditions"])
            self.assertFalse(missing["private_cards"])
            self.assertNotIn("雪豹", json.dumps(missing, ensure_ascii=False))

            after = run_query(
                "退费怎么扣费？", brain_dir=brain_dir, viewer_role="employee",
                conditions={"refundStage": "after_start", "learnerGroup": "普通学员"},
            )
            self.assertEqual(after["match_mode"], "direct")
            self.assertFalse(any(a["edge_type"] == "CONFLICTS" for a in after["guardrail_alerts"]))
            self.assertEqual(after["kb_citation_ids"], ["document:refund-rules:1:p2"])

            excluded = run_query(
                "退费怎么扣费？", brain_dir=brain_dir, viewer_role="employee",
                conditions={"refundStage": "after_start", "learnerGroup": "协议特批"},
            )
            self.assertNotIn("document:refund-rules:1:p2", excluded["kb_citation_ids"])

            # Overlapping structured decision conflict -> CONFLICTS edge + low confidence.
            conflict = run_query("线下课程发票怎么开？", brain_dir=brain_dir, viewer_role="employee")
            self.assertTrue(any(a["edge_type"] == "CONFLICTS" for a in conflict["guardrail_alerts"]))
            self.assertEqual(conflict["recommended_confidence"], "low")


if __name__ == "__main__":
    unittest.main()
