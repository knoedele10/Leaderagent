"""Hybrid graph retrieval with hop-aware scores and source-separated guidance."""

from __future__ import annotations

from collections import defaultdict, deque
from typing import Any

from .graph_scoring import RISK_COSINE, rank_score, score_cards, select_seeds
from .models import GraphEdge, KnowledgeGraph
from .runtime_view import card_rule_exclusions, case_context_conditions, scope_missing, visible_graph
from .tag_rules import detect_risks

GUARDRAIL_RELATIONS = frozenset({"EXCEPTION_OF", "CONFLICTS", "SUPERSEDES"})
HIGH_RISK_FLAGS = frozenset({"money", "personnel", "external_commitment", "irreversible"})


def _norm(value: object) -> str:
    return str(value).strip().casefold()


def _anchor_allowed(ref: str, anchors: dict[str, dict[str, Any]], known: dict[str, str]) -> bool:
    anchor = anchors.get(ref)
    if not anchor or anchor.get("visibility") != "public":
        return False
    rule = anchor.get("rule")
    if not isinstance(rule, dict):
        return True
    for key, vals in (rule.get("appliesWhen") or {}).items():
        if key in known and isinstance(vals, list) and vals:
            if _norm(known[key]) not in {_norm(v) for v in vals}:
                return False
    for exc in rule.get("exclusions") or []:
        if isinstance(exc, dict) and exc and all(
            k in known and _norm(known[k]) in {_norm(v) for v in (vs or [])} for k, vs in exc.items()
        ):
            return False
    return True


def is_context_precedent(card: dict[str, Any]) -> bool:
    """Only an isolated, scoped case source may travel as an analogy across sites."""
    return (card["id"].startswith("CASE-") and card["card_type"] == "case_summary"
            and bool(card.get("case_context_conditions")))


def _transfer_candidates(mode: str, cards: list[dict[str, Any]]) -> list[dict[str, Any]]:
    mothers = [c for c in cards if c["card_type"] in ("judgment", "framework")
               and (mode != "analogical" or c["match_score"]["total"] >= 2.2)]
    mothers.sort(key=lambda c: not c["id"].startswith("LOCAL-"))
    if mothers or mode != "analogical":
        return mothers[:4]
    return [c for c in cards if c["card_type"] in ("case_summary", "policy_rule")
            and c["match_score"]["hop"] == 0 and c["match_score"]["total"] >= 2.2][:4]


def _build_transfer_guidance(
    match_mode: str, candidates: list[dict[str, Any]], matched_cards: list[dict[str, Any]],
    matched_skills: list[dict[str, Any]], kb_citation_ids: list[str], kb_anchors: dict[str, dict[str, Any]],
    guardrail_alerts: list[dict[str, str]],
) -> dict[str, Any]:
    principles = [{"card_id": c["id"], "title": c["title"], "statement": c["statement"],
                   "steps": c.get("steps", []), "card_type": c["card_type"]} for c in candidates]
    boundaries = list(dict.fromkeys(c["boundary_note"] for c in [*matched_cards, *matched_skills]
                                     if c.get("boundary_note")))
    if match_mode == "analogical" and not boundaries:
        boundaries.append("只迁移处置方法，不套用原案金额、日期、地址或条款。")
    refs = [{"citation_id": cid, "title": str(kb_anchors.get(cid, {}).get("title", cid))} for cid in kb_citation_ids]
    return {
        "has_direct_precedent": match_mode == "direct",
        "has_conflicts": any(a["edge_type"] == "CONFLICTS" for a in guardrail_alerts),
        "transferable_principles": principles[:4], "forbidden_hallucinations": boundaries[:5],
        "analogical_references": refs[:5],
    }


