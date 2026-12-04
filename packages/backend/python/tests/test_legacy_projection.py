"""Stage 1 migration restores public synthesis without exposing old drafts."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analysis_agent.brain_store import BrainStore
from analysis_agent.brain_writer import load_knowledge_graph, write_brain_artifacts
from analysis_agent.cli import run_query
from analysis_agent.extractor import extract_cards_from_records
from analysis_agent.graph_builder import build_knowledge_graph
from analysis_agent.ingestor import parse_material
from analysis_agent.kb_reader import load_builtin_pilot_records
from analysis_agent.stage2 import compile_existing, record_decision, submit_material


class LegacyProjectionTests(unittest.TestCase):
    def test_confirmed_public_local_card_becomes_a_skill_member(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            records = load_builtin_pilot_records()
            cards, _ = extract_cards_from_records(records, mode="rule")
            graph = build_knowledge_graph(cards, records, "builtin_pilot")
            write_brain_artifacts(graph, root)
            before = {c.id for c in graph.cards if c.card_type == "skill" and "顾问交接与签约核对" in c.tags.scenes}
            raw = '{"text":"以后交接先确认轮值负责人","visibility":"public"}'
            pending = submit_material(parse_material(raw, "interview", "meeting-1", "leader-1"), root)
            cid = pending["card_ids"][0]
            self.assertFalse(any(e.target == cid for e in load_knowledge_graph(root).edges))
            record_decision(pending["whisper_ids"][0], "adopt_new", "leader-1", "确认交接新做法", root)
            graph = load_knowledge_graph(root)
            self.assertTrue(any(e.source in before and e.target == cid and e.edge_type == "ORCHESTRATES"
                                for e in graph.edges))
            private = submit_material(parse_material("交接先核对内部清单", "correction", "meeting-2", "leader-1"), root)
            self.assertFalse(any(e.source in before and e.target in private["card_ids"]
                                 for e in load_knowledge_graph(root).edges))

    def test_legacy_mixed_synthesis_is_recreated_from_public_cards(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            records = load_builtin_pilot_records()
            cards, _ = extract_cards_from_records(records, mode="rule")
            secret = "私密原版母原则不应泄漏"
            for card in cards:
                if card.id.startswith("SELF-ARCH-") or card.card_type in ("framework", "skill", "style"):
                    card.statement = secret
            graph = build_knowledge_graph(cards, records, "builtin_pilot", extractor_mode="ollama_llm")
            write_brain_artifacts(graph, root)
            compile_existing(root)
            result = run_query("升班换新班主任，家长抱怨两边重复问问题怎么办？", root)
            self.assertEqual(result["match_mode"], "analogical")
            self.assertTrue(result["matched_skills"])
            self.assertTrue(any(card["id"].startswith("SELF-ARCH-") for card in result["matched_cards"]))
            prompt = (root / "prompts/employee_system_prompt.md").read_text(encoding="utf-8")
            self.assertIn("SELF-ARCH-", prompt)
            self.assertNotIn(secret, prompt + str(result))
            self.assertIn(secret, BrainStore(root).path.read_text(encoding="utf-8"))
