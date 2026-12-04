"""Project public synthesis without reusing text from mixed-visibility legacy prompts."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import replace

from .archetypes import synthesize_archetype_cards
from .brain_store import BrainStore, fingerprint, is_derived_card
from .models import BrainCard, CardRelation, utc_now_iso
from .synthesizer import build_framework_cards, build_skill_cards, build_style_card


def _public_confirmed(cards: list[BrainCard]) -> list[BrainCard]:
    return [card for card in cards if card.status == "confirmed" and card.tags.visibility == "public"]


def _stable_skill_ids(store: BrainStore, skills: list[BrainCard]) -> list[BrainCard]:
    scene_ids = {
        scene: card.id for card in store.all_cards().values() if card.card_type == "skill"
        for scene in card.tags.scenes
    }
    return [replace(card, id=scene_ids.get(scene) or f"SKILL-{fingerprint(scene)[:16]}")
            for card in skills for scene in card.tags.scenes[:1]]


def project_public_synthesis(store: BrainStore, cards: list[BrainCard]) -> list[BrainCard]:
    if not store.data["summary"].get("legacy_synthesis"):
        return cards
    old_derived = {card.id for card in store.all_cards().values() if is_derived_card(card)}
    originals = [
        replace(card, relations=[rel for rel in card.relations if rel.target_id not in old_derived])
        for card in cards if not is_derived_card(card)
    ]
    public = _public_confirmed(originals)
    if not public:
        return originals
    now = utc_now_iso()
    archetypes, _ = synthesize_archetype_cards(public, None, "rule", now)
    frameworks = build_framework_cards(public, now)
    records = [r for r in store.records() if r.visibility == "public" and r.status == "reviewed"]
    style, _ = build_style_card(records, None, "rule", now)
    seed_cards = [card for card in [*public, *archetypes, *frameworks] if not card.id.startswith("LOCAL-")]
    skills = _stable_skill_ids(store, build_skill_cards(seed_cards, style.id, now))
    return [*originals, *archetypes, *frameworks, style, *skills]


def project_skill_links(store: BrainStore, cards: list[BrainCard]) -> list[BrainCard]:
    public = _public_confirmed(cards)
    local_by_scene: dict[str, list[str]] = defaultdict(list)
    for card in public:
        if card.id.startswith("LOCAL-") and card.card_type not in ("entity", "style", "skill"):
            for scene in card.tags.scenes:
                local_by_scene[scene].append(card.id)
    if not local_by_scene:
        return cards
    existing = {scene for card in public if card.card_type == "skill" for scene in card.tags.scenes}
    missing = local_by_scene.keys() - existing
    extra = []
    if missing:
        style_id = next((card.id for card in public if card.card_type == "style"), None)
        generated = build_skill_cards(public, style_id, utc_now_iso())
        occupied = {card.id for card in cards}
        for card in _stable_skill_ids(store, generated):
            if not set(card.tags.scenes) & missing:
                continue
            cid = card.id if card.id not in occupied else f"SKILL-PUBLIC-{fingerprint(card.tags.scenes)[:16]}"
            extra.append(replace(card, id=cid, response="先核对依据与适用条件。", steps=[],
                                 boundary_note="", kb_citation_ids=[]))
    return [_link_local(card, local_by_scene) for card in [*cards, *extra]]


def _link_local(card: BrainCard, local_by_scene: dict[str, list[str]]) -> BrainCard:
    if card.card_type != "skill" or card.status != "confirmed" or card.tags.visibility != "public":
        return card
    targets = {rel.target_id for rel in card.relations if rel.relation_type == "ORCHESTRATES"}
    additions = sorted({target for scene in card.tags.scenes for target in local_by_scene[scene]} - targets)
    return replace(card, relations=[*card.relations, *(CardRelation("ORCHESTRATES", cid) for cid in additions)])
