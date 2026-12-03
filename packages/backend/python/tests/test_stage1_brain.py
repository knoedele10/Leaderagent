"""Unit and integration tests for Stage 1 Python Analysis Agent."""

from __future__ import annotations

from pathlib import Path
import sqlite3
import tempfile
import unittest

from analysis_agent import (
    BrainCard,
    CARD_TYPES,
    CardTags,
    build_knowledge_graph,
    compute_confidence,
    detect_archetypes,
    extract_cards_from_records,
    handle_stdio_payload,
    load_builtin_pilot_records,
    load_knowledge_graph,
    query_graph,
    read_from_knowledge_sqlite,
    write_brain_artifacts,
)


class Stage1BrainTests(unittest.TestCase):
    def test_code_style_line_width_and_file_size(self) -> None:
        pkg_root = Path(__file__).resolve().parents[1]
        py_files = sorted(pkg_root.rglob("*.py"))
        self.assertTrue(len(py_files) >= 8)
        for path in py_files:
            lines = path.read_text(encoding="utf-8").splitlines()
            self.assertLess(
                len(lines),
                300,
                f"{path.name} must be under 300 lines ({len(lines)})",
            )
            for lineno, line in enumerate(lines, start=1):
                self.assertLessEqual(
                    len(line),
                    120,
                    f"{path.name}:{lineno} exceeds 120 chars ({len(line)})",
                )

    def test_confidence_and_stability_downgrade_guardrail(self) -> None:
        self.assertEqual(compute_confidence("correction"), 0.90)
        self.assertEqual(compute_confidence("chat_inference", recurrence=3), 0.55)
        self.assertEqual(compute_confidence("chat_inference", confirmed=True), 0.85)
        self.assertEqual(compute_confidence("chat_inference", counterexamples=5), 0.10)

        card = BrainCard(
            id="SELF-TEST",
            card_type="judgment",
            title="未确认原则测试",
            statement="测试语句",
            cue="测试信号",
            response="测试响应",
            tags=CardTags(stability="长期不变", visibility="public"),
            status="unconfirmed",
            confidence=0.6,
        ).validate_and_normalize()
        self.assertEqual(card.tags.stability, "相对稳定")

    def test_sqlite_reader_reads_documents_and_published_memories(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "knowledge.sqlite"
            conn = sqlite3.connect(str(db_path))
            conn.executescript(
                """
                CREATE TABLE knowledge_documents (
                  document_id TEXT NOT NULL,
                  version TEXT NOT NULL,
                  title TEXT NOT NULL,
                  source TEXT NOT NULL,
                  status TEXT NOT NULL,
                  markdown TEXT NOT NULL,
                  kind TEXT,
                  scope_json TEXT,
                  active INTEGER NOT NULL,
                  withdrawn INTEGER NOT NULL DEFAULT 0,
                  PRIMARY KEY (document_id, version)
                );
                CREATE TABLE knowledge_passages (
                  row_id INTEGER PRIMARY KEY,
                  document_id TEXT NOT NULL,
                  version TEXT NOT NULL,
                  passage_id TEXT NOT NULL,
                  section TEXT NOT NULL,
                  text TEXT NOT NULL
                );
                CREATE TABLE knowledge_memory_revisions (
                  row_id INTEGER PRIMARY KEY,
                  memory_id TEXT NOT NULL,
                  revision INTEGER NOT NULL,
                  status TEXT NOT NULL,
                  kind TEXT NOT NULL,
                  title TEXT NOT NULL,
                  conclusion TEXT NOT NULL,
                  applicability TEXT,
                  exceptions TEXT,
                  scope_json TEXT,
                  visibility TEXT NOT NULL
                );
                CREATE TABLE knowledge_memory_sources (
                  revision_id INTEGER NOT NULL,
                  source_passage_id INTEGER NOT NULL,
                  position INTEGER NOT NULL
                );
                INSERT INTO knowledge_documents VALUES
                  ('doc-trial', 'v1', '试听管理制度', '制度库', 'reviewed',
                   '# 正文', 'policy', '{"campus":{"kind":"all"}}', 1, 0),
                  ('doc-sample', 'v1', '仅样例文档', '样例', 'sample',
                   '# 样例', 'case', NULL, 1, 0);
                INSERT INTO knowledge_passages VALUES
                  (1, 'doc-trial', 'v1', 'p1', '总则', '必须先初审再教务复核。'),
                  (2, 'doc-sample', 'v1', 'p1', '样例段', '这是一条演示样例。');
                INSERT INTO knowledge_memory_revisions VALUES
                  (10, 'mem-1', 2, 'published', 'principle', '交付优先原则',
                   '先保已承诺客户。', '客户交付节点已确认', '经总监签字可微调',
                   '{"campus":{"kind":"all"}}', 'private');
                INSERT INTO knowledge_memory_sources VALUES (10, 1, 0);
                """
            )
            conn.commit()
            conn.close()

            records = read_from_knowledge_sqlite(db_path, include_samples=False)
            self.assertEqual(len(records), 2)
            self.assertEqual(records[0].citation_id, "document:doc-trial:v1:p1")
            self.assertEqual(records[1].citation_id, "memory:mem-1:2")
            self.assertEqual(records[1].visibility, "private")
            self.assertEqual(
                records[1].source_citation_ids, ["document:doc-trial:v1:p1"]
            )

    def test_extracts_all_seven_types_and_queries_guardrails(self) -> None:
        records = load_builtin_pilot_records()
        valid_ids = {r.citation_id for r in records}
        cards, ext_mode = extract_cards_from_records(records, mode="rule")
        self.assertEqual(ext_mode, "rule")

        found_types = {c.card_type for c in cards}
        self.assertEqual(found_types, set(CARD_TYPES))
        for card in cards:
            for cid in card.kb_citation_ids:
                self.assertIn(cid, valid_ids)

        graph = build_knowledge_graph(cards, records, source_mode="builtin_pilot")

        emp_res = query_graph(
            graph,
            query_text="老家长想多要两节赠课，我能先口头答应吗？",
            hops=2,
            viewer_role="employee",
        )
        self.assertEqual(emp_res["private_cards"], [])
        self.assertTrue(len(emp_res["matched_skills"]) >= 1)
        alert_types = {a["edge_type"] for a in emp_res["guardrail_alerts"]}
        self.assertIn("CONFLICTS", alert_types)
        self.assertIn("mock-case-promo-conflict-a", emp_res["kb_citation_ids"])

        admin_res = query_graph(
            graph,
            query_text="老家长想多要两节赠课，我能先口头答应吗？",
            hops=2,
            viewer_role="admin",
        )
        self.assertEqual(admin_res["private_cards"], [])
        lead_res = query_graph(graph, query_text="想多要两节赠课，我能先口头答应吗？", viewer_role="leader")
        self.assertTrue(lead_res["private_cards"])

    def test_writer_and_stdio_pipeline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "brain"
            build_res = handle_stdio_payload(
                {"action": "build", "db_path": str(Path(tmp) / "absent.sqlite"),
                 "out_dir": str(out_dir), "mode": "rule"}
            )
            self.assertTrue(build_res["ok"])
            self.assertTrue((out_dir / "INDEX.md").exists())
            self.assertTrue((out_dir / "graph" / "knowledge_graph.json").exists())

            reloaded = load_knowledge_graph(out_dir)
            self.assertTrue(len(reloaded.cards) >= 12)

            q_res = handle_stdio_payload(
                {
                    "action": "query",
                    "query": "试听课预约流程是什么？",
                    "brain_dir": str(out_dir),
                    "viewer_role": "employee",
                }
            )
            self.assertIn("mock-policy-trial-general", q_res["kb_citation_ids"])

            roundtrip = write_brain_artifacts(reloaded, out_dir)
            self.assertTrue(Path(roundtrip["index_path"]).exists())

    def test_analogical_transfer_on_unseen_questions(self) -> None:
        records = load_builtin_pilot_records()
        cards, _ = extract_cards_from_records(records, mode="rule")
        graph = build_knowledge_graph(cards, records, source_mode="builtin_pilot")

        # 1. Ordinary unseen issue (handover & friction) -> analogical + medium confidence
        q_handover = (
            "老学员刚升班换了新班主任，家长抱怨两边老师问重了同样的问题很烦，我怎么处理？"
        )
        self.assertIn("跨岗交接与信息防断层", detect_archetypes(q_handover))
        res_handover = query_graph(
            graph, query_text=q_handover, hops=2, viewer_role="employee"
        )
        self.assertEqual(res_handover["match_mode"], "analogical")
        self.assertEqual(res_handover["recommended_confidence"], "medium")
        self.assertIn("跨岗交接与信息防断层", res_handover["matched_archetypes"])
        self.assertIn("mock-policy-handover-enroll", res_handover["kb_citation_ids"])
        self.assertTrue(
            len(res_handover["transfer_guidance"]["forbidden_hallucinations"]) >= 1
        )

        # 2. High-risk unseen benefit demand (gift box / fee waiver) -> analogical + low + CONFLICTS
        q_gift = (
            "家长准备报暑期班，不要求送课了，问能不能免费送一套教辅礼盒再免掉工本费，我怎么回？"
        )
        res_gift = query_graph(
            graph, query_text=q_gift, hops=2, viewer_role="employee"
        )
        self.assertEqual(res_gift["match_mode"], "analogical")
        self.assertEqual(res_gift["recommended_confidence"], "low")
        self.assertEqual(res_gift["private_cards"], [])
        self.assertIn("合同外权益与费用让渡", res_gift["matched_archetypes"])
        self.assertIn("money", res_gift["detected_risks"])
        alert_types = {a["edge_type"] for a in res_gift["guardrail_alerts"]}
        self.assertIn("CONFLICTS", alert_types)

        # 3. Direct precedent -> direct + high confidence + exact policy citation
        q_direct = "上海徐汇校区线下试听改期需要提前多久？"
        res_direct = query_graph(
            graph, query_text=q_direct, hops=2, viewer_role="employee",
            conditions={"campus": "上海徐汇校区", "format": "offline"},
        )
        self.assertEqual(res_direct["match_mode"], "direct")
        self.assertEqual(res_direct["recommended_confidence"], "high")
        self.assertIn("mock-policy-trial-sh-offline", res_direct["kb_citation_ids"])

        # 4. Completely unrelated query -> none + low confidence
        res_none = query_graph(
            graph,
            query_text="公司楼下新开的咖啡店明天打几折？",
            hops=2,
            viewer_role="employee",
        )
        self.assertEqual(res_none["match_mode"], "none")
        self.assertEqual(res_none["recommended_confidence"], "low")


if __name__ == "__main__":
    unittest.main()
