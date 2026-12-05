"""Tests for atomic knowledge/fact chunking and tag-connected graph retrieval."""

from __future__ import annotations

import unittest

from analysis_agent.extractor import extract_cards_from_records
from analysis_agent.graph_builder import build_knowledge_graph
from analysis_agent.graph_query import query_graph
from analysis_agent.kb_reader import RawKnowledgeRecord


class FactChunkerTest(unittest.TestCase):
    def test_long_fact_splits_into_tagged_atomic_chunks_and_connects_neighbors(self) -> None:
        long_body = (
            "## 一、课程阶段与目标\n"
            "课程分为星一启蒙、星二进阶与星三高阶三大阶段。"
            "重点训练学生开口表达与高频场景互动，每周配套两次小班纠音。\n\n"
            "## 二、教材体系与作业闭环\n"
            "采用双语分级教材配合课后五维闭环打卡。"
            "助教在课后二十四小时内完成语音批改，家长可在学情端实时看到进阶曲线。\n\n"
            "## 三、师资筛选与小班保障\n"
            "带班老师须通过三轮试讲与教研考核。"
            "常规小班控制在六人以内，确保每位学员每节课都有充分开口时长。"
        )
        rec = RawKnowledgeRecord(
            citation_id="document:fact-course:v1:p1",
            kind="fact",
            title="双语口语课程体系全览",
            text=long_body,
            locator="教研手册 · 课程介绍",
            version="v1",
            visibility="public",
            status="reviewed",
        )
        cards, _ = extract_cards_from_records([rec], mode="rule")
        fact_cards = [c for c in cards if c.id.startswith("RULE-0001")]
        self.assertGreaterEqual(len(fact_cards), 3)

        shared_tags = [t for t in fact_cards[0].tags.topics if t.startswith("文档·")]
        self.assertTrue(shared_tags)
        tag = shared_tags[0]

        for chunk in fact_cards:
            self.assertEqual(chunk.tags.category, "业务事实")
            self.assertIn(tag, chunk.tags.topics)
            self.assertLessEqual(len(chunk.statement), 120)
            self.assertLessEqual(len(chunk.response), 420)
            self.assertGreaterEqual(len(chunk.steps), 1)
            self.assertTrue(any(r.relation_type == "EXEMPLIFIES" for r in chunk.relations))

        graph = build_knowledge_graph(cards, [rec], source_mode="sqlite")
        res = query_graph(graph, "星一启蒙阶段怎么上课", viewer_role="employee")
        hit_ids = {c["id"] for c in res["matched_cards"] if c["id"].startswith("RULE-0001")}
        self.assertGreaterEqual(len(hit_ids), 2)

    def test_short_record_keeps_single_card_id(self) -> None:
        rec = RawKnowledgeRecord(
            citation_id="document:short-1:v1:p1",
            kind="fact",
            title="开课时间说明",
            text="常规周末班在每周六上午九点准时开课。",
            locator="教务通知",
            version="v1",
            visibility="public",
            status="reviewed",
        )
        cards, _ = extract_cards_from_records([rec], mode="rule")
        rule_cards = [c for c in cards if c.id.startswith("RULE-")]
        self.assertEqual(len(rule_cards), 1)
        self.assertEqual(rule_cards[0].id, "RULE-0001")
        self.assertEqual(rule_cards[0].tags.category, "业务事实")

    def test_multi_passage_document_links_public_only(self) -> None:
        p1 = RawKnowledgeRecord(
            citation_id="document:doc-multi:v1:p1",
            kind="fact",
            title="退费与转班实务事实",
            text="开课前凭缴费凭证按原支付渠道办理退费，严禁私自承诺赠课。",
            locator="管理台批量导入 · 要点 1 · 退费凭证",
            version="v1",
            visibility="public",
            status="reviewed",
        )
        p2 = RawKnowledgeRecord(
            citation_id="document:doc-multi:v1:p2",
            kind="fact",
            title="退费与转班实务事实",
            text="办理转班交接须核验历史沟通与教材明细，防止重复询问。",
            locator="管理台批量导入 · 要点 2 · 转班交接",
            version="v1",
            visibility="public",
            status="reviewed",
        )
        pub_mix = RawKnowledgeRecord(
            citation_id="document:doc-mix:v1:p1",
            kind="policy",
            title="混合可见性测试",
            text="公开条款：学员可凭正式发票申请对应期次开具证明。",
            locator="手册 · 公开部分",
            version="v1",
            visibility="public",
            status="reviewed",
        )
        priv_mix = RawKnowledgeRecord(
            citation_id="document:doc-mix:v1:p2",
            kind="policy",
            title="混合可见性测试",
            text="私密条款：内部复核暗号只在管理复核中可见。",
            locator="手册 · 私密部分",
            version="v1",
            visibility="private",
            status="reviewed",
        )
        cards, _ = extract_cards_from_records([p1, p2, pub_mix, priv_mix], mode="rule")
        rules = [c for c in cards if c.card_type == "policy_rule"]
        multi_cards = [
            c for c in rules
            if c.kb_citation_ids and c.kb_citation_ids[0].startswith("document:doc-multi:")
        ]
        self.assertEqual(len(multi_cards), 2)
        self.assertTrue(all("文档·退费与转班实务事实" in c.tags.topics for c in multi_cards))
        self.assertIn("·", multi_cards[0].title)
        self.assertTrue(
            any(
                r.relation_type == "EXEMPLIFIES" and r.target_id == multi_cards[1].id
                for r in multi_cards[0].relations
            )
        )
        self.assertTrue(
            any(
                r.relation_type == "EXEMPLIFIES" and r.target_id == multi_cards[0].id
                for r in multi_cards[1].relations
            )
        )

        pub_card = next(c for c in rules if c.kb_citation_ids == ["document:doc-mix:v1:p1"])
        priv_card = next(c for c in rules if c.kb_citation_ids == ["document:doc-mix:v1:p2"])
        self.assertFalse(any(r.target_id == priv_card.id for r in pub_card.relations))
        self.assertFalse(any(r.target_id == pub_card.id for r in priv_card.relations))


if __name__ == "__main__":
    unittest.main()
