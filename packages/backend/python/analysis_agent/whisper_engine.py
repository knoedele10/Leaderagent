"""Create short review prompts and apply explicit, revision-checked leader decisions."""

from __future__ import annotations

from dataclasses import replace
import re

from .brain_store import BrainStore, card_revision, fingerprint
from .ingestor import identifier, redact
from .models import BrainCard, CardRelation, utc_now_iso
from .triage import normalize_claim, polarity

DECISIONS = ("adopt_new", "keep_old_as_exception", "dismiss")


def _specific(value):
    if isinstance(value, list):
        return set(value)
    return {value} if value not in (None, "", "all", "any", "unknown") else set()


def _covers(outer: BrainCard, inner: BrainCard) -> bool:
    for key, value in outer.conditions.items():
        allowed = _specific(value)
        inside = _specific(inner.conditions.get(key))
        if allowed and (not inside or not inside <= allowed):
            return False
    return not outer.exclusions or set(outer.exclusions) <= set(inner.exclusions)


def _same_scope(a: BrainCard, b: BrainCard) -> bool:
    return all(not _specific(a.conditions[key]) or not _specific(b.conditions[key])
               or _specific(a.conditions[key]) & _specific(b.conditions[key])
               for key in a.conditions.keys() & b.conditions.keys())


def _is_narrower(new: BrainCard, old: BrainCard) -> bool:
    return _covers(old, new) and not _covers(new, old)


def find_conflicts(store: BrainStore, candidate: BrainCard) -> list[BrainCard]:
    entry = store.data["managed"][candidate.id]
    conflicts = []
    for old in store.all_cards().values():
        if old.id == candidate.id or old.status != "confirmed" or not _same_scope(candidate, old):
            continue
        if old.card_type not in ("judgment", "policy_rule"):
            continue
        other = store.data["managed"].get(old.id, {})
        if other.get("review") == "new":
            continue
        if any(rel.relation_type == "EXCEPTION_OF" and rel.target_id == old.id for rel in candidate.relations):
            continue
        claim = other.get("claim_key", normalize_claim(old.statement))
        same_claim = (
            claim == entry["claim_key"] or normalize_claim(old.statement) == normalize_claim(candidate.statement)
        )
        opposite = other.get("position", polarity(old.statement)) != entry["position"]
        if same_claim and opposite:
            conflicts.append(old)
    return sorted(conflicts, key=lambda card: card.id)


def _has_policy(store: BrainStore, candidate: BrainCard) -> bool:
    topic = set(candidate.tags.topics) - {"通用运营"}
    return any(
        card.card_type == "policy_rule" and card.status == "confirmed"
        and set(card.tags.topics) & topic and _same_scope(candidate, card)
        and any(store.data["anchors"].get(cid, {}).get("kind") == "policy" for cid in card.kb_citation_ids)
        for card in store.all_cards().values()
    )


def queue_reviews(store: BrainStore, card_ids: list[str], now: str | None = None) -> list[dict]:
    now = now or utc_now_iso()
    created = []
    for card_id in dict.fromkeys(card_ids):
        entry = store.data["managed"].get(card_id)
        if not entry or entry["review"] != "new":
            continue
        card = store.all_cards()[card_id]
        conflicts = find_conflicts(store, card)
        if conflicts:
            kind = "conflict"
        elif card.tags.risks and card.status != "confirmed" and not _has_policy(store, card):
            kind = "gap_clarify"
        elif card.status != "confirmed":
            kind = "promotion_confirm" if entry["route"] == "inferred" else "directive_confirm"
        else:
            entry["review"] = "confirmed"
            if entry["route"] == "correction":
                source = entry["provenance"][0]
                store.data["decisions"].append({
                    "card_id": card_id, "decision": "attested_correction", "leader_id": source["leader_id"],
                    "note": "受信操作员代录的领导纠偏。", "resolved_at": now,
                    "new_revision": card_revision(card),
                })
            continue
        if card.status == "confirmed":
            card = replace(card, status="unconfirmed", confidence=min(card.confidence, 0.6))
        target = conflicts[0] if len(conflicts) == 1 else None
        whisper_id = f"W-{fingerprint([card_id, kind])[:18]}"
        options = ["adopt_new", "dismiss"]
        if target and not _covers(card, target):
            options = ["keep_old_as_exception", "dismiss"] if _is_narrower(card, target) else ["dismiss"]
        if len(conflicts) > 1 or any(t.card_type == "policy_rule" for t in conflicts):
            options = ["dismiss"]
        prefix = "这条新说法与现行判断冲突，怎么处理" if kind == "conflict" else "这条口径可以长期采用吗"
        whisper = {
            "whisper_id": whisper_id, "kind": kind, "question": f"{prefix}：{card.title}"[:59] + "？",
            "context_summary": card.statement[:180], "card_id": card_id,
            "target_card_id": target.id if target else None,
            "target_revision": card_revision(target) if target else None,
            "conflict_ids": [old.id for old in conflicts], "options": options,
            "status": "pending", "created_at": now,
        }
        store.data["whispers"][whisper_id] = whisper
        store.put_card(card, review=kind, whisper_id=whisper_id)
        created.append(whisper)
    return created


