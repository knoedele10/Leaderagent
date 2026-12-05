"""Structural hygiene for KB records: classify, clean, and count before card build."""

from __future__ import annotations

from dataclasses import dataclass, field
import re
import unicodedata

META_MANIFEST = "meta_manifest"
INTERNAL_VOUCHER = "internal_voucher"
RAW_CHAT = "raw_chat_transcript"
STRUCTURED = "structured_doc"

_LINK = re.compile(r"!?\[([^\]\n]+)\]\([^\n)]*\)")
_SLOT = re.compile(r"^【[^】]{1,12}】$")
_TITLE = re.compile(r"^《[^》]{1,24}》$")
_LEAD_SLOT = re.compile(r"^【[^】]{1,12}】")
_HEAVY_SLOT = re.compile(r"^【[^】]{1,32}】$")
_STAMP = re.compile(r"^\*?(?:(?:昨天|今天|前天|上午|下午|晚上|中午|凌晨)\s*)?\d{1,2}[:：]\d{2}(?::\d{2})?\*?$")
_CHAT_NOISE = re.compile(r"你已添加了|以上是打招呼|拍了拍|撤回了一条消息|添加你为朋友|开启了好友验证|消息已发出")
_FIN_STRONG = re.compile(r"金额变动|转课程情况|多转退回|退回费用")
_MONEY = re.compile(r"\d+(?:\.\d+)?\s*(?:元|块)|[×*]\s*\d|[=＝]\s*[¥￥]?\d")
_ARITH = re.compile(r"^(?:[¥￥]?\d+(?:\.\d+)?\s*(?:[×*]|[=＝])\s*)+[¥￥]?\d+(?:\.\d+)?\s*(?:元|块)?$")
_PLACEHOLDER = re.compile(r"【[^】]{1,12}】|（以核实为准）|\[[^\]]{1,12}\]")
_RADICAL = re.compile(r"[\u2E80-\u2FFF\u31C0-\u31EF]")
_SPEAKER = re.compile(r"^\s*(?:[-*]\s*)?\*{0,2}(老师|学生|家长)\*{0,2}\s*[:：]?\s*(.+)$")
_META_LINE = re.compile(
    r"按截图顺序整理|文字为\s*OCR|分辨率不足|使用占位符|统一替换|只记录可见文字|"
    r"以类型标注|尽量保留|脱敏|匿名化|对话按原截图顺序连续阅读|无法判断消息位置"
)
_VOUCHER_TITLE = re.compile(r"《[^》]{1,24}(?:申请表|审批表|报销单|付款申请)[^》]*》")
_ATTACHMENT = re.compile(r"^【[^】]{1,32}(?:附件|截图|图片)[^】]*】")
_FIN_FLOW = re.compile(r"金额变动|学费多转|多转退回|退回费用|转课程情况|付款申请|需老师同意|补\s*\d+\s*元")
_MANIFEST_TITLE = re.compile(r"^(?:资料|文档|文件|截图)?(?:目录|索引)(?:摘要|清单|导航|一览)?$")
_TRANSFER = re.compile(
    r"^(?:请|麻烦|烦请|望|申请|需要|把)\s*.{0,30}"
    r"(?:审批|批准|转办|转交|转给|代为处理).{0,12}[。.!！]?$"
)
_CASE_REQUEST = re.compile(
    r"(?:这边|我们这边|该|此|当地|校区).{0,20}(?:申请|转|调|提交).{0,20}(?:审批|批准|同意)|"
    r"(?:(?:麻烦|烦请|望|帮我)|(?<![申提])请).{0,10}(?:审批|批准|同意)(?:一下|下)?"
)
_EXPLAIN = re.compile(
    r"因为|所以|如果|当|规则|规定|制度|流程|步骤|条件|材料|标准|应当|不得|可以按|依据|范围|适用|核对|清单|记录|责任"
)
_OCR_OK = re.compile(r"(^|[：:，,。；;！？!?\s])[0０][Kk](?=[\s，,。！？!?、哦吗呢吧啊呀哈]|$|好|可以|先|的)")


@dataclass
class HygieneReport:
    kept: int = 0
    dropped_meta: int = 0
    quarantined_voucher: int = 0
    dropped_noisy_lines: int = 0
    deduped_steps: int = 0
    quarantined_ids: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, object]:
        return {
            "kept": self.kept, "dropped_meta": self.dropped_meta,
            "quarantined_voucher": self.quarantined_voucher,
            "dropped_noisy_lines": self.dropped_noisy_lines,
            "deduped_steps": self.deduped_steps,
            "quarantined_ids": self.quarantined_ids[:40],
        }


def _body(line: str) -> str:
    return re.sub(r"^\s*(?:[-*+]\s+|#{1,6}\s+)", "", line).strip()


def _count_slots(lines: list[str]) -> tuple[int, int]:
    slots = sum(1 for line in lines if _LEAD_SLOT.match(line) or _TITLE.match(line))
    money = sum(1 for line in lines if _MONEY.search(line))
    return slots, money


