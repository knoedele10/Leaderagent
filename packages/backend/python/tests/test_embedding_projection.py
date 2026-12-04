"""Regressions for embedding sidecar reuse and selective invalidation."""

from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from analysis_agent.brain_store import BrainStore
from analysis_agent.brain_writer import write_brain_artifacts
from analysis_agent.embedding_projection import reconcile_embeddings, refresh_published_embeddings
from analysis_agent.graph_builder import build_knowledge_graph
from analysis_agent.models import BrainCard, CardTags
from analysis_agent.semantic_index import (
    build_card_embedding_text, build_card_embeddings, load_embeddings, save_embeddings,
)


def card(cid, visibility="public"):
    return BrainCard(cid, "judgment", cid, "交接先核对责任人", "交接", "核对责任人", tags=CardTags(visibility=visibility))


class EmbeddingProjectionTests(unittest.TestCase):
    def test_legacy_cache_keeps_only_current_public_unchanged_entries(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            keep, edit, hidden, gone = [card(cid) for cid in ("keep", "edit", "hidden", "gone")]
            legacy = [keep, edit, hidden, gone]
            write_brain_artifacts(build_knowledge_graph(legacy, [], "legacy", embedding_mode="ollama:bge-m3"), root)
            save_embeddings(root, {c.id: [1.0, 0.0] for c in legacy}, "ollama:bge-m3", "bge-m3")
            wrong_edit = replace(edit, statement="交接改为先看记录")
            current = [keep, wrong_edit, card("hidden", "private"), replace(gone, status="superseded")]
            _, path, counts = reconcile_embeddings(root, current, "rule", None)
            self.assertTrue(path.is_file())
            self.assertEqual(counts, {"reused": 1, "generated": 0, "missing": 1})
            self.assertEqual(load_embeddings(root, current), ({"keep": [1.0, 0.0]}, "bge-m3"))
            self.assertEqual(load_embeddings(root, [replace(keep, statement="不同内容")])[0], {})

    def test_background_refresh_never_holds_writer_lock_or_installs_stale_vectors(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            old, new, hidden = card("OLD"), card("NEW"), card("SECRET", "private")
            ready = build_knowledge_graph([old, new, hidden], [], "fixture")
            write_brain_artifacts(ready, root)
            client = Mock(base_url="http://127.0.0.1:11434/v1", model_id="bge-m3")
            client.embed_texts.return_value = [[1.0, 0.0]]
            reconcile_embeddings(root, [old], "auto", client)

            def during_refresh(texts):
                self.assertEqual(len(texts), 1)
                self.assertIn("NEW", texts[0])
                with BrainStore.locked(root):
                    updated = replace(new, statement="Changed while model was working")
                    write_brain_artifacts(build_knowledge_graph([old, updated, hidden], [], "fixture"), root)
                return [[0.0, 1.0]]

            client.embed_texts.side_effect = during_refresh
            self.assertEqual(refresh_published_embeddings(root, client)["status"], "pending")
            self.assertEqual(load_embeddings(root)[0], {"OLD": [1.0, 0.0]})
            client.embed_texts.side_effect = None
            client.embed_texts.return_value = []
            self.assertEqual(refresh_published_embeddings(root, client)["status"], "offline")
            self.assertEqual(load_embeddings(root)[0], {"OLD": [1.0, 0.0]})

    def test_auto_adds_only_missing_vectors_and_does_not_mix_models(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            keep, add = card("keep"), card("add")
            client = Mock(model_id="bge-m3")
            client.embed_texts.return_value = [[1.0, 0.0]]
            reconcile_embeddings(root, [keep], "auto", client)
            client.embed_texts.reset_mock()
            client.embed_texts.return_value = [[0.0, 1.0]]
            _, _, counts = reconcile_embeddings(root, [keep, add], "auto", client)
            self.assertEqual(counts, {"reused": 1, "generated": 1, "missing": 0})
            self.assertEqual(len(client.embed_texts.call_args.args[0]), 1)
            client.model_id = "other-model"
            client.embed_texts.return_value = []
            reconcile_embeddings(root, [keep, add], "auto", client)
            self.assertEqual(load_embeddings(root), ({"keep": [1.0, 0.0], "add": [0.0, 1.0]}, "bge-m3"))

    def test_caps_long_card_text_and_falls_back_from_batch_overflow(self):
        long_card = replace(card("long-1"), response="超长聊天摘录。" * 1500)
        second = card("long-2")
        self.assertLessEqual(len(build_card_embedding_text(long_card)), 1800)
        client = Mock(model_id="bge-m3")
        client.embed_texts.side_effect = [[], [[1.0, 0.0]], [[0.0, 1.0]]]
        vectors, status = build_card_embeddings([long_card, second], client, "auto")
        self.assertEqual(status, "ollama:bge-m3")
        self.assertEqual(set(vectors.keys()), {"long-1", "long-2"})
        self.assertEqual(client.embed_texts.call_count, 3)
