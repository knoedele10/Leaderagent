"""Hybrid literal + archetype + semantic graph query with analogical guidance."""

from __future__ import annotations

from collections import defaultdict, deque
import re
from typing import Any

from .archetypes import detect_archetypes
from .models import BrainCard, GraphEdge, KnowledgeGraph
from .runtime_view import visible_graph
from .semantic_index import cosine_similarity
from .tag_rules import detect_risks

GUARDRAIL_RELATIONS = frozenset({"EXCEPTION_OF", "CONFLICTS", "SUPERSEDES"})
HIGH_RISK_FLAGS = frozenset({"money", "personnel", "external_commitment", "irreversible"})
GENERIC_NOISE_BIGRAMS = frozenset(
    {
        "家长", "客户", "学员", "老师", "顾问", "员工", "领导", "主管", "同事", "我们",
        "怎么", "么回", "如何", "怎样", "什么", "可以", "能不", "不能", "应该", "问题",
        "情况", "这个", "那个", "非常", "有点", "今天", "明天", "最近", "准备", "打算",
        "已经", "需要", "是否", "处理", "回复", "一下", "一点", "觉得", "抱怨", "现在",
        "方面", "规定", "规范", "原则", "案例", "沟通", "说明", "解释", "告诉", "知道",
    }
)
GENERIC_STOP_TOKENS = frozenset(
    {"家长", "客户", "学员", "老师", "顾问", "怎么", "怎么回", "怎么办", "怎么处理"}
)


def _extract_concrete_bigrams(text: str) -> set[str]:
    grams: set[str] = set()
    for seg in re.findall(r"[\u4e00-\u9fa5]{2,}", text):
        for idx in range(len(seg) - 1):
            bg = seg[idx : idx + 2]
            if bg not in GENERIC_NOISE_BIGRAMS:
                grams.add(bg)
    return grams


def _score_card(
    card: BrainCard,
    query: str,
    q_tokens: list[str],
    q_bigrams: set[str],
    q_archetypes: list[str],
    query_vector: list[float] | None,
    card_vectors: dict[str, list[float]] | None,
) -> dict[str, float]:
    topics = [t for t in card.tags.topics if t != "通用运营"]
    scenes = [s for s in card.tags.scenes if s != "常规咨询"]
    core_text = " ".join([card.title, card.statement, " ".join(card.aliases), *topics, *scenes])
    literal = 0.0
    for alias in card.aliases:
        if alias in query:
            literal += 4.5
    for topic in topics:
        if topic in query:
            literal += 3.0
    for tok in q_tokens:
        if tok in core_text:
            literal += 2.0
    literal += min(12.0, len(q_bigrams & _extract_concrete_bigrams(core_text)) * 1.6)

    arch_hits = len(set(q_archetypes) & set(card.tags.archetypes))
    if arch_hits == 0:
        arch_score = 0.0
    elif card.id.startswith(("SELF-ARCH-", "FW-ARCH-")):
        arch_score = arch_hits * 7.5
    elif card.card_type in ("judgment", "framework"):
        arch_score = arch_hits * 5.0
    else:
        arch_score = arch_hits * 3.0

    sem_score = 0.0
    if query_vector and card_vectors and card.id in card_vectors:
        cos = cosine_similarity(query_vector, card_vectors[card.id])
        if cos >= 0.52:
            sem_score = round((cos - 0.50) * 28.0, 3)

    return {
        "literal": round(literal, 3),
        "archetype": round(arch_score, 3),
        "semantic": round(sem_score, 3),
        "total": round(literal + arch_score + sem_score, 3),
    }


