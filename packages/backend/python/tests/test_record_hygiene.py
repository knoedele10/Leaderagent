"""Structural hygiene regression tests: classification, cleaning, dedupe, and counters."""

import unittest

from analysis_agent.record_hygiene import (
    INTERNAL_VOUCHER,
    META_MANIFEST,
    RAW_CHAT,
    STRUCTURED,
    HygieneReport,
    classify,
    clean_line,
    hygiene,
)
from analysis_agent.kb_reader import RawKnowledgeRecord
from analysis_agent.extractor import extract_cards_from_records


class ClassifyTest(unittest.TestCase):
    def test_directory_and_convention_notes_are_manifests(self):
        directory = "- [基础资料](./a) · 16 张截图\n- [教务梳理](./b) · 2 张截图"
        self.assertEqual(classify("教务聊天截图脱敏稿", directory), META_MANIFEST)
        notes = "按截图顺序整理。文字为 OCR 初稿，分辨率不足。\n姓名和日期统一替换。"
        self.assertEqual(classify("转录", notes), META_MANIFEST)

    def test_form_records_and_ad_hoc_approvals_are_quarantined(self):
        form = "《校区资金申请表》\n【购买物资】\n复读机申请 36×28=1008元\n【用途】会员激活。\n【申请人】"
        self.assertEqual(classify("基础资料", form), INTERNAL_VOUCHER)
        self.assertEqual(classify("截图", "【申请人】\n【申请时间】\n*22:52:41*"), INTERNAL_VOUCHER)
        attach = "【图片附件，包含付款及转介绍记录】\n【用户名、收款账号与收款银行已隐去。】"
        self.assertEqual(classify("基础资料", attach), INTERNAL_VOUCHER)
        self.assertEqual(classify("聊天", "这边校区申请把课程转为另一类，麻烦审批一下。"), INTERNAL_VOUCHER)
        self.assertEqual(classify("聊天", "请领导审批一下"), INTERNAL_VOUCHER)

    def test_explanations_and_policy_statements_stay_structured(self):
        policy = "退款申请需要提交审批，材料包括申请表和缴费凭证，审核通过后按规则办理。"
        self.assertEqual(classify("退费标准", policy), STRUCTURED)
        handover = "转交给教务处理前，要先核对交接清单和责任人。"
        self.assertEqual(classify("交接", handover), STRUCTURED)
        self.assertEqual(classify("案例", "- **老师** 先核对清单\n- **老师** 再联系家长"), RAW_CHAT)


