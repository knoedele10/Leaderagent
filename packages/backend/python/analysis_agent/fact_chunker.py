"""Split long fact/policy records into atomic tagged chunks for Agent viewing."""

from __future__ import annotations

from collections import defaultdict
import re
from typing import Any

from .kb_reader import RawKnowledgeRecord
from .models import BrainCard, CardRelation
from .record_hygiene import RAW_CHAT
from .tag_rules import extract_steps

_HEADING = re.compile(
    r"^\s*(?:#{1,6}\s+(.+)|【([^】]{2,24})】|"
    r"((?:[一二三四五六七八九十]+|[0-9]{1,2})[、.]\s*[^，。；]{2,22}))\s*$"
)
_SENTENCE_SPLIT = re.compile(r"(?<=[。！？；\n])")
_CHUNK_TARGET = 360
_CHUNK_MAX = 420


def _short_summary(text: str, limit: int = 120) -> str:
    clean = re.sub(r"\s+", " ", text).strip()
    head = re.split(r"[。！？；\n]+", clean, maxsplit=1)[0].strip()
    base = head or clean
    return base if len(base) <= limit else base[: limit - 1].rstrip("，、；： ") + "…"


def _doc_tag(title: str) -> str:
    clean = re.sub(r"\s*[·|｜-]\s*聊天截图转录$", "", title.strip())
    clean = re.sub(r"^#+\s*", "", clean).strip()
    return f"文档·{clean[:18]}" if clean else "文档切片"


def _sentence_groups(text: str, limit: int = _CHUNK_TARGET) -> list[str]:
    pieces = [p.strip() for p in _SENTENCE_SPLIT.split(text.strip()) if p.strip()]
    if not pieces:
        return [text.strip()[:_CHUNK_MAX]] if text.strip() else []
    groups: list[str] = []
    buf = ""
    for piece in pieces:
        if buf and len(buf) + len(piece) + 1 > limit:
            groups.append(buf.strip())
            buf = piece
        else:
            buf = f"{buf} {piece}".strip() if buf else piece
    if buf.strip():
        groups.append(buf.strip())
    return groups


def _parse_sections(cleaned: str) -> list[tuple[str, str]]:
    sections: list[tuple[str, str]] = []
    cur_head = ""
    buf: list[str] = []
    for raw in cleaned.splitlines():
        line = raw.strip()
        if not line:
            if buf:
                sections.append((cur_head, "\n".join(buf).strip()))
                cur_head, buf = "", []
            continue
        match = _HEADING.match(line)
        if match:
            if buf:
                sections.append((cur_head, "\n".join(buf).strip()))
                buf = []
            cur_head = (match.group(1) or match.group(2) or match.group(3) or "").strip()
            continue
        buf.append(line)
    if buf:
        sections.append((cur_head, "\n".join(buf).strip()))
    return [(h, body) for h, body in sections if body]


def _chunk_bullets(body: str, default_steps: list[str]) -> list[str]:
    lines = [re.sub(r"^\s*(?:[-*+]|\d+[.、)])\s+", "", ln).strip() for ln in body.splitlines()]
    parts = [ln for ln in lines if len(ln) >= 4]
    if len(parts) <= 1:
        parts = extract_steps(body) or default_steps
    return [p if len(p) <= 120 else _short_summary(p, 120) for p in parts[:4]]