def _select_seeds(
    graph: KnowledgeGraph,
    card_by_id: dict[str, BrainCard],
    query_text: str | None,
    seed_ids: list[str] | None,
    query_vector: list[float] | None,
    card_vectors: dict[str, list[float]] | None,
) -> tuple[list[str], str, list[str]]:
    seeds = [sid for sid in (seed_ids or []) if sid in card_by_id]
    seeds = list(dict.fromkeys(seeds))
    if not query_text or not query_text.strip():
        return seeds, ("direct" if seeds else "none"), []

    q = query_text.strip()
    q_tokens = [
        t for t in re.split(r"[\s，。？！?!、,：:；;]+", q)
        if len(t) >= 2 and t not in GENERIC_STOP_TOKENS
    ]
    q_bigrams = _extract_concrete_bigrams(q)
    q_archetypes = detect_archetypes(q)

    scored: list[tuple[float, float, str]] = []
    max_concrete_literal = 0.0
    for card in graph.cards:
        if card.card_type == "style":
            continue
        bd = _score_card(card, q, q_tokens, q_bigrams, q_archetypes, query_vector, card_vectors)
        if card.card_type in ("policy_rule", "case_summary", "entity"):
            max_concrete_literal = max(max_concrete_literal, bd["literal"])
        if bd["total"] >= 2.2:
            scored.append((bd["total"], bd["literal"], card.id))

    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for _tot, _lit, cid in scored[:4]:
        if cid not in seeds:
            seeds.append(cid)

    if not seeds:
        return [], "none", q_archetypes
    mode = "direct" if (max_concrete_literal >= 4.0 or bool(seed_ids)) else "analogical"
    return seeds, mode, q_archetypes


def _build_transfer_guidance(
    match_mode: str,
    matched_cards: list[dict[str, Any]],
    matched_skills: list[dict[str, Any]],
    kb_citation_ids: list[str],
    kb_anchors: dict[str, dict[str, Any]],
    guardrail_alerts: list[dict[str, str]],
) -> dict[str, Any]:
    principles = [
        {"card_id": c["id"], "title": c["title"], "statement": c["statement"], "steps": c.get("steps", [])}
        for c in matched_cards
        if c.get("card_type") in ("judgment", "framework")
    ]
    boundaries: list[str] = []
    for item in [*matched_cards, *matched_skills]:
        bnote = str(item.get("boundary_note", "")).strip()
        if bnote and bnote not in boundaries:
            boundaries.append(bnote)
    if match_mode == "analogical" and not boundaries:
        boundaries.append("允许迁移处置原则与安抚结构，严禁编造具体金额、天数或不存在的制度条文。")
    refs = [
        {"citation_id": cid, "title": str(kb_anchors.get(cid, {}).get("title", cid))}
        for cid in kb_citation_ids
    ]
    return {
        "has_direct_precedent": match_mode == "direct",
        "has_conflicts": any(a["edge_type"] == "CONFLICTS" for a in guardrail_alerts),
        "transferable_principles": principles[:4],
        "forbidden_hallucinations": boundaries[:5],
        "analogical_references": refs[:5],
    }


