"""Read, redact, and classify material without storing raw inputs or assistant text."""

from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata
from typing import Any

KINDS = ("document", "chat_log", "interview", "correction")
LIMIT = 1024 * 1024
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}")
_ROLE = re.compile(r"^\s*(?:\[[^\]]{1,40}\]\s*)?(assistant|ai|bot|分身|助手)\s*[:：]", re.I)
_SURFACE = re.compile(r"^(?:你好|您好|早上好|早安|晚上好|收到|好的?|谢谢|辛苦了|嗯+|ok|thanks)[~!！。\s🙏👍，,]*$", re.I)
_TEMPORARY = re.compile(r"今天|明天|后天|下周|周[一二三四五六日天]|\d{1,2}[月号]|\d{1,2}:\d{2}")
_TEMP_ACTION = re.compile(r"改会|开会|排班|开班|改到|调到|取消|安排|推迟|提前|集合|到场")
_RULE_SIGNAL = re.compile(r"以后|今后|一律|原则上|通常|一般|每次|必须|禁止|优先|例外|因为|所以|复盘|不应该|而不是")
_DIRECTIVE = re.compile(r"以后|今后|一律|原则上|记住|统一按")
_REASON = re.compile(r"因为|由于|原因是|理由是|为了|权衡")
_CASE = re.compile(r"当时|上次|那次|这次|案例|复盘|当日|当天|处理了")
_REDACTIONS = (
    (r"(?<!\d)\d{17}[\dXx](?!\d)", "[证件已脱敏]"),
    (r"(?<!\d)1[3-9]\d{9}(?!\d)", "[手机已脱敏]"),
    (r"(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)", "[账号已脱敏]"),
    (r"(?:微信号?|WeChat|QQ)\s*[:：=]\s*[A-Za-z0-9_\-]{4,24}", "[联系方式已脱敏]"),
    (r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "[邮箱已脱敏]"),
    (r"(家长|学员|学生)(?:姓名|家属)?\s*[:：=]\s*[\u4e00-\u9fff]{2,4}(?![\u4e00-\u9fff])", r"[\1已脱敏]"),
    (r"[\u4e00-\u9fff]{2,3}(同学|家长)(?=[\s，。:：；、]|$)", "[姓名已脱敏]"),
)


@dataclass(frozen=True)
class Material:
    kind: str
    digest: str
    segments: list[Segment]
    counts: dict[str, int]


@dataclass(frozen=True)
class Segment:
    title: str
    text: str
    source_id: str
    leader_id: str
    role: str
    route: str
    visibility: str
    claim_key: str
    position: str
    citation_id: str
    conditions: dict[str, str] = field(default_factory=dict)
    decisive_conditions: list[str] = field(default_factory=list)
    rationale: str = ""
    conditions_note: str = ""


def identifier(value: Any, label: str) -> str:
    if value in (None, ""):
        return ""
    if not isinstance(value, str) or not _TOKEN.fullmatch(value):
        raise ValueError(f"{label} must be a short identifier, not a name or free text.")
    if re.fullmatch(r"\d{7,}", value):
        raise ValueError(f"{label} cannot be a phone, identity number, or other long numeric ID.")
    return value


