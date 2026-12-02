"""Extract 7 cognitive card types and cross-card relations from KB records."""

from __future__ import annotations

from collections import defaultdict

from .archetypes import detect_archetypes, synthesize_archetype_cards
from .kb_reader import RawKnowledgeRecord
from .llm_client import OllamaJsonClient
from .models import BrainCard, CardRelation, CardTags, compute_confidence, utc_now_iso
from .synthesizer import build_framework_cards, build_skill_cards, build_style_card
from .tag_rules import (
    detect_entities_in_text,
    detect_question_types,
    detect_risks,
    detect_scenes,
    detect_topics,
    extract_conditions,
    extract_steps,
)


def _kind_mapping(kind: str) -> tuple[str, str, str, str]:
    if kind == "judgment":
        return "judgment", "SELF", "决策原则", "interview"
    if kind == "case":
        return "case_summary", "CASE", "习惯", "document"
    return "policy_rule", "RULE", "决策原则", "document"


def _make_entity_card(ent: dict[str, object], cite_id: str, now_iso: str) -> BrainCard:
    subtype = str(ent["subtype"])
    aliases = list(ent["aliases"])  # type: ignore[arg-type]
    full_text = f"{ent['title']} {ent['statement']}"
    return BrainCard(
        id=str(ent["id"]),
        card_type="entity",
        title=str(ent["title"]),
        statement=str(ent["statement"]),
        cue=f"问题涉及 {', '.join(aliases)}",
        response=str(ent["statement"]),
        entity_subtype=subtype,
        aliases=aliases,
        tags=CardTags(
            category="专长" if subtype == "project" else "习惯",
            stability="相对稳定",
            visibility="public",
            question_types=["流程制度", "决策取舍"],
            topics=list(ent["topics"]),  # type: ignore[arg-type]
            scenes=list(ent["scenes"]),  # type: ignore[arg-type]
            archetypes=detect_archetypes(full_text),
            risks=[],
        ),
        kb_citation_ids=[cite_id],
        status="confirmed",
        confidence=compute_confidence("document", confirmed=True),
        updated_at=now_iso,
    )


def _build_base_cards(
    records: list[RawKnowledgeRecord],
    now_iso: str,
) -> list[BrainCard]:
    cards: list[BrainCard] = []
    entity_cards: dict[str, BrainCard] = {}
    entity_sources: dict[str, list[str]] = defaultdict(list)
    counters: dict[str, int] = defaultdict(int)

    for rec in records:
        full_text = f"{rec.title}\n{rec.text}"
        topics = detect_topics(full_text)
        scenes = detect_scenes(full_text)
        archetypes = detect_archetypes(full_text)
        risks = detect_risks(full_text)
        qtypes = detect_question_types(rec.kind, full_text)
        conditions, exclusions, decisive = extract_conditions(rec)
        steps = extract_steps(rec.text)

        card_type, prefix, category, source_level = _kind_mapping(rec.kind)
        counters[prefix] += 1
        card_id = f"{prefix}-{counters[prefix]:04d}"

        relations: list[CardRelation] = []
        for ent in detect_entities_in_text(full_text):
            ent_id = str(ent["id"])
            relations.append(CardRelation("INVOLVES_ENTITY", ent_id))
            entity_sources[ent_id].append(rec.citation_id)
            if ent_id not in entity_cards:
                entity_cards[ent_id] = _make_entity_card(ent, rec.citation_id, now_iso)

        vis = rec.visibility if rec.visibility in ("public", "private") else "public"
        boundary = "；".join(exclusions) if exclusions else ""
        card = BrainCard(
            id=card_id,
            card_type=card_type,
            title=rec.title,
            statement=steps[0] if steps else rec.title,
            cue=f"涉及{'、'.join(scenes)}场景，且{rec.locator or '命中对应规则'}",
            response=rec.text,
            steps=steps,
            conditions=conditions,
            exclusions=exclusions,
            decisive_conditions=decisive,
            boundary_note=boundary,
            tags=CardTags(
                category=category,
                stability="相对稳定",
                visibility=vis,
                question_types=qtypes,
                topics=topics,
                scenes=scenes,
                archetypes=archetypes,
                risks=risks,
            ),
            relations=relations,
            kb_citation_ids=[rec.citation_id, *rec.source_citation_ids],
            quote=rec.text,
            status="confirmed" if rec.status == "reviewed" else "unconfirmed",
            confidence=compute_confidence(source_level, confirmed=rec.status == "reviewed"),
            updated_at=now_iso,
        ).validate_and_normalize()
        cards.append(card)

    public_ids = {r.citation_id for r in records if r.visibility == "public" and r.status == "reviewed"}
    for ent_id, ent_card in entity_cards.items():
        ent_card.kb_citation_ids = list(dict.fromkeys(entity_sources[ent_id]))
        if not public_ids.intersection(ent_card.kb_citation_ids):
            ent_card.tags.visibility = "private"
        cards.append(ent_card.validate_and_normalize())
    return cards


