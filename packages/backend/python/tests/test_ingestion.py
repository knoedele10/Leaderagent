"""Offline tests for intake, redaction, and independent-source promotion."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from analysis_agent.brain_store import BrainStore
from analysis_agent.ingestor import parse_material
from analysis_agent.triage import route_material


def message(text, **fields):
    return json.dumps({"speaker_role": "leader", "claim_key": "handover", "text": text, **fields}, ensure_ascii=False)


class IngestionTests(unittest.TestCase):
    def test_filter_agent_noise_and_temporary_work_and_redact(self):
        raw = json.dumps([
            {"speaker_role": "assistant", "text": "以后都用分身编造的决策", "correction": True},
            {"speaker_role": "leader", "text": "早上好！"},
            {"speaker_role": "leader", "text": "明天安排开会"},
            {"speaker_role": "leader", "text": "以后先核对学员姓名：王小明，电话 13800138000",
             "title": "学员姓名：王小明", "visibility": "public"},
        ], ensure_ascii=False)
        material = parse_material(raw, "chat_log", "meeting-1", "leader-1")
        self.assertEqual(material.counts, {"surface": 1, "working": 1, "long_term": 1, "assistant_filtered": 1})
        with TemporaryDirectory() as tmp:
            store = BrainStore(Path(tmp))
            card_id = route_material(store, material)["card_ids"][0]
            store.save()
            card = store.all_cards()[card_id]
            self.assertEqual(card.status, "unconfirmed")
            self.assertEqual(card.tags.visibility, "public")
            ledger = store.path.read_text(encoding="utf-8")
            for unsafe in ("王小明", "13800138000", "分身编造", "明天安排"):
                self.assertNotIn(unsafe, ledger)
            self.assertIn("[手机已脱敏]", ledger)

    def test_requires_three_original_sources_not_three_uploads(self):
        with TemporaryDirectory() as tmp:
            store = BrainStore(Path(tmp))
            for idx in range(5):
                raw = message(f"交接通常先核对责任人，记录 {idx}")
                self.assertFalse(route_material(store, parse_material(raw, "chat_log", "meeting-1"))["card_ids"])
            self.assertTrue(route_material(store, parse_material(raw, "chat_log", "alternate-id"))["duplicate"])
            unnamed = parse_material(message("交接一般先核对责任人，未写来源"), "chat_log")
            self.assertFalse(route_material(store, unnamed)["card_ids"])
            self.assertFalse(route_material(store, parse_material(
                message("交接一般先核对责任人，摘录 A"), "chat_log", "meeting-2",
            ))["card_ids"])
            result = route_material(store, parse_material(
                message("交接一般先核对责任人，摘录 B"), "chat_log", "meeting-3",
            ))
            self.assertEqual(len(result["card_ids"]), 1)
            new = store.data["managed"][result["card_ids"][0]]
            self.assertEqual(new["card"]["status"], "unconfirmed")
            self.assertEqual(len(new["provenance"]), 3)

    def test_single_upload_cannot_supply_all_three_votes(self):
        with TemporaryDirectory() as tmp:
            store = BrainStore(Path(tmp))
            entries = [json.loads(message("交接通常先核对责任人", source_id=f"m-{i}")) for i in range(3)]
            material = parse_material(json.dumps(entries, ensure_ascii=False), "chat_log")
            self.assertFalse(route_material(store, material)["card_ids"])
            self.assertEqual(len(next(iter(store.data["candidates"].values()))["sources"]), 1)

    def test_expiry_and_only_human_attests_correction(self):
        with TemporaryDirectory() as tmp:
            store = BrainStore(Path(tmp))
            first = parse_material(message("交接通常先核对责任人"), "chat_log", "s-1")
            route_material(store, first, "2026-01-01T00:00:00Z")
            status = route_material(store, first, "2026-07-01T00:00:00Z")
            self.assertEqual(len(status["expired"]), 1)
            self.assertEqual(next(iter(store.data["candidates"].values()))["status"], "discarded")
            with self.assertRaisesRegex(ValueError, "human leader"):
                parse_material("统一改成先查记录", "correction")
            correction = parse_material(
                "leader: 统一改成先查记录\nassistant: 不该保留的原回复\n额外原回复",
                "correction", "correction-1", "leader-1",
            )
            card_id = route_material(store, correction)["card_ids"][0]
            self.assertEqual(store.all_cards()[card_id].status, "confirmed")
            self.assertNotIn("原回复", store.all_cards()[card_id].response)
