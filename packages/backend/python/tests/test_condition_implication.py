"""Online delivery implies no physical campus unless evidence explicitly scopes online to a campus."""

import unittest

from analysis_agent.models import BrainCard, KnowledgeGraph
from analysis_agent.runtime_view import condition_implied, missing_local_conditions, scope_missing


def card(cid="LOCAL-1", conditions=None, decisive=None, title="线上试听预约核对流程"):
    return BrainCard(cid, "judgment", title, title, "", title,
                     conditions=conditions or {}, decisive_conditions=decisive or [])


class ConditionImplicationTest(unittest.TestCase):
    def test_online_delivery_drops_an_unscoped_campus_requirement(self):
        framework = card(conditions={}, decisive=["campus", "format"])
        self.assertTrue(condition_implied(framework, "campus", {"format": "online"}))
        self.assertEqual(scope_missing(framework, {"format": "online"}), set())
        self.assertIn("campus", scope_missing(framework, {}))
        self.assertIn("campus", scope_missing(framework, {"format": "offline"}))

    def test_evidence_that_scopes_online_to_a_concrete_campus_still_asks(self):
        scoped = card(conditions={"format": "online", "campus": ["上海徐汇校区"]},
                      decisive=["campus", "format"])
        self.assertFalse(condition_implied(scoped, "campus", {"format": "online"}))
        self.assertIn("campus", scope_missing(scoped, {"format": "online"}))

    def test_wildcard_campus_is_not_a_concrete_scope(self):
        wildcard = card(conditions={"format": "online", "campus": "any"}, decisive=["campus"])
        self.assertTrue(condition_implied(wildcard, "campus", {"format": "online"}))
        self.assertEqual(scope_missing(wildcard, {"format": "online"}), set())

    def test_aggregate_missing_conditions_uses_the_same_invariant(self):
        graph = KnowledgeGraph(nodes=[], edges=[], cards=[
            card(conditions={}, decisive=["campus", "format"]),
        ], kb_anchors={}, generated_at="", source_summary={})
        query = "线上直播课怎么预约试听"
        self.assertEqual(missing_local_conditions(graph, query, "employee", {"format": "online"}), [])
        self.assertIn("campus", missing_local_conditions(graph, query, "employee", {}))


if __name__ == "__main__":
    unittest.main()
