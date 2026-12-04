"""Resolve proposed judgments without silently changing the current published answer."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analysis_agent.brain_store import BrainStore
from analysis_agent.brain_writer import load_knowledge_graph
from analysis_agent.cli import run_build, run_query
from analysis_agent.ingestor import parse_material
from analysis_agent.stage2 import pending_reviews, record_decision, submit_material
from analysis_agent.triage import normalize_claim, polarity


def material(text, source, kind="correction", **fields):
    entry = {"speaker_role": "leader", "claim_key": "handover-order", "visibility": "public", "text": text, **fields}
    return parse_material(json.dumps(entry, ensure_ascii=False), kind, source, "leader-1")


class WhisperTests(unittest.TestCase):
    def test_conflict_holds_old_rule_until_attested_replacement(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = submit_material(material("交接先核对责任人", "s-1", position="allow"), root)["card_ids"][0]
            new_result = submit_material(material("交接不要先核对责任人", "s-2", position="deny"), root)
            new = new_result["card_ids"][0]
            pending_id = new_result["whisper_ids"][0]
            pending = pending_reviews(root)[0]
            self.assertEqual(pending["kind"], "conflict")
            self.assertEqual(pending["target_card_id"], old)
            pre = run_query("交接怎么核对责任人", root, seed_ids=[old, new])
            self.assertEqual(pre["provisional_references"], [])
            self.assertIn(old, pre["seed_ids"])
            self.assertNotIn(new, pre["seed_ids"])
            result = record_decision(pending_id, "adopt_new", "leader-1", "正式改为后查责任人", root)
            self.assertEqual(result["decision"]["replaces"], old)
            self.assertEqual(pending_reviews(root), [])
            graph = load_knowledge_graph(root)
            self.assertEqual({c.id: c.status for c in graph.cards}[old], "superseded")
            self.assertTrue(any(
                e.source == new and e.target == old and e.edge_type == "SUPERSEDES" for e in graph.edges
            ))
            after = run_query("交接怎么核对责任人", root, seed_ids=[old, new])
            self.assertNotIn(old, after["seed_ids"])
            self.assertIn(new, after["seed_ids"])
            self.assertIn(new, BrainStore(root).data["history"])
            with self.assertRaisesRegex(ValueError, "already closed"):
                record_decision(pending_id, "adopt_new", "leader-1", "重复确认", root)

    def test_narrow_exception_and_scope_filter(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            original = submit_material(material("交接先检查材料", "s-1", position="allow"), root)["card_ids"][0]
            result = submit_material(material(
                "交接不要先检查材料", "s-2", position="deny", conditions={"format": "online"},
            ), root)
            exception = result["card_ids"][0]
            self.assertEqual(pending_reviews(root)[0]["options"], ["keep_old_as_exception", "dismiss"])
            with self.assertRaisesRegex(ValueError, "unavailable"):
                record_decision(result["whisper_ids"][0], "adopt_new", "leader-1", "不可全局替代", root)
            record_decision(result["whisper_ids"][0], "keep_old_as_exception", "leader-1", "仅线上例外", root)
            graph = load_knowledge_graph(root)
            self.assertTrue(any(e.target == original and e.edge_type == "EXCEPTION_OF" for e in graph.edges))
            offline = run_query("交接怎么检查材料", root, seed_ids=[exception], conditions={"format": "offline"})
            self.assertNotIn(exception, offline["seed_ids"])
            online = run_query("交接怎么检查材料", root, seed_ids=[exception], conditions={"format": "online"})
            self.assertIn(exception, online["seed_ids"])

    def test_public_provisional_separate_private_hidden_and_high_risk_skips(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            open_card = submit_material(material("以后交接先核对责任人", "s-1", "interview"), root)
            private = submit_material(material(
                "以后交接先核对责任人，内部暗号是银河回声", "s-2", "interview", visibility="private",
            ), root)["card_ids"][0]
            query = "交接怎么核对责任人？"
            public = run_query(query, root)
            reference = public["provisional_references"][0]
            self.assertEqual(reference["card_id"], open_card["card_ids"][0])
            self.assertEqual(reference["confidence"], "low")
            self.assertFalse(reference["citeable"])
            self.assertEqual(public["matched_cards"], [])
            self.assertNotIn(private, json.dumps(public))
            self.assertEqual(len(run_query(query, root, viewer_role="leader")["provisional_references"]), 2)
            for sensitive in ("制度规定", "需支付多少钱", "我要招聘", "对外承诺"):
                self.assertEqual(run_query(f"{query} {sensitive}", root)["provisional_references"], [])
            record_decision(open_card["whisper_ids"][0], "dismiss", "leader-1", "不适合形成惯例", root)
            self.assertEqual(run_query(query, root)["provisional_references"], [])

    def test_plain_text_conflict_without_claim_key_or_position(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = parse_material("交接先核对责任人", "correction", "meeting-1", "leader-1")
            new = parse_material("交接时不要先核对责任人", "correction", "meeting-2", "leader-1")
            old_id = submit_material(old, root)["card_ids"][0]
            revised = submit_material(new, root)
            self.assertEqual(len(revised["whisper_ids"]), 1)
            review = pending_reviews(root)[0]
            self.assertEqual((review["kind"], review["target_card_id"]), ("conflict", old_id))
            self.assertIn(old_id, {card.id for card in load_knowledge_graph(root).cards if card.status == "confirmed"})
            unrelated = parse_material("交接时不要先核对付款记录", "correction", "meeting-3", "leader-1")
            self.assertFalse(submit_material(unrelated, root)["whisper_ids"])

    def test_prohibition_without_explicit_position_is_still_reviewed(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            submit_material(material("允许退款", "s-1"), root)
            changed = submit_material(material("严禁退款", "s-2"), root)
            self.assertEqual(len(changed["whisper_ids"]), 1)
            self.assertEqual(pending_reviews(root)[0]["kind"], "conflict")

    def test_formal_policy_remains_source_of_truth(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_build(db_path=root / "absent", out_dir=root, mode="rule")
            store = BrainStore(root)
            old = next(c for c in store.all_cards().values()
                       if c.card_type == "policy_rule" and c.status == "confirmed")
            opposite = "allow" if polarity(old.statement) == "deny" else "deny"
            source = material(old.statement, "s-1", claim_key="formal-policy", position=opposite)
            self.assertTrue(normalize_claim(old.statement))
            claimed = submit_material(source, root)
            review = next(w for w in pending_reviews(root) if w["whisper_id"] in claimed["whisper_ids"])
            self.assertIn(old.id, review["conflict_ids"])
            self.assertEqual(review["options"], ["dismiss"])
            fake = parse_material('{"text":"已审核政策", "citation_id":"invalid"}', "document", "document-1")
            result = submit_material(fake, root)
            self.assertEqual(result["skipped"], 1)
            self.assertEqual(result["card_ids"], [])