def query_graph(
    graph: KnowledgeGraph,
    query_text: str | None = None,
    seed_ids: list[str] | None = None,
    hops: int = 2,
    viewer_role: str = "employee",
    query_vector: list[float] | None = None,
    card_vectors: dict[str, list[float]] | None = None,
    conditions: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run hybrid 1-2 hop retrieval with analogical transfer & guardrail alerts."""
    graph = visible_graph(graph, viewer_role, conditions or {})
    card_by_id = {c.id: c for c in graph.cards}
    adj: dict[str, list[GraphEdge]] = defaultdict(list)
    for edge in graph.edges:
        adj[edge.source].append(edge)
        adj[edge.target].append(edge)

    seeds, match_mode, matched_archetypes = _select_seeds(
        graph, card_by_id, query_text, seed_ids, query_vector, card_vectors
    )
    visited_cards: set[str] = set(seeds)
    queue: deque[tuple[str, int]] = deque((sid, 0) for sid in seeds)
    collected_edges: list[GraphEdge] = []
    seen_edges: set[tuple[str, str, str]] = set()

    def record_edge(edge: GraphEdge) -> None:
        key = (edge.source, edge.target, edge.edge_type)
        if key not in seen_edges:
            seen_edges.add(key)
            collected_edges.append(edge)

    while queue:
        curr, depth = queue.popleft()
        if depth >= hops:
            continue
        for edge in adj.get(curr, []):
            neighbor = edge.target if edge.source == curr else edge.source
            if neighbor.startswith(("tag:", "kb:")):
                record_edge(edge)
                continue
            if neighbor not in card_by_id:
                continue
            record_edge(edge)
            if neighbor not in visited_cards:
                visited_cards.add(neighbor)
                nb_card = card_by_id[neighbor]
                is_hub = (
                    nb_card.card_type in ("style", "skill")
                    or neighbor.startswith(("SELF-ARCH-", "FW-ARCH-"))
                )
                if not is_hub:
                    queue.append((neighbor, depth + 1))

    guardrail_alerts: list[dict[str, str]] = []
    for cid in list(visited_cards):
        for edge in adj.get(cid, []):
            if edge.edge_type not in GUARDRAIL_RELATIONS:
                continue
            record_edge(edge)
            other = edge.target if edge.source == cid else edge.source
            if other in card_by_id:
                visited_cards.add(other)
            guardrail_alerts.append(
                {"edge_type": edge.edge_type, "source": edge.source, "target": edge.target, "note": edge.note}
            )

    can_see_private = viewer_role in ("leader", "admin")
    matched_skills: list[dict[str, Any]] = []
    matched_cards: list[dict[str, Any]] = []
    private_cards: list[dict[str, Any]] = []
    kb_citation_ids: list[str] = []

    for cid in visited_cards:
        card = card_by_id.get(cid)
        if not card:
            continue
        if card.tags.visibility == "private":
            if can_see_private:
                private_cards.append(card.to_dict())
            continue
        (matched_skills if card.card_type == "skill" else matched_cards).append(card.to_dict())
        for cite_id in card.kb_citation_ids:
            if graph.kb_anchors.get(cite_id, {}).get("visibility") == "private" and not can_see_private:
                continue
            if cite_id not in kb_citation_ids:
                kb_citation_ids.append(cite_id)

    detected_risks = list(detect_risks(query_text or ""))
    arch_set = set(matched_archetypes)
    for card in [*matched_cards, *private_cards]:
        cid = str(card.get("id", ""))
        if cid not in seeds:
            continue
        card_arches = set(card.get("tags", {}).get("archetypes", []))
        if match_mode == "direct" or cid.startswith(("SELF-ARCH-", "FW-ARCH-")) or (
            card.get("card_type") in ("judgment", "framework") and bool(arch_set & card_arches)
        ):
            for rk in card.get("tags", {}).get("risks", []):
                if rk not in detected_risks:
                    detected_risks.append(rk)

    has_conflict = any(a["edge_type"] == "CONFLICTS" for a in guardrail_alerts)
    has_high_risk = any(rk in HIGH_RISK_FLAGS for rk in detected_risks)
    if match_mode == "none" or has_conflict or has_high_risk:
        rec_conf = "low"
    elif match_mode == "analogical":
        rec_conf = "medium"
    else:
        rec_conf = "high"

    return {
        "viewer_role": viewer_role,
        "match_mode": match_mode,
        "recommended_confidence": rec_conf,
        "matched_archetypes": matched_archetypes,
        "detected_risks": detected_risks,
        "used_semantic_index": bool(query_vector and card_vectors),
        "seed_ids": seeds,
        "matched_skills": matched_skills,
        "matched_cards": matched_cards,
        "private_cards": private_cards,
        "guardrail_alerts": guardrail_alerts,
        "kb_citation_ids": kb_citation_ids,
        "transfer_guidance": _build_transfer_guidance(
            match_mode, matched_cards, matched_skills, kb_citation_ids, graph.kb_anchors, guardrail_alerts
        ),
        "subgraph_edges": [e.to_dict() for e in collected_edges],
    }