def resolve_whisper(
    store: BrainStore, whisper_id: str, decision: str, leader_id: str, note: str,
    now: str | None = None,
) -> dict:
    leader_id, note = identifier(leader_id, "leader_id"), redact(note)[:600]
    if not leader_id or not note or decision not in DECISIONS:
        raise ValueError("An attested leader_id, decision, and nonempty note are required.")
    whisper = store.data["whispers"].get(whisper_id)
    if whisper is None or whisper["status"] != "pending":
        raise ValueError("Whisper was not found or is already closed.")
    if decision not in whisper["options"]:
        raise ValueError("This decision is unavailable for the selected Whisper.")
    now = now or utc_now_iso()
    all_cards = store.all_cards()
    card = all_cards[whisper["card_id"]]
    target_id = whisper["target_card_id"]
    target = all_cards.get(target_id)
    if decision != "dismiss":
        active_conflicts = find_conflicts(store, card)
        stale_target = target_id and (
            target is None or target.status != "confirmed" or card_revision(target) != whisper["target_revision"]
        )
        if stale_target or {c.id for c in active_conflicts} != set(whisper["conflict_ids"]):
            raise ValueError("The conflicting rule changed; dismiss and submit again against the current rule.")
    replaces = None
    if decision == "dismiss":
        card = replace(card, status="expired", updated_at=now)
        state = "dismissed"
    else:
        relations = list(card.relations)
        if target and decision == "adopt_new":
            if not _covers(card, target):
                raise ValueError("A replacement cannot retire the old rule outside the new rule's scope.")
            replaces = target.id
            store.remember(target)
            relations.append(CardRelation("SUPERSEDES", target.id))
        elif target and decision == "keep_old_as_exception":
            if not _is_narrower(card, target):
                raise ValueError("An exception must have explicitly narrower conditions than the existing rule.")
            relations.append(CardRelation("EXCEPTION_OF", target.id))
        if target and target.tags.visibility == "private" and card.tags.visibility == "public":
            card = replace(card, tags=replace(card.tags, visibility="private"))
        card = replace(card, status="confirmed", confidence=max(0.85, card.confidence), relations=relations,
                       updated_at=now)
        state = "resolved"
    store.put_card(card, review="confirmed" if state == "resolved" else "dismissed")
    whisper.update(status=state, resolved_at=now)
    result = {
        "whisper_id": whisper_id, "card_id": card.id, "target_card_id": target_id,
        "target_revision": whisper["target_revision"], "new_revision": card_revision(card),
        "replaces": replaces, "decision": decision, "leader_id": leader_id, "note": note, "resolved_at": now,
    }
    store.data["decisions"].append(result)
    return result


def high_risk_or_policy(query: str) -> bool:
    return bool(re.search(
        r"制度|规章|规定|流程|条款|政策|章程|审批|合规|金额|退款|付款|报销|报酬|工资|薪酬|奖金|报价|收费|价格|"
        r"解雇|裁员|辞职|任免|录用|录取|招聘|绩效|转账|支付|汇款|合同|对外发|发给客户|发给家长|作废|删除|销毁|"
        r"\b(?:policy|payment|refund|salary|hire|firing|commitment|fee)\b", query, flags=re.I,
    ))
