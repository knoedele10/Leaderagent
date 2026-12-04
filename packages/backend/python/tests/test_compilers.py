"""Compiled prompt/SOP snapshots must not include unapproved or private evidence in public views."""

from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from analysis_agent.brain_projection import refresh_brain
from analysis_agent.brain_store import BrainStore
from analysis_agent.cli import run_build, run_query
from analysis_agent.ingestor import parse_material
from analysis_agent.stage2 import compile_existing, record_decision, submit_material


class CompilerTests(unittest.TestCase):
    def test_compile_only_active_confirmed_cards_and_public_reviewed_citations(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_build(db_path=root / "missing.sqlite", out_dir=root, mode="rule")
            private = submit_material(parse_material("交接先看天鹅湖专用记录", "correction", "p-1", "leader-1"), root)
            public_json = json.dumps({"text": "以后交接用海盐新清单", "visibility": "public"}, ensure_ascii=False)
            public = submit_material(parse_material(public_json, "interview", "p-2", "leader-1"), root)
            pub = root / "prompts" / "employee_system_prompt.md"
            internal = root / "prompts" / "leader_system_prompt.md"
            public_before = pub.read_text(encoding="utf-8")
            self.assertNotIn("海盐新清单", public_before)
            self.assertNotIn("天鹅湖专用记录", public_before)
            self.assertIn("天鹅湖专用记录", internal.read_text(encoding="utf-8"))
            private_id = private["card_ids"][0]
            self.assertNotIn(private_id, json.dumps(run_query("交接", root, seed_ids=[private_id])))
            record_decision(public["whisper_ids"][0], "adopt_new", "leader-1", "团队统一用新版", root)
            self.assertIn("海盐新清单", pub.read_text(encoding="utf-8"))
            skills = [p.read_text(encoding="utf-8") for p in (root / "skills").glob("SKILL-*.md")]
            self.assertTrue(skills)
            self.assertTrue(all("三档应答" in skill and "最多 5 轮" in skill for skill in skills))
            combined = "\n".join(skills)
            self.assertIn("海盐新清单", combined)
            self.assertNotIn("天鹅湖专用记录", combined)
            self.assertNotIn(private_id, combined)
            self.assertIn("mock-policy-trial-general", combined)
            manifest = json.loads((root / "prompts/prompt_manifest.json").read_text(encoding="utf-8"))
            self.assertNotIn(private_id, manifest["used_card_ids"]["employee"])
            for relative, sha in manifest["artifacts"].items():
                self.assertEqual(sha256((root / relative).read_bytes()).hexdigest(), sha)
            self.assertEqual(compile_existing(root)["compiled"]["version"], manifest["version"])
            self.assertTrue(BrainStore(root).path.exists())

    def test_source_visibility_and_withdrawal_restrict_existing_card(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with BrainStore.locked(root) as store:
                store.initialize()
                store.data["anchors"]["doc-1"] = {
                    "citation_id": "doc-1", "kind": "fact", "title": "工单留档", "text": "说明",
                    "locator": "一", "version": "1", "status": "reviewed", "visibility": "public",
                }
                store.save()
            raw = json.dumps({"text": "交接先查看雪豹保密记录", "citation_id": "doc-1", "visibility": "public"})
            result = submit_material(parse_material(raw, "correction", "m-1", "l-1"), root)
            cid = result["card_ids"][0]
            public_prompt = root / "prompts/employee_system_prompt.md"
            self.assertIn(cid, public_prompt.read_text(encoding="utf-8"))
            with BrainStore.locked(root) as store:
                store.data["anchors"]["doc-1"]["visibility"] = "private"
                store.save()
                refresh_brain(store)
            self.assertNotIn(cid, public_prompt.read_text(encoding="utf-8"))
            self.assertNotIn(cid, json.dumps(run_query("交接查记录", root, seed_ids=[cid])))
            self.assertIn(cid, json.dumps(run_query("交接查记录", root, viewer_role="leader", seed_ids=[cid])))
            with BrainStore.locked(root) as store:
                store.data["anchors"].pop("doc-1")
                store.save()
                refresh_brain(store)
            self.assertNotIn(cid, json.dumps(run_query("交接查记录", root, viewer_role="leader", seed_ids=[cid])))

    def test_compile_ingest_and_review_reuse_vectors_even_if_model_goes_offline(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = '{"text":"交接先检查完成记录","visibility":"public"}'
            old = submit_material(parse_material(first, "correction", "p-1", "l-1"), root)["card_ids"][0]
            client = Mock(base_url="http://127.0.0.1:11434/v1", model_id="test-model")
            client.embed_texts.side_effect = lambda texts: [[1.0, 0.0] for _ in texts]
            with BrainStore.locked(root) as store:
                built = refresh_brain(store, "auto", client)
            path = Path(built["paths"]["embeddings_path"])
            expected = json.loads(path.read_text(encoding="utf-8"))["vectors"]
            self.assertEqual(expected[old], [1.0, 0.0])
            compile_existing(root)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["vectors"], expected)
            text = '{"text":"以后交接另看轮值记录","visibility":"public"}'
            pending = submit_material(parse_material(text, "interview", "p-2", "l-1"), root)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["vectors"], expected)
            record_decision(pending["whisper_ids"][0], "adopt_new", "l-1", "已确认", root)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["vectors"], expected)
            client.embed_texts.reset_mock()
            client.embed_texts.side_effect = None
            client.embed_texts.return_value = []
            with BrainStore.locked(root) as store:
                refresh_brain(store, "auto", client)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["vectors"], expected)
            sent = client.embed_texts.call_args.args[0]
            self.assertEqual(len(sent), 1)
            self.assertIn("轮值记录", sent[0])

    def test_compile_can_recover_after_derived_graph_is_deleted(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = submit_material(parse_material("交接先检查完成记录", "correction", "p-1", "l-1"), root)
            graph = root / "graph/knowledge_graph.json"
            graph.unlink()
            self.assertEqual(compile_existing(root)["compiled"]["version"], result["compiled"]["version"])
            self.assertTrue(graph.is_file())
