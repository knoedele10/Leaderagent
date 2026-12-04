"""Threshold, ordering, hop and role regression tests with deterministic unit vectors."""

from math import sqrt
import json
import unittest

from analysis_agent.graph_builder import build_knowledge_graph
from analysis_agent.graph_query import query_graph
from analysis_agent.kb_reader import RawKnowledgeRecord
from analysis_agent.models import BrainCard, CardRelation, CardTags


def vector(cosine):
    return [cosine, sqrt(1 - cosine ** 2)]


def card(cid, title="澄清早期欠账", kind="case_summary", **kwargs):
    return BrainCard(cid, kind, title, title, "", title, **kwargs)


class GraphScoringTest(unittest.TestCase):
    def test_pure_semantic_threshold_preserves_cosine_without_promoting_to_direct(self):
        case = card("CASE-1")
        graph = build_knowledge_graph([case], [], "fixture")
        for cosine, expected in ((.53999, "none"), (.54, "analogical"), (.56, "analogical"), (.95, "analogical")):
            found = query_graph(graph, "修整拱桥", query_vector=[1, 0], card_vectors={case.id: vector(cosine)})
            self.assertEqual(found["match_mode"], expected)
            if expected == "analogical":
                score = found["matched_cards"][0]["match_score"]
                self.assertEqual(score["cosine"], cosine)
                self.assertEqual((score["literal"], score["archetype"], score["hop"]), (0, 0, 0))
                self.assertGreaterEqual(score["semantic"], 2.2)

    def test_direct_requires_scored_evidence_and_two_literal_points_on_vector_path(self):
        case = card("CASE-1", "budget form")
        graph = build_knowledge_graph([case], [], "fixture")
        for cosine, expected in ((.819, "analogical"), (.82, "direct")):
            found = query_graph(graph, "budget", query_vector=[1, 0], card_vectors={case.id: vector(cosine)})
            self.assertEqual(found["match_mode"], expected)
            self.assertEqual(found["recommended_confidence"], "medium")
        self.assertEqual(query_graph(graph, "unrelated", seed_ids=[case.id])["direct_seed_ids"], [])

    def test_scoped_case_anchor_is_scene_context_in_analogy_not_direct_authority(self):
        ref = RawKnowledgeRecord("document:case:v1:p1", "case", "交接归档", "内容", "原案", "v1",
                                 scope={"campus": {"kind": "specific", "names": ["徐汇校区"]}})
        case = card("CASE-11", conditions={"campus": ["徐汇校区"]}, decisive_conditions=["campus"],
                    kb_citation_ids=[ref.citation_id])
        graph = build_knowledge_graph([case], [ref], "scope-fixture")
        result = query_graph(graph, "修整拱桥", query_vector=[1, 0], card_vectors={case.id: vector(.62)},
                             conditions={"campus": "武汉校区"})
        self.assertEqual(result["match_mode"], "analogical")
        self.assertEqual(result["matched_cards"][0]["case_context_conditions"], ["campus"])
        self.assertFalse(result["missing_conditions"])
        self.assertFalse(result["direct_seed_ids"])

    def test_mother_does_not_override_scoped_case_compatibility(self):
        ref = RawKnowledgeRecord("document:case:v1:p1", "case", "交接归档", "内容", "原案", "v1",
                                 scope={"campus": {"kind": "specific", "names": ["徐汇校区"]}})
        case = card("CASE-11", conditions={"campus": ["徐汇校区"]}, decisive_conditions=["campus"],
                    kb_citation_ids=[ref.citation_id])
        mother = card("SELF-ARCH-02", kind="judgment")
        graph = build_knowledge_graph([mother, case], [ref], "fixture")
        result = query_graph(graph, "修整拱桥", query_vector=[1, 0],
                             card_vectors={case.id: vector(.62)},
                             conditions={"campus": "武汉校区"})
        self.assertEqual(result["transfer_guidance"]["transferable_principles"][0]["card_id"], case.id)

    def test_semantic_seed_inherits_risk_and_cannot_bypass_scope(self):
        case = card("CASE-1", conditions={"campus": ["星河校区"]}, decisive_conditions=["campus"],
                    tags=CardTags(risks=["money"]))
        graph = build_knowledge_graph([case], [], "fixture")
        options = {"query_vector": [1, 0], "card_vectors": {case.id: vector(.58)}}
        missing = query_graph(graph, "修整拱桥", **options)
        self.assertEqual(missing["missing_conditions"], ["campus"])
        self.assertFalse(missing["matched_cards"])
        mismatch = query_graph(graph, "修整拱桥", **options, conditions={"campus": "山河校区"})
        self.assertFalse(mismatch["missing_conditions"])
        self.assertEqual(mismatch["match_mode"], "none")
        found = query_graph(graph, "修整拱桥", **options, conditions={"campus": "星河校区"})
        self.assertEqual(found["match_mode"], "analogical")
        self.assertEqual(found["recommended_confidence"], "low")
        self.assertIn("money", found["detected_risks"])
        self.assertEqual(found["transfer_guidance"]["transferable_principles"][0]["card_id"], case.id)

    def test_nearby_money_rule_does_not_raise_risk_for_a_usable_mother(self):
        mother = card("SELF-ARCH-02", kind="judgment")
        rule = card("RULE-5", kind="policy_rule", tags=CardTags(risks=["money", "irreversible"]))
        options = {"query_vector": [1, 0], "card_vectors": {mother.id: vector(.653), rule.id: vector(.588)}}
        with_mother = query_graph(build_knowledge_graph([mother, rule], [], "fixture"), "修整拱桥", **options)
        self.assertIn(rule.id, with_mother["seed_ids"])
        self.assertEqual(with_mother["query_risks"], [])
        self.assertEqual(with_mother["detected_risks"], [])
        self.assertEqual(with_mother["recommended_confidence"], "medium")
        without = query_graph(build_knowledge_graph([rule], [], "fixture"), "修整拱桥", **options)
        self.assertEqual(without["detected_risks"], ["money", "irreversible"])
        self.assertEqual(without["recommended_confidence"], "low")

    def test_top_four_stable_order_neighbors_and_no_private_ids_for_public_roles(self):
        choice = card("CASE-2", relations=[CardRelation("EXEMPLIFIES", "MOTHER")])
        cards = [card("MOTHER", kind="judgment"), choice, *[card(f"CASE-{i}") for i in (1, 3, 4, 5)]]
        hidden = card("PRIVATE-ONLY", tags=CardTags(visibility="private"))
        graph = build_knowledge_graph([*cards, hidden], [], "fixture")
        scores = {c.id: vector(.65) for c in cards if c.id != "MOTHER"}
        scores[hidden.id] = vector(.99)
        for role in ("employee", "admin"):
            result = query_graph(graph, "修整拱桥", viewer_role=role, query_vector=[1, 0], card_vectors=scores)
            self.assertEqual(result["seed_ids"], ["CASE-1", "CASE-2", "CASE-3", "CASE-4"])
            tail = result["matched_cards"][-1]
            self.assertEqual(tail["id"], "MOTHER")
            self.assertEqual(tail["match_score"]["hop"], 1)
            self.assertIsNone(tail["match_score"]["cosine"])
            self.assertNotIn(hidden.id, json.dumps(result))

    def test_archetype_only_fw_suppresses_spurious_missing_conditions(self):
        fw = card(
            "FW-0001", "试听预约与改期两步核验框架", kind="framework",
            decisive_conditions=["campus", "format"],
            tags=CardTags(topics=["试听预约", "改期管理"], scenes=["试听预约与改期"],
                          archetypes=["多条件门禁与分场景执行核验"]),
        )
        graph = build_knowledge_graph([fw], [], "fixture")
        leave = query_graph(graph, "孩子突然发烧去医院急诊了，能按特殊请假顺延或者补课吗？")
        self.assertEqual(leave["missing_conditions"], [])
        trial = query_graph(graph, "试听预约怎么改期？")
        self.assertEqual(trial["missing_conditions"], ["campus", "format"])

        direct_rule = card("RULE-0004", "口语打卡氛围", kind="policy_rule", aliases=["口语打卡"],
                           tags=CardTags(topics=["口语打卡"]))
        sec_case = card("CASE-0030", "口语打卡线上案例", kind="case_summary",
                        decisive_conditions=["format"], tags=CardTags(topics=["口语打卡"]))
        direct_res = query_graph(build_knowledge_graph([direct_rule, sec_case], [], "fixture"), "口语打卡")
        self.assertEqual(direct_res["direct_seed_ids"], ["RULE-0004"])
        self.assertEqual(direct_res["missing_conditions"], [])