def query_graph(
    graph: KnowledgeGraph, query_text: str | None = None, seed_ids: list[str] | None = None,
    hops: int = 2, viewer_role: str = "employee", query_vector: list[float] | None = None,
    card_vectors: dict[str, list[float]] | None = None, conditions: dict[str, str] | None = None,
) -> dict[str, Any]:
    known = conditions or {}
    visible = visible_graph(graph, viewer_role)
    scores, matched_archetypes = score_cards(visible.cards, (query_text or "").strip(), query_vector, card_vectors)
    scoped = {card.id: scope_missing(card, known, exclusions=card_rule_exclusions(card, visible))
              for card in visible.cards}
    eligible = {cid for cid, missing in scoped.items() if missing == set()}
    graph = visible_graph(visible, viewer_role, eligible_ids=eligible)
    seeds, direct_seeds = select_seeds(graph.cards, scores, seed_ids)
    contextual: dict[str, frozenset[str]] = {}
    if not direct_seeds:
        contextual = {card.id: case_context_conditions(card, visible) for card in visible.cards}
        scoped = {
            card.id: scope_missing(
                card, known, context=contextual[card.id], exclusions=card_rule_exclusions(card, visible),
            )
            for card in visible.cards
        }
        eligible = {cid for cid, missing in scoped.items() if missing == set()}
        graph = visible_graph(visible, viewer_role, eligible_ids=eligible)
        seeds, _ = select_seeds(graph.cards, scores, seed_ids)
    candidates = [card for card in visible.cards if scoped[card.id] is not None]
    relevant, _ = select_seeds(candidates, scores, seed_ids)
    by_id = {card.id: card for card in graph.cards}
    substantive_ids = {card.id for card in visible.cards if card.card_type not in ("skill", "style")}
    missing = sorted({
        key
        for cid in relevant
        if cid not in by_id
        and cid in substantive_ids
        and (scores[cid].literal > 0 or not cid.startswith("FW-"))
        and not (direct_seeds and cid.startswith("CASE-"))
        for key in scoped[cid] or ()
    })
    match_mode = "direct" if direct_seeds else "analogical" if seeds else "none"

    adj: dict[str, list[GraphEdge]] = defaultdict(list)
    for edge in graph.edges:
        adj[edge.source].append(edge)
        adj[edge.target].append(edge)
    distances = dict.fromkeys(seeds, 0)
    queue = deque(seeds)
    captured: dict[tuple[str, str, str], GraphEdge] = {}

    def capture(edge: GraphEdge) -> None:
        captured.setdefault((edge.source, edge.target, edge.edge_type), edge)

    while queue:
        curr = queue.popleft()
        next_hop = distances[curr] + 1
        if next_hop > hops:
            continue
        for edge in adj[curr]:
            neighbor = edge.target if edge.source == curr else edge.source
            if neighbor.startswith(("tag:", "kb:")):
                capture(edge)
                continue
            if neighbor not in by_id:
                continue
            capture(edge)
            if neighbor in distances:
                continue
            distances[neighbor] = next_hop
            is_hub = by_id[neighbor].card_type in ("style", "skill") or neighbor.startswith(("SELF-ARCH-", "FW-ARCH-"))
            if not is_hub:
                queue.append(neighbor)

    guards: dict[tuple[str, str, str], dict[str, str]] = {}
    for cid, depth in list(distances.items()):
        for edge in adj[cid]:
            if edge.edge_type not in GUARDRAIL_RELATIONS:
                continue
            other = edge.target if edge.source == cid else edge.source
            if other not in by_id:
                continue
            if other not in distances and depth < hops:
                distances[other] = depth + 1
            if other in distances:
                capture(edge)
            guards[(edge.source, edge.target, edge.edge_type)] = {
                "edge_type": edge.edge_type, "source": edge.source, "target": edge.target, "note": edge.note,
            }

    def sort_key(cid: str) -> tuple:
        total, cosine = rank_score(scores[cid])
        return distances[cid] != 0, -total, -cosine, cid

    matched_skills: list[dict[str, Any]] = []
    matched_cards: list[dict[str, Any]] = []
    private_cards: list[dict[str, Any]] = []
    citations: dict[str, None] = {}
    for cid in sorted(distances, key=sort_key):
        card = by_id[cid]
        item = {**card.to_dict(), "match_score": scores[cid].serialize(distances[cid])}
        if contextual.get(cid):
            item["case_context_conditions"] = sorted(contextual[cid])
        if card.tags.visibility == "private":
            if viewer_role == "leader":
                private_cards.append(item)
            continue
        (matched_skills if card.card_type == "skill" else matched_cards).append(item)
        if match_mode == "direct" and card.card_type in ("skill", "style", "framework"):
            continue
        if match_mode == "direct" and cid.startswith(("SELF-ARCH-", "FW-ARCH-")):
            continue
        citations.update(dict.fromkeys(
            ref for ref in card.kb_citation_ids if _anchor_allowed(ref, graph.kb_anchors, known)
        ))

    query_risks = detect_risks(query_text or "")
    risks = dict.fromkeys(query_risks)
    transfer = _transfer_candidates(match_mode, matched_cards)
    if match_mode == "analogical":
        for option in transfer:
            card = by_id[option["id"]]
            if card.card_type in ("judgment", "framework") or (scores[card.id].cosine or 0.0) >= RISK_COSINE:
                risks.update(dict.fromkeys(card.tags.risks))
    elif match_mode == "direct":
        for cid in seeds:
            risks.update(dict.fromkeys(by_id[cid].tags.risks))
    alerts = list(guards.values())
    blocked = any(a["edge_type"] == "CONFLICTS" for a in alerts) or bool(HIGH_RISK_FLAGS.intersection(risks))
    confidence = "low" if blocked or match_mode == "none" else (
        "high" if any(by_id[cid].card_type == "policy_rule" for cid in direct_seeds) else "medium"
    )
    style_cards = sorted(
        (c for c in visible.cards if c.card_type == "style" and c.tags.visibility == "public"),
        key=lambda c: (not c.id.startswith("LOCAL-"), -c.confidence, c.id),
    )
    style_guidance = [
        (c.statement or c.response).strip()
        for c in style_cards if (c.statement or c.response).strip()
    ][:5]
    return {
        "viewer_role": viewer_role, "match_mode": match_mode, "recommended_confidence": confidence,
        "matched_archetypes": matched_archetypes, "detected_risks": list(risks), "query_risks": query_risks,
        "missing_conditions": missing,
        "used_semantic_index": any(s.cosine is not None for s in scores.values()),
        "seed_ids": seeds, "direct_seed_ids": direct_seeds,
        "matched_skills": matched_skills, "matched_cards": matched_cards, "private_cards": private_cards,
        "style_guidance": style_guidance,
        "guardrail_alerts": alerts, "kb_citation_ids": list(citations),
        "transfer_guidance": _build_transfer_guidance(
            match_mode, transfer, matched_cards, matched_skills, list(citations), graph.kb_anchors, alerts,
        ),
        "subgraph_edges": [edge.to_dict() for edge in captured.values()],
    }
