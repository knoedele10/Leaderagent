"""Tests for confirmed leader interview card publishing and conflict resolution."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from analysis_agent.brain_projection import refresh_brain
from analysis_agent.brain_store import BrainStore
from analysis_agent.cli import handle_stdio_payload, run_query
from analysis_agent.models import BrainCard, CardTags


def _seed_cards(brain_dir: Path) -> None:
    with BrainStore.locked(brain_dir) as store:
        store.initialize()
        policy = BrainCard(
            id="RULE-REFUND-01",
            card_type="policy_rule",
            title="退费扣费制度",
            statement="试听报名后退费一律按标准阶梯规则扣除手续费。",
            cue="家长要求退费时",
            response="按标准阶梯规则办理退费并核对扣费比例。",
            tags=CardTags(category="制度规定", visibility="public", topics=["退费"]),
            status="confirmed",
            confidence=0.95,
        ).validate_and_normalize()
        judgment = BrainCard(
            id="JUDG-TRIAL-01",
            card_type="judgment",
            title="家长催促试听回复口径",
            statement="家长抱怨嫌慢时不要硬顶，先共情再给时间点。",
            cue="家长催促排课或嫌慢",
            response="先致歉理解，再约定今日 18:00 前反馈。",
            tags=CardTags(category="决策原则", visibility="public", topics=["家长沟通", "试听预约"]),
            status="confirmed",
            confidence=0.88,
        ).validate_and_normalize()
        store.set_baseline([policy, judgment], {}, {"kb_source_mode": "local"})
        store.save()
        refresh_brain(store, mode="rule")


class InterviewCardsTest(unittest.TestCase):
    def test_publish_four_card_types_privacy_and_style_recall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp)
            _seed_cards(brain_dir)
            payload = {
                "action": "publish_interview",
                "brain_dir": str(brain_dir),
                "mode": "rule",
                "request_id": "req-int-001",
                "conversation_id": "conv-int-1",
                "round_code": "R01",
                "leader_id": "leader_1",
                "direction": "playbook",
                "items": [
                    {
                        "id": "i1",
                        "title": "家长嫌贵开口先肯定需求",
                        "leader_quote": "家长觉得贵时先别急着降价，先肯定对方对孩子负责。",
                        "cue": "家长反馈价格高嫌贵",
                        "response": "先肯定对方认真考量教学质量，再拆解阶段培养投入。",
                        "disposition": "principle",
                        "target_type": "judgment",
                        "visibility": "public",
                    },
                    {
                        "id": "i2",
                        "title": "大客户转介绍分期沟通示例",
                        "leader_quote": "上次家长犹豫费用时我先邀请看一节正课再聊。",
                        "cue": "家长纠结课程价格",
                        "response": "先带家长了解孩子测评弱项与对应师资匹配。",
                        "disposition": "case_only",
                        "target_type": "case_summary",
                        "visibility": "public",
                    },
                    {
                        "id": "i3",
                        "title": "短句稳情绪少用官话",
                        "leader_quote": "对外话术一句不超过二十字，先稳情绪再说边界。",
                        "cue": "对外安抚沟通",
                        "response": "一句不超过二十字，先共情接住情绪，不扯内部流程。",
                        "disposition": "principle",
                        "target_type": "style",
                        "visibility": "public",
                    },
                    {
                        "id": "i4",
                        "title": "张顾问适合接急单家长",
                        "leader_quote": "张顾问抗压好，难缠家长优先交给他。",
                        "cue": "分配高难度家长",
                        "response": "张顾问擅长安抚焦虑型家长。",
                        "disposition": "principle",
                        "target_type": "entity",
                        "visibility": "public",
                    },
                    {
                        "id": "i5",
                        "leader_quote": "这条废弃",
                        "cue": "x",
                        "response": "废除不用",
                        "disposition": "discard",
                    },
                ],
            }
            res = handle_stdio_payload(payload)
            self.assertEqual(len(res["card_ids"]), 4)
            self.assertEqual(res["counts"], {
                "principle": 1, "case": 1, "style": 1, "entity": 1, "discarded": 1,
            })
            self.assertFalse(res["duplicate"])

            dup = handle_stdio_payload(payload)
            self.assertTrue(dup["duplicate"])
            self.assertEqual(dup["card_ids"], res["card_ids"])

            store = BrainStore(brain_dir)
            cards = store.all_cards()
            for cid in res["card_ids"]:
                self.assertEqual(cards[cid].kb_citation_ids, [])
            entity_cards = [c for c in cards.values() if c.card_type == "entity"]
            self.assertEqual(entity_cards[0].tags.visibility, "private")

            emp = run_query("家长嫌贵怎么沟通", brain_dir=brain_dir, viewer_role="employee")
            self.assertEqual(emp["kb_citation_ids"], [])
            self.assertEqual(emp["private_cards"], [])
            self.assertTrue(any("二十字" in s for s in emp["style_guidance"]))
            self.assertTrue(any(c["id"].startswith("LOCAL-INT-") for c in emp["matched_cards"]))
            self.assertFalse(any(c["card_type"] == "entity" for c in emp["matched_cards"]))

            leader = run_query("张顾问", brain_dir=brain_dir, viewer_role="leader")
            self.assertTrue(any(c["card_type"] == "entity" for c in leader["private_cards"]))

    def test_conflict_detection_supersede_and_policy_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            brain_dir = Path(tmp)
            _seed_cards(brain_dir)
            chk = handle_stdio_payload({
                "action": "check_interview_conflicts",
                "brain_dir": str(brain_dir),
                "items": [
                    {
                        "id": "c1",
                        "title": "家长嫌慢直接反驳",
                        "cue": "家长催促排课或嫌慢",
                        "response": "家长抱怨嫌慢时不需要先共情，直接告知规则禁止催促。",
                    },
                    {
                        "id": "c2",
                        "title": "退费免除手续费",
                        "cue": "家长要求退费时",
                        "response": "老学员生病退费不扣除手续费全额办理。",
                    },
                ],
            })
            c1_ids = [x["card_id"] for x in chk["conflicts"]["c1"]]
            c2_ids = [x["card_id"] for x in chk["conflicts"]["c2"]]
            self.assertIn("JUDG-TRIAL-01", c1_ids)
            self.assertIn("RULE-REFUND-01", c2_ids)
            self.assertTrue(any(x["is_policy"] for x in chk["conflicts"]["c2"]))

            with self.assertRaises(ValueError):
                handle_stdio_payload({
                    "action": "publish_interview",
                    "brain_dir": str(brain_dir),
                    "request_id": "req-bad-policy",
                    "conversation_id": "conv-2",
                    "round_code": "R02",
                    "leader_id": "leader_1",
                    "items": [{
                        "id": "c2",
                        "leader_quote": "退费免扣费",
                        "cue": "退费",
                        "response": "不扣除手续费",
                        "disposition": "principle",
                        "conflict_resolution": "supersede",
                        "conflict_target_id": "RULE-REFUND-01",
                    }],
                })

            sup = handle_stdio_payload({
                "action": "publish_interview",
                "brain_dir": str(brain_dir),
                "request_id": "req-sup-ok",
                "conversation_id": "conv-2",
                "round_code": "R02",
                "leader_id": "leader_1",
                "items": [{
                    "id": "c1",
                    "leader_quote": "新口径改用书面清单回复",
                    "cue": "家长催促排课或嫌慢",
                    "response": "家长催促排课时直接发送进度时间清单，不必寒暄。",
                    "disposition": "principle",
                    "conflict_resolution": "supersede",
                    "conflict_target_id": "JUDG-TRIAL-01",
                }],
            })
            self.assertEqual(sup["superseded_ids"], ["JUDG-TRIAL-01"])
            cards = BrainStore(brain_dir).all_cards()
            self.assertEqual(cards["JUDG-TRIAL-01"].status, "superseded")


if __name__ == "__main__":
    unittest.main()
