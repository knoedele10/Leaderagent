"""Stage 2 migration, stable source identities, and rebuilding from the ledger."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analysis_agent.brain_projection import refresh_brain
from analysis_agent.brain_store import BrainStore
from analysis_agent.brain_writer import load_knowledge_graph, write_brain_artifacts
from analysis_agent.cli import run_build
from analysis_agent.extractor import extract_cards_from_records
from analysis_agent.graph_builder import build_knowledge_graph
from analysis_agent.kb_reader import load_builtin_pilot_records
from analysis_agent.models import BrainCard, CardRelation


class BrainStoreTests(unittest.TestCase):
    def test_migration_preserves_markdown_and_identity_after_reordered_rebuild(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            records = load_builtin_pilot_records()
            cards, _ = extract_cards_from_records(records, mode="rule")
            graph = build_knowledge_graph(cards, records, "builtin_pilot")
            write_brain_artifacts(graph, root)
            manual = root / "cards" / "manual.md"
            manual.write_text("人工留档", encoding="utf-8")
            base_card = next(c for c in cards if c.id == "RULE-0001")
            with BrainStore.locked(root) as store:
                store.initialize()
                self.assertEqual(store.path, root / "state" / "brain.json")
                self.assertEqual(store.all_cards()[base_card.id].to_dict(), base_card.to_dict())
                self.assertEqual((root / "state/legacy_cards/manual.md").read_text(encoding="utf-8"), "人工留档")
                reordered, _ = extract_cards_from_records(list(reversed(records)), mode="rule")
                store.set_baseline(reordered, graph.kb_anchors, graph.source_summary)
                store.save()
                refresh_brain(store)
            restored = next(c for c in load_knowledge_graph(root).cards if c.id == base_card.id)
            self.assertEqual(restored.kb_citation_ids, base_card.kb_citation_ids)
            self.assertEqual(manual.read_text(encoding="utf-8"), "人工留档")

    def test_managed_card_and_replacement_survive_rebuild_and_missing_graph(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            options = {"db_path": root / "missing.sqlite", "out_dir": root, "mode": "rule"}
            run_build(**options)
            with BrainStore.locked(root) as store:
                old_card = next(c for c in store.all_cards().values() if c.status == "confirmed")
                new_card = BrainCard(
                    "LOCAL-001", "judgment", "人工确认原则", "先核实再答复", "已知条件不足", "先核实",
                    relations=[CardRelation("SUPERSEDES", old_card.id)],
                )
                store.put_card(new_card, source_ids=["meeting-1"])
                store.data["decisions"].append({"replaces": old_card.id, "leader_id": "L1"})
                store.save()
            (root / "graph" / "knowledge_graph.json").unlink()
            run_build(**options)
            rebuilt = {c.id: c for c in load_knowledge_graph(root).cards}
            self.assertEqual(rebuilt[new_card.id].statement, new_card.statement)
            self.assertEqual(rebuilt[old_card.id].status, "superseded")
            self.assertEqual(rebuilt[new_card.id].relations[0].relation_type, "SUPERSEDES")
            self.assertEqual(BrainStore(root).data["decisions"][0]["leader_id"], "L1")

    def test_locked_writer_rejects_a_second_writer(self):
        with TemporaryDirectory() as tmp:
            with BrainStore.locked(Path(tmp)):
                with self.assertRaisesRegex(ValueError, "busy"):
                    with BrainStore.locked(Path(tmp)):
                        self.fail("Second writer must not enter the transaction")