def _wire_dynamic_relations(cards: list[BrainCard]) -> None:
    non_entities = [c for c in cards if c.card_type != "entity"]

    # 1. 条件窄化制度 EXCEPTION_OF 同主题宽泛/通用制度
    broad_policies = [
        c for c in non_entities
        if c.card_type == "policy_rule"
        and c.conditions.get("campus") == "all"
        and c.conditions.get("format") == "any"
    ]
    for card in non_entities:
        if card.card_type != "policy_rule" or card in broad_policies:
            continue
        has_narrow_fmt = card.conditions.get("format") in ("online", "offline")
        has_narrow_campus = isinstance(card.conditions.get("campus"), list)
        if not (has_narrow_fmt or has_narrow_campus):
            continue
        for gen in broad_policies:
            if set(card.tags.scenes) & set(gen.tags.scenes):
                card.relations.append(
                    CardRelation("EXCEPTION_OF", gen.id, "具体校区或形式细则覆盖通用核对")
                )

    # 2. 同原型内「特批/允许」案例 vs 「驳回/严禁」案例自动建立 CONFLICTS 边
    promo_cards = [c for c in non_entities if "合同外权益与费用让渡" in c.tags.archetypes]
    approved_cases = [
        c for c in promo_cards
        if c.card_type == "case_summary" and ("特批" in c.title or "赠送" in c.response)
    ]
    rejected_cases = [
        c for c in promo_cards
        if c.card_type == "case_summary" and ("驳回" in c.title or "未获批准" in c.response)
    ]
    for a_card in approved_cases:
        for b_card in rejected_cases:
            a_card.relations.append(
                CardRelation("CONFLICTS", b_card.id, "历史特批与常规驳回口径冲突")
            )
            b_card.relations.append(
                CardRelation("CONFLICTS", a_card.id, "常规驳回与历史特批口径冲突")
            )

    # 3. 案例与制度印证（EXEMPLIFIES）对应判断原则
    judgments = [c for c in non_entities if c.card_type == "judgment"]
    for j_card in judgments:
        for other in non_entities:
            if other.id == j_card.id or other.card_type == "judgment":
                continue
            shared_topics = set(j_card.tags.topics) & set(other.tags.topics)
            if not shared_topics:
                continue
            if other in rejected_cases or j_card.tags.visibility == "private":
                other.relations.append(
                    CardRelation("EXEMPLIFIES", j_card.id, f"围绕「{'/'.join(sorted(shared_topics))}」互相强化")
                )


def extract_cards_from_records(
    records: list[RawKnowledgeRecord],
    mode: str = "auto",
    llm_client: OllamaJsonClient | None = None,
) -> tuple[list[BrainCard], str]:
    """Distill KB records into all 7 card types, mother principles, and relations."""
    now_iso = utc_now_iso()
    base_cards = _build_base_cards(records, now_iso)
    _wire_dynamic_relations(base_cards)
    public_records = [r for r in records if r.visibility == "public" and r.status == "reviewed"]
    public_cards = [c for c in base_cards if c.tags.visibility == "public" and c.status == "confirmed"]
    arch_cards, arch_mode = synthesize_archetype_cards(public_cards, llm_client, mode, now_iso)
    frameworks = build_framework_cards(public_cards, now_iso)
    all_core = [*base_cards, *arch_cards, *frameworks]
    style_card, style_mode = build_style_card(public_records, llm_client, mode, now_iso)
    skills = build_skill_cards([*public_cards, *arch_cards, *frameworks], style_card.id, now_iso)
    extractor_mode = "ollama_llm" if "ollama_llm" in (arch_mode, style_mode) else "rule"
    return [*all_core, style_card, *skills], extractor_mode