def classify(title: str, text: str) -> str:
    lines = [_body(line) for line in text.splitlines() if _body(line)]
    links = sum(len(_LINK.findall(line)) for line in lines)
    meta = sum(len(_META_LINE.findall(line)) for line in lines)
    if _MANIFEST_TITLE.match(title.strip()) or links >= 2 or (links and len(lines) <= 4):
        if links or meta:
            return META_MANIFEST
    if meta >= 2 and len(lines) <= 12:
        return META_MANIFEST
    payload = [line for line in lines if not _META_LINE.search(line)
               and not line.startswith("同图也出现在") and not _CHAT_NOISE.search(line)]
    multi_turn = sum(1 for line in lines if _SPEAKER.match(line) or line == "【联系人】") >= 2
    if payload and any(_ATTACHMENT.match(line) for line in payload) and len(payload) <= 8:
        return INTERNAL_VOUCHER
    if any(_VOUCHER_TITLE.search(line) for line in lines):
        return INTERNAL_VOUCHER
    if payload and not multi_turn and all(_HEAVY_SLOT.match(line) or _TITLE.match(line)
                                          or _STAMP.match(line) for line in payload):
        return INTERNAL_VOUCHER
    slots, money = _count_slots(payload)
    dense = slots / max(1, len(payload)) >= 0.25
    if not multi_turn and len(payload) <= 25 and slots >= 3 and money >= 1 and dense:
        return INTERNAL_VOUCHER
    if _FIN_FLOW.search(text) and money >= 1 and re.search(r"申请|同意|审批", text) \
            and (_FIN_STRONG.search(text) or not multi_turn):
        return INTERNAL_VOUCHER
    if len(lines) <= 6:
        for line in lines:
            if len(line) <= 80 and _EXPLAIN.search(line) is None and "？" not in line \
                    and (_TRANSFER.match(line) or _CASE_REQUEST.search(line)):
                return INTERNAL_VOUCHER
    if multi_turn:
        return RAW_CHAT
    return STRUCTURED


def clean_line(line: str) -> str:
    body = _body(unicodedata.normalize("NFKC", line)).replace("\u200b", "").replace("\ufeff", "")
    if not body or _STAMP.match(body) or _CHAT_NOISE.search(body) or _SLOT.match(body) or _TITLE.match(body):
        return ""
    if _RADICAL.search(body) or _ARITH.match(body):
        return ""
    links = _LINK.findall(body)
    if links:
        rest = _LINK.sub("", body).strip()
        if not rest or re.match(r"^[·—|、，,\s]*(?:\d+\s*(?:张截图|个附件|份文件|页))?$", rest):
            return ""
        body = _LINK.sub(r"\1", body)
    slots = len(_PLACEHOLDER.findall(body))
    bare = _PLACEHOLDER.sub("", body)
    if slots >= 3 or (slots >= 2 and len(re.sub(r"[^\w]", "", bare)) < 18):
        return ""
    if slots and len(re.sub(r"[^\w]", "", bare)) < 8:
        return ""
    body = _OCR_OK.sub(r"\1OK", body)
    body = re.sub(r"\*[^*]{0,24}\d{1,2}[:：]\d{2}[^*]*\*", "", body)
    body = re.sub(r"([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", r"\1", body)
    body = re.sub(r"\s+", " ", body).strip()
    body = re.sub(r"[，,、]+$", "。", body)
    return body if re.search(r"[\w\u4e00-\u9fff]", body) else ""


def _bigrams(text: str) -> set[str]:
    clean = re.sub(r"[\s，,。.、；;：:！？!?·\-（）()【】]", "", text)
    return {clean[i:i + 2] for i in range(max(0, len(clean) - 1))}


def _near_duplicate(a: str, b: str) -> bool:
    ba, bb = _bigrams(a), _bigrams(b)
    if not ba or not bb:
        return a == b
    shared = len(ba & bb)
    return shared / len(ba | bb) >= 0.65


def _merge_transcript(lines: list[str]) -> list[str]:
    merged: list[str] = []
    for line in lines:
        speaker = _SPEAKER.match(line)
        if speaker:
            merged.append(f"{speaker.group(1)}：{speaker.group(2).strip()}")
        elif merged and len(line) < 20 and not re.search(r"[。！？!?]$", merged[-1]):
            merged[-1] = f"{merged[-1]}{line}"
        else:
            merged.append(line)
    return merged


def _steps(text: str) -> list[str]:
    greeting = re.compile(r"^(?:你好|您好|在吗|嗯+|哦+|谢谢|老师好|哈喽|我是教务)")
    guide = re.compile(r"需要|须|可以|先|流程|材料|提前|如果|建议|应当|不要|记得")
    parts = [re.sub(r"^(?:老师|学生|家长)[:：]\s*", "", part.strip())
             for part in re.split(r"[。！？!?\n]", text)]
    usable = [part for part in parts if len(part) >= 12 and not greeting.match(part)
              and not _CHAT_NOISE.search(part) and not part.endswith("？") and "以核实为准" not in part]
    ranked = [p for p in usable if guide.search(p)] + [p for p in usable if not guide.search(p)]
    return [f"{p}。" for p in ranked[:4]]


def hygiene(title: str, text: str) -> dict[str, object]:
    role = classify(title, text)
    if role in (META_MANIFEST, INTERNAL_VOUCHER):
        return {"role": role, "keep": False, "cleaned_text": "", "steps": [],
                "dropped_noisy": 0, "deduped": 0}
    raw = [_body(line) for line in text.splitlines() if _body(line)]
    raw = [line for line in raw if not _STAMP.match(line) and not _CHAT_NOISE.search(line)]
    if role == RAW_CHAT:
        raw = _merge_transcript(raw)
    kept: list[str] = []
    dropped = 0
    for line in raw:
        cleaned = clean_line(line)
        if cleaned:
            kept.append(cleaned)
        else:
            dropped += 1
    unique: list[str] = []
    deduped = 0
    for line in kept:
        if any(_near_duplicate(line, prior) for prior in unique):
            deduped += 1
            continue
        unique.append(line)
    cleaned_text = "\n".join(unique)
    return {"role": role, "keep": True, "cleaned_text": cleaned_text,
            "steps": _steps(cleaned_text), "dropped_noisy": dropped, "deduped": deduped}