class CleanTest(unittest.TestCase):
    def test_ocr_and_layout_noise_is_removed_without_inventing_text(self):
        self.assertEqual(clean_line("那这样是否 0K 哦"), "那这样是否 OK 哦")
        self.assertEqual(clean_line("0K吗"), "OK吗")
        self.assertEqual(clean_line("- [目录](./index) · 3 张截图"), "")
        self.assertEqual(clean_line("⺀⺂ 老师 好"), "")
        self.assertEqual(clean_line("36×28=1008元"), "")
        self.assertEqual(clean_line("【联系人】在【日期】由【联系人】处理【备注】"), "")
        self.assertEqual(clean_line("正 常 的 交 接 说 明。"), "正常的交接说明。")

    def test_hygiene_merges_transcript_and_folds_near_duplicates(self):
        text = "\n".join([
            "- **老师** 你先核对交接清单，",
            "再确认责任人是谁。",
            "- **老师** 交接时要提前对齐家长的说明，不要让家长重复解释同一件事。",
            "- **老师** 交接时要提前对齐家长的说明，不要让家长重复解释同一件事情。",
        ])
        result = hygiene("交接案例", text)
        self.assertTrue(result["keep"])
        self.assertIn("你先核对交接清单", str(result["cleaned_text"]))
        self.assertEqual(result["deduped"], 1)
        self.assertGreaterEqual(len(result["steps"]), 1)
        self.assertLessEqual(len(result["steps"]), 4)

    def test_long_multiturn_cases_are_not_mistaken_for_vouchers(self):
        chat = ["- **老师** 你好，先了解下学员情况。", "- **学生** 好的。"]
        chat += ["- **老师** 学费 6580 元，包含教材和课时。"] * 30
        chat += ["- **联系人信息已添加到备注**", "- 【申请人】已隐去", "- 【申请时间】已隐去"]
        text = "\n".join(chat)
        self.assertEqual(classify("线上报名成功 · 聊天截图转录", text), RAW_CHAT)
        self.assertTrue(hygiene("线上报名成功", text)["keep"])

    def test_chat_noise_and_timestamps_never_become_steps(self):
        text = "\n".join([
            "- **老师** 你已添加了，以上是打招呼的消息",
            "- *上午10:13*",
            "- **老师** 你需要先确认学员基础情况，再安排试听时段。",
            "- **老师** 如果时间冲突，可以提前一天和教务确认改期。",
        ])
        result = hygiene("沟通记录", text)
        steps = list(result["steps"])
        self.assertTrue(steps)
        self.assertNotIn("打招呼", "".join(steps))
        self.assertNotIn("10:13", "".join(steps))
        self.assertTrue(all(step.endswith("。") for step in steps))

    def test_manifest_and_voucher_are_excluded_but_reported(self):
        report = HygieneReport()
        for title, text in [
            ("目录", "- [基础资料](./a) · 16 张截图\n- [朋友圈培训](./b) · 3 张截图"),
            ("基础资料", "《资金申请表》\n【购买物资】\n36×28=1008元\n【用途】激活。\n【申请人】"),
            ("案例", "- **老师** 先核对清单再联系家长，避免重复说明。"),
        ]:
            result = hygiene(title, text)
            if result["role"] == META_MANIFEST:
                report.dropped_meta += 1
            elif result["role"] == INTERNAL_VOUCHER:
                report.quarantined_voucher += 1
                report.quarantined_ids.append("doc:p1")
            elif result["keep"]:
                report.kept += 1
            report.dropped_noisy_lines += int(result["dropped_noisy"])
            report.deduped_steps += int(result["deduped"])
        payload = report.as_dict()
        self.assertEqual((payload["kept"], payload["dropped_meta"], payload["quarantined_voucher"]), (1, 1, 1))
        self.assertEqual(payload["quarantined_ids"], ["doc:p1"])
        self.assertNotIn("text", payload)

    def test_extraction_skips_manifest_and_voucher_but_keeps_policy(self):
        def record(cid, title, text, kind="fact"):
            return RawKnowledgeRecord(cid, kind, title, text, "fixture", "1")
        records = [
            record("document:directory:v1:p1", "目录摘要",
                   "- [基础资料](./a) · 16 张截图\n- [朋友圈培训](./b) · 3 张截图"),
            record("document:voucher:v1:p1", "基础资料",
                   "《资金申请表》\n【购买物资】\n36×28=1008元\n【用途】激活。\n【申请人】"),
            record("document:policy:v1:p1", "退费标准",
                   "退款申请需要提交审批，材料包括申请表和缴费凭证。", kind="policy"),
            record("document:chat:v1:p1", "沟通记录",
                   "- **老师** 先核对清单\n- **老师** 再联系家长确认时间安排。"),
        ]
        report: dict = {}
        cards, _ = extract_cards_from_records(records, mode="rule", report_out=report)
        cited = {cid for card in cards for cid in card.kb_citation_ids}
        self.assertNotIn("document:directory:v1:p1", cited)
        self.assertNotIn("document:voucher:v1:p1", cited)
        self.assertIn("document:policy:v1:p1", cited)
        self.assertEqual(report["dropped_meta"], 1)
        self.assertEqual(report["quarantined_voucher"], 1)
        self.assertIn("document:voucher:v1:p1", report["quarantined_ids"])
        chat_cards = [c for c in cards if "document:chat:v1:p1" in c.kb_citation_ids]
        self.assertTrue(chat_cards)
        self.assertNotEqual(chat_cards[0].card_type, "policy_rule")
        self.assertEqual(chat_cards[0].quote, records[3].text)


if __name__ == "__main__":
    unittest.main()
