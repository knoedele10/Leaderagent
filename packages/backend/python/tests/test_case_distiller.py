import json
from hashlib import sha256
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch
from unicodedata import normalize

from analysis_agent.case_distiller import distill_case_records
from analysis_agent.extractor import extract_cards_from_records
from analysis_agent.graph_scoring import score_cards, select_seeds
from analysis_agent.kb_reader import RawKnowledgeRecord
from analysis_agent.llm_client import OllamaJsonClient
from analysis_agent.loopback_http import open_model_url
from analysis_agent.models import card_from_dict
from analysis_agent.record_hygiene import hygiene
from analysis_agent.semantic_index import build_card_embedding_text
from urllib.request import Request

TITLE = "线上报名成功 · 聊天截图转录"
CHAT = "\n".join(["老师:先了解学员的基础情况，再安排试听时段。", "学生:好的，周末可以。",
                  "老师:如果需要改期，请提前和教务确认新的时间。"])


def record(identifier="doc:p1", text=CHAT, visibility="public"):
    return RawKnowledgeRecord(identifier, "case", TITLE, text, "p1", "v1", visibility=visibility)


class FakeClient:
    def __init__(self, reply=None, api_key="fixture-secret"):
        self.reply = reply
        self.api_key = api_key
        self.calls = 0

    def complete_json(self, _system, _user, timeout=35.0):
        self.calls += 1
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply if self.reply is not None else {
            "statement": "先了解基础情况再安排试听，改期由教务确认。",
            "steps": ["先了解学员的基础情况，再安排试听时段。", "改期请提前和教务确认新的时间。"],
        }