def redact(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    for pattern, replacement in _REDACTIONS:
        text = re.sub(pattern, replacement, text, flags=re.I)
    return text.strip()


def _entries(raw: str, kind: str) -> list[dict]:
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        if raw.lstrip().startswith(("[", "{")):
            raise ValueError("Malformed JSON material.") from None
        if kind == "chat_log":
            raise ValueError("A chat log must include a speaker_role for each JSON entry.") from None
        return [{"text": raw}]
    if isinstance(parsed, dict):
        if "entries" not in parsed:
            return [parsed]
        defaults = {key: value for key, value in parsed.items() if key != "entries"}
        entries = parsed["entries"]
        if isinstance(entries, list) and all(isinstance(entry, dict) for entry in entries):
            return [{**defaults, **entry} for entry in entries]
    elif isinstance(parsed, list) and all(isinstance(entry, dict) for entry in parsed):
        return parsed
    raise ValueError("Material must be text, an entry object, or a JSON array of entries.")


def _normalize_text(raw: str) -> tuple[str, int]:
    lines = []
    removed = 0
    assistant_block = False
    for line in raw.splitlines():
        if _ROLE.match(line):
            removed += 1
            assistant_block = True
        elif re.match(r"^\s*(?:leader|human|user|领导|本人|提问人)\s*[:：]", line, flags=re.I):
            assistant_block = False
            lines.append(re.split(r"[:：]", line, maxsplit=1)[1])
        elif not assistant_block:
            lines.append(line)
    return redact("\n".join(lines)), removed


def _classify(text: str, kind: str, attested: bool, citation_id: str) -> str:
    if attested and kind == "correction":
        return "correction"
    if kind == "document" and citation_id:
        return "reviewed_document"
    if _SURFACE.fullmatch(text) or not any(c.isalnum() for c in text):
        return "surface"
    if _TEMPORARY.search(text) and _TEMP_ACTION.search(text) and not _RULE_SIGNAL.search(text):
        return "working"
    if attested and _DIRECTIVE.search(text):
        return "directive"
    if _CASE.search(text) and _REASON.search(text):
        return "case"
    if _RULE_SIGNAL.search(text) or (attested and kind == "interview"):
        return "inferred"
    return "working"


def read_material(path: Path, kind: str, source_id: str = "", leader_id: str = "") -> Material:
    with path.open("rb") as stream:
        content = stream.read(LIMIT + 1)
    if len(content) > LIMIT:
        raise ValueError("Material exceeds 1 MiB.")
    return parse_material(content.decode("utf-8-sig"), kind, source_id, leader_id)


def parse_material(raw: str, kind: str, source_id: str = "", leader_id: str = "") -> Material:
    if kind not in KINDS or not isinstance(raw, str) or not raw.strip():
        raise ValueError("A nonempty material and a supported kind are required.")
    encoded = raw.encode("utf-8")
    if len(encoded) > LIMIT:
        raise ValueError("Material exceeds 1 MiB.")
    source_id = identifier(source_id, "source_id")
    leader_id = identifier(leader_id, "leader_id")
    entries = _entries(raw, kind)
    if not entries:
        raise ValueError("Material has no entries.")
    counts = dict.fromkeys(("surface", "working", "long_term", "assistant_filtered"), 0)
    segments = []
    for entry in entries:
        if kind == "chat_log" and not entry.get("speaker_role"):
            raise ValueError("A chat entry requires speaker_role.")
        default_role = "leader" if kind in {"correction", "interview"} and leader_id else "unknown"
        role = str(entry.get("speaker_role", default_role)).strip().lower()
        if role in {"assistant", "ai", "bot", "分身", "助手"}:
            counts["assistant_filtered"] += 1
            continue
        claimed_leader = leader_id if role in {"leader", "领导", "本人"} else ""
        if kind == "correction" and not claimed_leader:
            raise ValueError("A correction requires human leader authorship attested via leader_id.")
        value = entry.get("text", "")
        if not isinstance(value, str):
            raise ValueError("Each entry text must be a string.")
        text, removed = _normalize_text(value)
        counts["assistant_filtered"] += removed
        if not text:
            continue
        cite = identifier(entry.get("citation_id"), "citation_id")
        route = _classify(text, kind, bool(claimed_leader), cite)
        if route in {"surface", "working"}:
            counts[route] += 1
            continue
        title = redact(str(entry.get("title", "")))[:96]
        visibility = entry.get("visibility", "private" if kind != "document" else "public")
        if visibility not in ("public", "private"):
            raise ValueError("visibility must be public or private.")
        conditions = entry.get("conditions", {})
        if not isinstance(conditions, dict) or not all(isinstance(v, str) for v in conditions.values()):
            raise ValueError("conditions must be an object of string values.")
        decisive = entry.get("decisive_conditions", [])
        if not isinstance(decisive, list):
            raise ValueError("decisive_conditions must be a list of identifiers.")
        use_source = source_id or identifier(entry.get("source_id"), "source_id")
        position = str(entry.get("position", "")).strip().lower()
        if position not in ("", "allow", "deny"):
            raise ValueError("position must be allow or deny when supplied.")
        rationale = entry.get("rationale", "") if kind == "correction" else ""
        conditions_note = entry.get("conditions_note", "") if kind == "correction" else ""
        if not isinstance(rationale, str) or not isinstance(conditions_note, str):
            raise ValueError("Correction rationale and conditions note must be text.")
        segments.append(Segment(
            title, text, use_source, claimed_leader, role, route, visibility,
            identifier(entry.get("claim_key"), "claim_key"), position, cite,
            {identifier(key, "condition"): redact(value) for key, value in conditions.items()},
            [identifier(key, "condition") for key in decisive if key],
            redact(rationale)[:1000], redact(conditions_note)[:500],
        ))
        counts["long_term"] += 1
    return Material(kind, sha256(encoded).hexdigest(), segments, counts)
