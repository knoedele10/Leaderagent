"""Extract 7 cognitive card types and cross-card relations from KB records."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Mapping

from .archetypes import detect_archetypes, synthesize_archetype_cards
from .case_distiller import CaseDistillations, CaseDistiller
from .fact_chunker import link_document_chunks, split_knowledge_chunks, wire_chunk_siblings
from .kb_reader import RawKnowledgeRecord
from .llm_client import OllamaJsonClient
from .models import BrainCard, CardRelation, CardTags, compute_confidence, utc_now_iso
from .record_hygiene import META_MANIFEST, RAW_CHAT, HygieneReport, hygiene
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


def _kind_mapping(kind: str, role: str = "") -> tuple[str, str, str, str]:
    if kind == "judgment":
        return "judgment", "SELF", "决策原则", "interview"
    if kind == "case" or (kind == "fact" and role == RAW_CHAT):
        return "case_summary", "CASE", "习惯", "document"
    return "policy_rule", "RULE", "业务事实" if kind == "fact" else "决策原则", "document"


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
    report: HygieneReport,
    distiller: CaseDistiller | CaseDistillations | None,
) -> tuple[list[BrainCard], list[RawKnowledgeRecord], bool]:
    cards: list[BrainCard] = []
    kept_records: list[RawKnowledgeRecord] = []
    cases: dict[str, tuple[RawKnowledgeRecord, BrainCard]] = {}
    entity_cards: dict[str, BrainCard] = {}
    entity_sources: dict[str, list[str]] = defaultdict(list)
    counters: dict[str, int] = defaultdict(int)
    chunk_groups: list[list[BrainCard]] = []

    for rec in records:
        outcome = hygiene(rec.title, rec.text)
        role = str(outcome["role"])
        if not outcome["keep"]:
            if role == META_MANIFEST:
                report.dropped_meta += 1
            else:
                report.quarantined_voucher += 1
                report.quarantined_ids.append(rec.citation_id)
            continue
        cleaned = str(outcome["cleaned_text"])
        kept_records.append(rec)
        base_steps = list(outcome["steps"]) or extract_steps(cleaned)
        chunks = split_knowledge_chunks(rec.title, cleaned, rec.kind, role, base_steps)
        report.kept += 1
        report.dropped_noisy_lines += int(outcome["dropped_noisy"])
        report.deduped_steps += int(outcome["deduped"])
        card_type, prefix, category, source_level = _kind_mapping(rec.kind, role)
        counters[prefix] += 1
        base_num = f"{prefix}-{counters[prefix]:04d}"
        vis = rec.visibility if rec.visibility in ("public", "private") else "public"
        conditions, exclusions, decisive = extract_conditions(rec)
        scenario = str(rec.rule.get("scenario", "")) if isinstance(rec.rule, dict) else ""
        notes = [*exclusions]
        if rec.context and rec.context not in notes:
            notes.append(rec.context)
        boundary = "；".join(notes) if notes else ""
        siblings: list[BrainCard] = []

        for idx, chunk in enumerate(chunks, start=1):
            c_text, c_steps = str(chunk["text"]), list(chunk["steps"])
            c_sub, g_tag = str(chunk["subtitle"]), str(chunk["group_tag"])
            c_title = f"{rec.title} · {c_sub}" if len(chunks) > 1 and c_sub else rec.title
            card_id = f"{base_num}-C{idx}" if len(chunks) > 1 else base_num
            full_text = "\n".join(p for p in (c_title, rec.context, c_text) if p)
            topics = detect_topics(full_text, category=rec.category, scenario=scenario)
            if g_tag and g_tag not in topics:
                topics = [*topics, g_tag]
            scenes = detect_scenes(full_text, category=rec.category, scenario=scenario)
            relations: list[CardRelation] = []
            for ent in detect_entities_in_text(full_text):
                ent_id = str(ent["id"])
                relations.append(CardRelation("INVOLVES_ENTITY", ent_id))
                entity_sources[ent_id].append(rec.citation_id)
                entity_cards.setdefault(ent_id, _make_entity_card(ent, rec.citation_id, now_iso))
            card = BrainCard(
                id=card_id, card_type=card_type, title=c_title[:96],
                statement=str(chunk["statement"]),
                cue=f"涉及{'、'.join(scenes)}场景，且{rec.locator or '命中对应规则'}",
                response=c_text, steps=c_steps, conditions=conditions, exclusions=exclusions,
                decisive_conditions=decisive, boundary_note=boundary,
                tags=CardTags(
                    category=category, stability="相对稳定", visibility=vis,
                    question_types=detect_question_types(rec.kind, full_text),
                    topics=topics, scenes=scenes, archetypes=detect_archetypes(full_text),
                    risks=detect_risks(full_text),
                ),
                relations=relations, kb_citation_ids=[rec.citation_id, *rec.source_citation_ids],
                quote=rec.text, status="confirmed" if rec.status == "reviewed" else "unconfirmed",
                confidence=compute_confidence(source_level, confirmed=rec.status == "reviewed"),
                updated_at=now_iso,
            ).validate_and_normalize()
            cards.append(card)
            siblings.append(card)
            if distiller is not None and card_type == "case_summary" and role == RAW_CHAT and vis == "public":
                cases[rec.citation_id] = (rec, card)
        chunk_groups.append(siblings)

    wire_chunk_siblings(chunk_groups)
    link_document_chunks(cards, kept_records)

    distilled = distiller(
        [rec for rec, _ in cases.values()], {cid: card.response for cid, (_, card) in cases.items()},
    ) if callable(distiller) and cases else distiller
    used_distiller = False
    if isinstance(distilled, Mapping):
        for cid, (_, card) in cases.items():
            if result := distilled.get(cid):
                card.statement, card.steps = result["statement"], list(result["steps"])
                card.case_distilled = True
                used_distiller = True

    public_ids = {r.citation_id for r in records if r.visibility == "public" and r.status == "reviewed"}
    for ent_id, ent_card in entity_cards.items():
        ent_card.kb_citation_ids = list(dict.fromkeys(entity_sources[ent_id]))
        if not public_ids.intersection(ent_card.kb_citation_ids):
            ent_card.tags.visibility = "private"
        cards.append(ent_card.validate_and_normalize())
    return cards, kept_records, used_distiller


def _norm_vals(val: object) -> set[str]:
    items = val if isinstance(val, list) else [val] if isinstance(val, str) else []
    return {str(v).strip().casefold() for v in items if str(v).strip()}


def _rules_overlap(rule_a: dict, rule_b: dict) -> bool:
    app_a = rule_a.get("appliesWhen") or {}
    app_b = rule_b.get("appliesWhen") or {}
    for key in set(app_a) & set(app_b):
        if not (_norm_vals(app_a[key]) & _norm_vals(app_b[key])):
            return False
    for r_self, app_other in ((rule_a, app_b), (rule_b, app_a)):
        for exc in r_self.get("exclusions") or []:
            if isinstance(exc, dict) and exc and all(
                (_norm_vals(app_other.get(k)) & _norm_vals(v)) for k, v in exc.items()
            ):
                return False
    return True


def _wire_dynamic_relations(
    cards: list[BrainCard],
    records: list[RawKnowledgeRecord] | None = None,
) -> None:
    non_entities = [c for c in cards if c.card_type != "entity"]
    rec_by_cite = {r.citation_id: r for r in (records or [])}

    # 0. 结构化条款 rule.decision 同场景/事项/key 不同 outcome 且非互斥条件 -> CONFLICTS
    ruled: list[tuple[BrainCard, dict]] = []
    for card in non_entities:
        if card.card_type != "policy_rule" or not card.kb_citation_ids:
            continue
        rule = getattr(rec_by_cite.get(card.kb_citation_ids[0]), "rule", None)
        if isinstance(rule, dict) and isinstance(rule.get("decision"), dict):
            ruled.append((card, rule))
    for i, (card_a, rule_a) in enumerate(ruled):
        dec_a = rule_a["decision"]
        key_a = (rule_a.get("scenario"), rule_a.get("task") or "", dec_a.get("key"))
        for card_b, rule_b in ruled[i + 1 :]:
            dec_b = rule_b["decision"]
            key_b = (rule_b.get("scenario"), rule_b.get("task") or "", dec_b.get("key"))
            if key_a == key_b and dec_a.get("outcome") != dec_b.get("outcome") and _rules_overlap(rule_a, rule_b):
                note = f"同场景结构化条款决定 {dec_a.get('key')} 存在冲突口径"
                card_a.relations.append(CardRelation("CONFLICTS", card_b.id, note))
                card_b.relations.append(CardRelation("CONFLICTS", card_a.id, note))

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
    report_out: dict | None = None,
    *,
    distiller: CaseDistiller | CaseDistillations | None = None,
    extractor_mode: str | None = None,
) -> tuple[list[BrainCard], str]:
    """Distill KB records into all 7 card types, mother principles, and relations."""
    now_iso = utc_now_iso()
    report = HygieneReport()
    base_cards, kept_records, used_distiller = _build_base_cards(records, now_iso, report, distiller)
    _wire_dynamic_relations(base_cards, records)
    public_records = [r for r in kept_records if r.visibility == "public" and r.status == "reviewed"]
    public_cards = [c for c in base_cards if c.tags.visibility == "public" and c.status == "confirmed"]
    arch_cards, arch_mode = synthesize_archetype_cards(public_cards, llm_client, mode, now_iso)
    frameworks = build_framework_cards(public_cards, now_iso)
    all_core = [*base_cards, *arch_cards, *frameworks]
    style_card, style_mode = build_style_card(public_records, llm_client, mode, now_iso)
    skills = build_skill_cards([*public_cards, *arch_cards, *frameworks], style_card.id, now_iso)
    synthesis_mode = "ollama_llm" if "ollama_llm" in (arch_mode, style_mode) else "rule"
    if report_out is not None:
        report_out.update(report.as_dict())
    actual_mode = (extractor_mode or "llm") if used_distiller or synthesis_mode == "ollama_llm" else "rule"
    return [*all_core, style_card, *skills], actual_mode
