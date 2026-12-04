"""Route directly attested evidence or accumulate independent sources before promotion."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timedelta
import re
from typing import Any

from .archetypes import detect_archetypes
from .brain_store import BrainStore, fingerprint
from .ingestor import Material, Segment
from .kb_reader import RawKnowledgeRecord
from .models import BrainCard, CardTags, compute_confidence, utc_now_iso
from .tag_rules import detect_question_types, detect_risks, detect_scenes, detect_topics, extract_conditions


_RETENTION = timedelta(days=180)
_NEGATED = re.compile(r"不允许|不可以|不应该|不准|不得|严禁|禁止|杜绝|不要|不能|不予|不应|勿|\bnot\s+", re.I)
_DIRECTIVE_HEADER = re.compile(r"^(?:以后|今后|一律|原则上|记住|统一按|我们通常|我们一般)[，,:：\s]*")
_TIMING_CONNECTOR = re.compile(
    rf"(?:的情况下|的时候|时)[，,:：\s]*(?=(?:先|要|应当|应该|需|必须|可|{_NEGATED.pattern}))", re.I,
)


def polarity(text: str) -> str:
    return "deny" if _NEGATED.search(text) else "allow"


def normalize_claim(text: str) -> str:
    cleaned = _TIMING_CONNECTOR.sub("", _DIRECTIVE_HEADER.sub("", text))
    cleaned = _NEGATED.sub("", cleaned)
    cleaned = re.sub(r"^(?:应该|必须|可以|允许|我们|先|要)[，,:：\s]*", "", cleaned)
    return re.sub(r"[\W_]+", "", cleaned, flags=re.UNICODE).casefold()


def _sentence(s: Segment) -> str:
    text = _DIRECTIVE_HEADER.sub("", s.text)
    return re.split(r"[。；\n]", text, maxsplit=1)[0].strip() or text


def _reviewed_anchor(store: BrainStore, segment: Segment) -> dict[str, Any] | None:
    anchor = store.data["anchors"].get(segment.citation_id)
    if anchor and anchor.get("status") == "reviewed" and anchor.get("kind") in ("policy", "fact", "case"):
        return anchor
    return None


def _to_card(
    segment: Segment, card_id: str, anchor: dict[str, Any] | None, now: str, recurrence: int,
) -> BrainCard:
    is_policy = segment.route == "reviewed_document" and anchor is not None and anchor["kind"] == "policy"
    official_case = segment.route == "reviewed_document" and anchor is not None and anchor["kind"] == "case"
    kind = "policy" if is_policy else "case" if segment.route == "case" or official_case else "judgment"
    text = anchor["text"] if segment.route == "reviewed_document" and anchor else segment.text
    doc_title = anchor["title"] if segment.route == "reviewed_document" and anchor else segment.title
    title = doc_title or _sentence(segment)
    # Freeform uploads never become official policy just because their prose sounds authoritative.
    confirmed = segment.route == "correction" or is_policy or official_case
    level = "correction" if segment.route == "correction" else "document" if anchor else (
        "interview" if segment.leader_id and segment.route != "inferred" else "chat_inference"
    )
    record = RawKnowledgeRecord(
        segment.citation_id, kind, title, text, "本地语料", "1", scope=(anchor or {}).get("scope", {}),
    )
    conditions, exclusions, decisive = extract_conditions(record)
    if is_policy:
        final_decisive = decisive
    else:
        conditions.update(segment.conditions)
        final_decisive = list(dict.fromkeys([*decisive, *segment.decisive_conditions]))
    combined = f"{title}\n{text}"
    return BrainCard(
        id=card_id,
        card_type={"policy": "policy_rule", "case": "case_summary", "judgment": "judgment"}[kind],
        title=title[:96], statement=_sentence(replace(segment, text=text))[:1500], cue=title[:96],
        response=text[:6000], conditions=conditions, exclusions=exclusions, decisive_conditions=final_decisive,
        boundary_note=segment.conditions_note if segment.route == 'correction' else '',
        tags=CardTags(
            category="决策原则", visibility=segment.visibility, question_types=detect_question_types(kind, combined),
            topics=detect_topics(combined), scenes=detect_scenes(combined), risks=detect_risks(combined),
            archetypes=detect_archetypes(combined),
        ),
        kb_citation_ids=[segment.citation_id] if anchor else [],
        status="confirmed" if confirmed else "unconfirmed", updated_at=now,
        confidence=compute_confidence(level, recurrence, confirmed=confirmed),
    ).validate_and_normalize()


def expire_candidates(store: BrainStore, now: str) -> list[str]:
    boundary = datetime.fromisoformat(now) - _RETENTION
    expired = []
    for key, candidate in store.data["candidates"].items():
        if candidate["status"] == "counting" and datetime.fromisoformat(candidate["last_seen"]) <= boundary:
            candidate["status"] = "discarded"
            candidate["discarded_at"] = now
            expired.append(key)
    return expired


def _evidence(segment: Segment, material: Material, now: str) -> dict:
    return {
        "source_id": segment.source_id, "material_sha256": material.digest, "kind": material.kind,
        "leader_id": segment.leader_id, "excerpt": segment.text[:600], "received_at": now,
        **({"rationale": segment.rationale} if segment.rationale else {}),
        **({"conditions_note": segment.conditions_note} if segment.conditions_note else {}),
    }


def _signature(segment: Segment) -> tuple[str, str]:
    sentence = _sentence(segment)
    return segment.claim_key or normalize_claim(sentence), (segment.position or polarity(sentence)).casefold()


def _accumulate(
    store: BrainStore, key: str, claim: str, position: str, evidence: dict, now: str,
) -> dict:
    candidates = store.data["candidates"]
    candidate = candidates.get(key)
    if candidate is None or candidate["status"] == "discarded":
        previous = candidate.get("past_windows", []) if candidate else []
        if candidate:
            previous = [*previous, {k: v for k, v in candidate.items() if k != "past_windows"}]
        candidate = {
            "status": "counting", "first_seen": now, "sources": {}, "claim_key": claim,
            "position": position, "past_windows": previous,
        }
        candidates[key] = candidate
    candidate["last_seen"] = now
    if source := evidence["source_id"]:
        counted = any(v["material_sha256"] == evidence["material_sha256"] for v in candidate["sources"].values())
        if not counted:
            candidate["sources"].setdefault(source, evidence)
    else:
        candidate["unattributed"] = evidence
    return candidate


def route_material(store: BrainStore, material: Material, now: str | None = None) -> dict:
    now = now or utc_now_iso()
    expired = expire_candidates(store, now)
    uploads = store.data["uploads"]
    if material.digest in uploads:
        return {"duplicate": True, "expired": expired, "card_ids": [], "counts": material.counts}
    card_ids = []
    skipped = 0
    for segment in material.segments:
        anchor = _reviewed_anchor(store, segment)
        if segment.route == "reviewed_document":
            if not anchor:
                skipped += 1
                continue
            if anchor["kind"] == "policy":
                base = next((card for card in store.all_cards().values()
                             if card.status == "confirmed" and card.kb_citation_ids[:1] == [segment.citation_id]), None)
                if base is not None:
                    card_ids.append(base.id)
                    continue
        if anchor and anchor.get("visibility") != "public":
            segment = replace(segment, visibility="private")
        claim, position = _signature(segment)
        if not claim:
            skipped += 1
            continue
        scope = {**(anchor or {}).get("scope", {}), **segment.conditions}
        key = fingerprint([claim, position, scope, segment.visibility])
        evidence = _evidence(segment, material, now)
        if segment.route == "inferred":
            candidate = _accumulate(store, key, claim, position, evidence, now)
            sources = candidate["sources"]
            if candidate["status"] != "counting" or len(sources) < 3:
                continue
            candidate["status"] = "promoted"
            card_id = f"LOCAL-{key[:24]}"
            candidate["card_id"] = card_id
            evidence_items = list(sources.values())
        else:
            direct_key = fingerprint([key, segment.route, segment.citation_id, segment.source_id, segment.text])
            card_id = f"LOCAL-{direct_key[:24]}"
            evidence_items = [evidence]
            if card_id in store.data["managed"]:
                continue
        card = _to_card(segment, card_id, anchor, now, len(evidence_items))
        store.put_card(card, provenance=evidence_items, claim_key=claim, explicit_claim=bool(segment.claim_key),
                       position=position, route=segment.route, review="new")
        card_ids.append(card.id)
    uploads[material.digest] = {"kind": material.kind, "received_at": now, "counts": material.counts}
    return {"duplicate": False, "expired": expired, "card_ids": card_ids, "counts": material.counts, "skipped": skipped}
