"""Conflict check and card publishing for confirmed leader interviews."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from .archetypes import detect_archetypes
from .brain_projection import refresh_brain
from .brain_store import BrainStore, card_revision, fingerprint
from .ingestor import identifier, redact
from .models import BrainCard, CardRelation, CardTags, compute_confidence, utc_now_iso
from .semantic_index import OllamaEmbedClient
from .tag_rules import detect_question_types, detect_risks, detect_scenes, detect_topics
from .triage import normalize_claim, polarity
from .whisper_engine import _same_scope

_WORKSPACE = Path(__file__).resolve().parents[4]
_ALLOWED_TARGETS = ("judgment", "case_summary", "style", "entity")
_TARGET_CATEGORY = {
    "judgment": "决策原则", "case_summary": "案例经验",
    "style": "表达习惯", "entity": "偏好",
}
_STOP_WORDS = frozenset({
    "怎么", "什么", "如果", "可以", "应该", "一般", "是否", "处理",
    "问题", "时候", "原则", "情况", "建议", "回复", "同事", "家长",
})


def _tokens(text: str) -> set[str]:
    runs = re.findall(r"[\u4e00-\u9fff]+|[a-zA-Z]{3,}", text.casefold())
    out: set[str] = set()
    for run in runs:
        if run.isascii():
            out.add(run)
        else:
            out.update(run[i:i + 2] for i in range(len(run) - 1))
    return out - _STOP_WORDS


def _clean_conditions(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, val in raw.items():
        if isinstance(key, str) and isinstance(val, str) and val.strip():
            out[identifier(key, "condition")] = redact(val)[:80]
    return out


def _first_sentence(text: str, limit: int = 240) -> str:
    head = re.split(r"[。；;\n]", text.strip(), maxsplit=1)[0].strip()
    return (head or text.strip())[:limit]


def check_interview_conflicts(brain_dir: Path, items: list[dict[str, Any]]) -> dict[str, Any]:
    store = BrainStore(brain_dir)
    cards = [
        c for c in store.all_cards().values()
        if c.status == "confirmed" and c.card_type in ("policy_rule", "judgment", "case_summary")
    ]
    out: dict[str, list[dict[str, Any]]] = {}
    for raw in items[:20]:
        item_id = str(raw.get("id") or "")
        if not item_id or raw.get("disposition") == "discard":
            continue
        title = redact(str(raw.get("title") or ""))[:96]
        cue = redact(str(raw.get("cue") or ""))[:160]
        response = redact(str(raw.get("response") or ""))[:1500]
        conds = _clean_conditions(raw.get("conditions"))
        combined = "\n".join(x for x in (title, cue, response) if x)
        if not combined.strip():
            out[item_id] = []
            continue
        probe = BrainCard(
            id="PROBE", card_type="judgment", title=title or "候选",
            statement=response or title, cue=cue, response=response, conditions=conds,
        )
        claim = normalize_claim(_first_sentence(response or title))
        pos = polarity(response or title)
        toks = _tokens(combined)
        topics = set(detect_topics(combined)) - {"通用运营"}
        matches: list[tuple[bool, float, dict[str, Any]]] = []
        for old in cards:
            if raw.get("target_type") == "style" and old.card_type != "policy_rule":
                continue
            if not _same_scope(probe, old):
                continue
            old_text = f"{old.title}\n{old.statement}"
            old_toks = _tokens(old_text)
            shared = len(toks & old_toks)
            union = len(toks | old_toks) or 1
            jacc = shared / union
            same_claim = bool(claim and claim == normalize_claim(old.statement))
            opposite = pos != polarity(old.statement)
            shared_topics = bool(topics & (set(old.tags.topics) - {"通用运营"}))
            if not (
                same_claim
                or (shared >= 3 and opposite)
                or (shared >= 4 and (jacc >= 0.20 or shared_topics or old.card_type != "case_summary"))
                or (shared >= 1 and shared_topics and opposite and old.card_type != "case_summary")
            ):
                continue
            is_policy = old.card_type == "policy_rule"
            if is_policy:
                reason = "涉及现行正式制度条款（制度不可覆盖，请保留或调整措辞）"
            elif opposite:
                reason = "与已有领导判断方向不一致，请裁决覆盖、设为特例或并存"
            else:
                reason = "与已有卡片主题相近，可覆盖旧原则或保留并存"
            matches.append((
                is_policy,
                (10.0 if same_claim else 0.0) + jacc + shared * 0.1,
                {
                    "card_id": old.id, "card_title": old.title, "card_type": old.card_type,
                    "statement": old.statement[:200], "is_policy": is_policy, "reason": reason,
                },
            ))
        matches.sort(key=lambda item: (not item[0], -item[1], item[2]["card_id"]))
        out[item_id] = [entry for _, _, entry in matches[:3]]
    return {"ok": True, "conflicts": out}


def publish_interview(brain_dir: Path, payload: dict[str, Any], mode: str = "rule") -> dict[str, Any]:
    if mode not in ("rule", "auto"):
        raise ValueError("Publish mode must be rule or auto.")
    leader_id = identifier(payload.get("leader_id"), "leader_id")
    round_code = identifier(payload.get("round_code"), "round_code")
    conv_id = identifier(payload.get("conversation_id"), "conversation_id")
    request_id = identifier(payload.get("request_id"), "request_id")
    raw_items = payload.get("items")
    if not leader_id or not round_code or not conv_id or not isinstance(raw_items, list):
        raise ValueError("leader_id, round_code, conversation_id, and items are required.")
    direction = str(payload.get("direction") or "").strip()
    digest = fingerprint({
        "leader_id": leader_id, "round_code": round_code, "conv": conv_id, "items": raw_items,
    })
    now = utc_now_iso()
    with BrainStore.locked(brain_dir) as store:
        store.initialize()
        prior = store.data["receipts"].get(request_id) if request_id else None
        if prior:
            if prior.get("kind") != "interview_publish" or prior.get("digest") != digest:
                raise ValueError("Request ID was already used for different interview payload.")
            client = OllamaEmbedClient.from_workspace_env(_WORKSPACE) if mode != "rule" else None
            projection = refresh_brain(store, mode=mode, embed_client=client)
            return {**projection, **prior["result"], "duplicate": True}

        all_cards = store.all_cards()
        counts = {"principle": 0, "case": 0, "style": 0, "entity": 0, "discarded": 0}
        card_ids: list[str] = []
        superseded_ids: list[str] = []
        staged_cards: list[tuple[BrainCard, dict[str, str]]] = []
        new_decisions: list[dict[str, Any]] = []

        for raw in raw_items:
            if not isinstance(raw, dict):
                raise ValueError("Each takeaway item must be an object.")
            disp = str(raw.get("disposition") or "principle").strip()
            if disp == "discard":
                counts["discarded"] += 1
                continue
            if disp not in ("principle", "case_only"):
                raise ValueError(f"Unsupported disposition: {disp!r}")
            default_type = "case_summary" if disp == "case_only" else "judgment"
            ctype = str(raw.get("target_type") or default_type).strip()
            if ctype not in _ALLOWED_TARGETS:
                raise ValueError(f"Unsupported target_type: {ctype!r}")

            item_id = str(raw.get("id") or "").strip() or fingerprint(raw)[:12]
            cue = redact(str(raw.get("cue") or ""))[:160]
            response = redact(str(raw.get("response") or ""))[:4000]
            quote = redact(str(raw.get("leader_quote") or ""))[:600]
            if not response:
                raise ValueError("Non-discard takeaway requires response.")
            title = redact(str(raw.get("title") or ""))[:96] or cue[:96] or _first_sentence(response, 64)
            cond_note = redact(str(raw.get("conditions_note") or ""))[:500]
            exc_note = redact(str(raw.get("exceptions_note") or ""))[:500]
            conds = _clean_conditions(raw.get("conditions"))
            vis = str(raw.get("visibility") or "").strip()
            if vis not in ("", "public", "private"):
                raise ValueError("visibility must be public or private.")
            if ctype == "entity" or direction == "people":
                vis = "private"
            elif not vis:
                vis = "public"

            card_id = f"LOCAL-INT-{fingerprint([round_code, item_id, ctype])[:18]}"
            relations: list[CardRelation] = []
            res = str(raw.get("conflict_resolution") or "").strip()
            target_id = str(raw.get("conflict_target_id") or "").strip()
            if res in ("supersede", "exception", "keep_both") and target_id:
                target = all_cards.get(target_id)
                if target is None or target.status != "confirmed":
                    raise ValueError(f"Invalid conflict target card: {target_id}")
                if res == "supersede":
                    if target.card_type == "policy_rule":
                        raise ValueError("Official policy_rule cannot be superseded by interview.")
                    store.remember(target)
                    relations.append(CardRelation("SUPERSEDES", target.id, f"深聊 {round_code} 覆盖"))
                    superseded_ids.append(target.id)
                elif res == "exception":
                    relations.append(CardRelation("EXCEPTION_OF", target.id, cond_note[:120]))
                elif target.card_type == "policy_rule":
                    relations.append(CardRelation("CONFLICTS", target.id, "待核对制度与深聊口径差异"))

            combined = f"{title}\n{cue}\n{response}\n{cond_note}"
            cat = "人物" if ctype == "entity" and vis == "public" else _TARGET_CATEGORY[ctype]
            stmt = response if ctype == "style" else _first_sentence(response, 360)
            card = BrainCard(
                id=card_id, card_type=ctype, title=title, statement=stmt,
                cue=cue or title, response=response,
                steps=[stmt] if ctype == "case_summary" else [],
                conditions=conds, exclusions=[exc_note] if exc_note else [],
                decisive_conditions=[], boundary_note=cond_note,
                entity_subtype="person" if ctype == "entity" else "",
                tags=CardTags(
                    category=cat, stability="相对稳定", visibility=vis,
                    question_types=detect_question_types(ctype, combined),
                    topics=detect_topics(combined), scenes=detect_scenes(combined),
                    archetypes=detect_archetypes(combined), risks=detect_risks(combined),
                ),
                relations=relations, kb_citation_ids=[], quote=quote, status="confirmed",
                confidence=compute_confidence("interview", 1, confirmed=True), updated_at=now,
            ).validate_and_normalize()
            staged_cards.append((card, {
                "source_id": round_code, "leader_id": leader_id,
                "excerpt": quote[:600], "received_at": now,
            }))
            if res == "supersede" and target_id:
                target = all_cards[target_id]
                new_decisions.append({
                    "card_id": card_id, "target_card_id": target.id,
                    "target_revision": card_revision(target), "new_revision": card_revision(card),
                    "replaces": target.id, "decision": "interview_supersede",
                    "leader_id": leader_id, "note": f"深聊 {round_code} 覆盖旧卡", "resolved_at": now,
                })
            card_ids.append(card_id)
            key = "case" if ctype == "case_summary" else "principle" if ctype == "judgment" else ctype
            counts[key] += 1

        for card, prov in staged_cards:
            store.put_card(
                card, review="confirmed", route="interview_confirmed",
                round_code=round_code, conversation_id=conv_id, provenance=[prov],
            )
        store.data["decisions"].extend(new_decisions)
        result = {
            "card_ids": card_ids, "superseded_ids": list(dict.fromkeys(superseded_ids)),
            "counts": counts, "duplicate": False,
        }
        if request_id:
            store.data["receipts"][request_id] = {
                "kind": "interview_publish", "digest": digest, "result": result,
            }
        store.save()
        client = OllamaEmbedClient.from_workspace_env(_WORKSPACE) if mode != "rule" else None
        projection = refresh_brain(store, mode=mode, embed_client=client)
    return {**projection, **result}


def handle_interview_action(action: str, payload: dict[str, Any], brain_dir: Path) -> dict[str, Any]:
    if action == "check_interview_conflicts":
        items = payload.get("items")
        if not isinstance(items, list):
            raise ValueError("items must be a list.")
        return check_interview_conflicts(brain_dir, items)
    if action == "publish_interview":
        mode = str(payload.get("mode", "rule"))
        return publish_interview(brain_dir, payload, mode=mode)
    raise ValueError(f"Unsupported interview action: {action!r}")