def split_knowledge_chunks(
    title: str,
    cleaned: str,
    kind: str,
    role: str,
    fallback_steps: list[str],
) -> list[dict[str, Any]]:
    """Return 1+ atomic chunks; short docs stay single-card for backwards compatibility."""
    if role == RAW_CHAT:
        stmt = _short_summary(fallback_steps[0] if fallback_steps else cleaned, 120)
        return [{"subtitle": "", "statement": stmt, "steps": fallback_steps,
                 "text": cleaned, "group_tag": ""}]

    sections = _parse_sections(cleaned)
    headed_count = sum(1 for head, _ in sections if head)
    should_split = len(cleaned) > _CHUNK_TARGET or (
        len(sections) >= 2 and (headed_count >= 2 or len(cleaned) > 220)
    )
    if not should_split:
        steps = _chunk_bullets(cleaned, fallback_steps)
        stmt = _short_summary(steps[0] if steps else cleaned, 120)
        return [{"subtitle": "", "statement": stmt, "steps": steps,
                 "text": cleaned[:_CHUNK_MAX], "group_tag": ""}]

    raw_blocks: list[tuple[str, str]] = []
    for head, body in (sections or [("", cleaned)]):
        for piece in _sentence_groups(body, _CHUNK_TARGET):
            raw_blocks.append((head, piece))

    packed: list[tuple[str, str]] = []
    for head, body in raw_blocks:
        if (
            packed and not head
            and len(packed[-1][1]) + len(body) + 1 <= _CHUNK_TARGET
        ):
            prev_h, prev_b = packed[-1]
            packed[-1] = (prev_h, f"{prev_b}\n{body}".strip())
        else:
            packed.append((head, body))

    if len(packed) == 1:
        only_head, only_body = packed[0]
        steps = _chunk_bullets(only_body, fallback_steps)
        stmt = _short_summary(steps[0] if steps else only_body, 120)
        sub = only_head[:24] if only_head and only_head != title else ""
        return [{"subtitle": sub, "statement": stmt, "steps": steps,
                 "text": only_body[:_CHUNK_MAX], "group_tag": ""}]

    tag = _doc_tag(title)
    chunks: list[dict[str, Any]] = []
    for idx, (head, body) in enumerate(packed[:8], start=1):
        steps = _chunk_bullets(body, fallback_steps)
        stmt = _short_summary(steps[0] if steps else body, 120)
        sub = (head or _short_summary(body, 22))[:24]
        if sub == title:
            sub = f"要点{idx}"
        chunks.append({
            "subtitle": sub, "statement": stmt, "steps": steps,
            "text": body[:_CHUNK_MAX], "group_tag": tag,
        })
    return chunks


def wire_chunk_siblings(groups: list[list[BrainCard]]) -> None:
    """Link adjacent atomic chunks from the same record via topic-reinforced edges."""
    for siblings in groups:
        if len(siblings) < 2:
            continue
        for i, cur in enumerate(siblings):
            for other in (siblings[i - 1] if i > 0 else None,
                          siblings[i + 1] if i + 1 < len(siblings) else None):
                if other is None:
                    continue
                existing = {(r.relation_type, r.target_id) for r in cur.relations}
                if ("EXEMPLIFIES", other.id) not in existing:
                    cur.relations.append(
                        CardRelation("EXEMPLIFIES", other.id, "同文档切分关联块")
                    )


def _doc_group_key(citation_id: str) -> str:
    if citation_id.startswith("document:"):
        parts = citation_id.split(":")
        return ":".join(parts[:3]) if len(parts) >= 4 else ""
    if "#" in citation_id:
        return citation_id.split("#", 1)[0]
    return ""


def link_document_chunks(
    cards: list[BrainCard],
    records: list[RawKnowledgeRecord],
) -> None:
    """Link multi-passage cards from the same document and visibility via tag and edges."""
    rec_by_cite = {r.citation_id: r for r in records}
    groups: dict[tuple[str, str], list[BrainCard]] = defaultdict(list)
    for card in cards:
        if card.card_type not in ("policy_rule", "case_summary") or not card.kb_citation_ids:
            continue
        doc_key = _doc_group_key(card.kb_citation_ids[0])
        if doc_key:
            groups[(doc_key, card.tags.visibility)].append(card)

    sibling_groups: list[list[BrainCard]] = []
    for group in groups.values():
        if len(group) < 2:
            continue
        first_rec = rec_by_cite.get(group[0].kb_citation_ids[0])
        base_title = first_rec.title if first_rec else group[0].title.split(" · ", 1)[0]
        tag = _doc_tag(base_title)
        for card in group:
            if tag and tag not in card.tags.topics:
                card.tags.topics.append(tag)
            rec = rec_by_cite.get(card.kb_citation_ids[0])
            if rec and card.title == base_title and " · " in rec.locator:
                sec = rec.locator.split(" · ", 1)[1].strip()
                if sec and sec != base_title:
                    card.title = f"{base_title} · {sec}"[:96]
        sibling_groups.append(group)
    wire_chunk_siblings(sibling_groups)