class CaseDistillerTest(unittest.TestCase):
    def test_model_config_precedes_env_and_fallback_stays_local(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain = root / ".data" / "brain"
            brain.mkdir(parents=True)
            (root / ".data" / "model-config.json").write_text(json.dumps({
                "provider": "deepseek", "baseUrl": "https://api.example.com/v1",
                "apiKey": "config-secret", "modelId": "deepseek-flash"}), encoding="utf-8")
            (root / ".data" / "model.env").write_text(
                "WORKBENCH_MODEL_URL=http://127.0.0.1:11434/v1\nWORKBENCH_MODEL_ID=env-model\n", encoding="utf-8")
            client = OllamaJsonClient.from_workspace_env(root, brain_dir=brain)
            self.assertEqual((client.base_url, client.model_id), ("https://api.example.com/v1", "deepseek-flash"))
            self.assertNotIn("config-secret", repr(client))
            (root / ".data" / "model-config.json").write_text(
                json.dumps({"provider": "fallback", "modelId": "local-leader-twin"}), encoding="utf-8")
            self.assertIsNone(OllamaJsonClient.from_workspace_env(root, brain_dir=brain))

    def test_cloud_requires_https_public_addresses_and_no_redirect(self):
        def peers(host, port, *_, **__):
            address = "169.254.169.254" if host == "metadata.test" else "1.1.1.1"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]

        with patch("socket.getaddrinfo", peers):
            with self.assertRaises(ValueError):
                open_model_url(Request("http://api.example.com/v1/models"), timeout=1)
            with self.assertRaises(ValueError):
                open_model_url(Request("https://169.254.169.254/v1/models"), timeout=1)
            with self.assertRaises(ValueError):
                open_model_url(Request("https://metadata.google.internal/v1/models"), timeout=1)
            with self.assertRaises(ValueError):
                open_model_url(Request("https://metadata.test/v1/models"), timeout=1)
            with self.assertRaises(ValueError):
                open_model_url(Request("https://192.168.1.2/v1/models"), timeout=1)
            with patch("urllib.request.OpenerDirector.open", side_effect=RuntimeError("opened")):
                with self.assertRaises(RuntimeError):
                    open_model_url(Request("https://api.example.com/v1/models"), timeout=1)

    def test_same_json_contract_for_cloud_and_ollama(self):
        from io import BytesIO

        payload = FakeClient().complete_json("", "")
        wire = json.dumps({"choices": [{"message": {"content": json.dumps(payload)}}]}).encode()
        for base in ("https://api.example.com/v1", "http://127.0.0.1:11434/v1"):
            with self.subTest(base=base), patch(
                "analysis_agent.llm_client.open_model_url", return_value=BytesIO(wire)
            ) as transport:
                client = OllamaJsonClient(base, "selected", "fixture-key")
                self.assertEqual(client.complete_json("case prompt", CHAT), payload)
                request = transport.call_args.args[0]
                self.assertEqual(request.full_url, f"{base}/chat/completions")
                self.assertEqual(json.loads(request.data)["model"], "selected")

    def test_cache_hit_avoids_second_call_and_invalid_output_falls_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "distill_cache.json"
            client = FakeClient()
            first = distill_case_records([record()], {"doc:p1": CHAT}, client, "fixture-model", cache)
            self.assertEqual(client.calls, 1)
            self.assertIn("doc:p1", first)
            second = distill_case_records([record()], {"doc:p1": CHAT}, client, "fixture-model", cache)
            self.assertEqual(client.calls, 1)
            self.assertEqual(second, first)
            self.assertNotIn("fixture-secret", cache.read_text(encoding="utf-8"))

            bad = FakeClient({"statement": "保证 3 天到账 300 元。", "steps": ["可以直接承诺退款。"]})
            result = distill_case_records([record("doc:p2")], {"doc:p2": CHAT}, bad, "fixture-model",
                                          Path(tmp) / "bad.json")
            self.assertEqual(result, {})

    def test_private_and_non_chat_records_are_not_sent(self):
        client = FakeClient()
        with tempfile.TemporaryDirectory() as tmp:
            result = distill_case_records([record(visibility="private")], {"doc:p1": CHAT}, client,
                                          "fixture-model", Path(tmp) / "c.json")
        self.assertEqual((result, client.calls), ({}, 0))

    def test_old_cache_with_a_broken_sentence_or_calendar_date_is_revalidated(self):
        for bad in ("先跟教务约周六上午至，再核对。", "安排在１２月初联系家长。", "约定后续从"):
            with self.subTest(invalid=bad), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "distill_cache.json"
                source = CHAT + "\n老师：" + bad
                key = sha256(("fixture-model" + source).encode()).hexdigest()
                invalid = {"statement": "先安排试听。", "steps": [bad, "确认可用时段后联系家长。"]}
                path.write_text(json.dumps({key: invalid}), encoding="utf-8")
                client = FakeClient(invalid)
                self.assertEqual(distill_case_records([record(text=source)], {"doc:p1": source},
                                                       client, "fixture-model", path), {})
                self.assertEqual(client.calls, 1)

    def test_distilled_overview_full_body_and_original_round_trip_separately(self):
        tail = "缺失到访凭证时，登记补领授权书并核对同行人员。"
        text = CHAT + "\n*上午10:13*\n老师：" + "说明试听准备和沟通安排。" * 850 + "\n老师：" + tail
        rec = record(text=text)
        distilled = FakeClient().complete_json("", "")
        cards, mode = extract_cards_from_records([rec], distiller={rec.citation_id: distilled})
        case = next(card for card in cards if card.id.startswith("CASE-"))
        self.assertEqual(mode, "llm")
        self.assertEqual((case.statement, case.steps), (distilled["statement"], distilled["steps"]))
        self.assertEqual(case.response, hygiene(rec.title, rec.text)["cleaned_text"])
        self.assertGreater(len(case.response), 8_000)
        self.assertTrue(case.response.endswith(normalize("NFKC", tail)))
        self.assertNotIn("10:13", case.response)
        self.assertEqual(case.quote, text)
        self.assertTrue(card_from_dict(case.to_dict()).case_distilled)

        embedding = build_card_embedding_text(case)
        for part in (case.title, case.statement, *case.steps, normalize("NFKC", tail)):
            self.assertIn(part, embedding)
        self.assertLessEqual(len(embedding), 2_000)
        scores, _ = score_cards([case], "补领授权书怎么核对？", None, None)
        self.assertIn(case.id, select_seeds([case], scores, None)[0])


if __name__ == "__main__":
    unittest.main()
