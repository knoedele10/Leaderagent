"""Derive a role-filtered view before traversal, plus a quarantined low-confidence reference channel."""

from __future__ import annotations

from dataclasses import replace
import re

from .brain_store import BrainStore
from .models import BrainCard, KnowledgeGraph, card_from_dict
from .tag_rules import detect_risks
from .whisper_engine import find_conflicts, high_risk_or_policy


def _norm(value: object) -> str:
    return str(value).strip().casefold()


def _bound_values(card: BrainCard, key: str) -> list[str]:
    value = card.conditions.get(key)
    values = value if isinstance(value, list) else [value]
    return [_norm(item) for item in values if item is not None]


def condition_implied(card: BrainCard, key: str, conditions: dict[str, str]) -> bool:
    """Online delivery needs no physical campus unless the card itself scopes online to a campus."""
    if key != "campus" or _norm(conditions.get("format", "")) != "online":
        return False
    online = "online" in _bound_values(card, "format")
    concrete = any(value not in ("all", "any", "unknown") for value in _bound_values(card, "campus"))
    return not (online and concrete)


def card_rule_exclusions(card: BrainCard, graph: KnowledgeGraph) -> list[dict[str, list[str]]]:
    """Read structured rule exclusions from kb_anchors so runtime filtering matches KnowledgeService."""
    out: list[dict[str, list[str]]] = []
    for cid in card.kb_citation_ids:
        rule = graph.kb_anchors.get(cid, {}).get("rule")
        if not isinstance(rule, dict):
            continue
        for exc in rule.get("exclusions") or []:
            if isinstance(exc, dict) and exc:
                out.append({str(k): [str(v) for v in vals] for k, vals in exc.items() if isinstance(vals, list)})
    return out


def scope_missing(card: BrainCard, conditions: dict[str, str], *, context: frozenset[str] = frozenset(),
                  exclusions: list[dict[str, list[str]]] | None = None) -> set[str] | None:
    """None means a known condition disagrees or triggers an exclusion; a set reports missing conditions."""
    missing = {key for key in card.decisive_conditions
               if key not in context and not conditions.get(key) and not condition_implied(card, key, conditions)}
    for key, expected in card.conditions.items():
        if key in context or expected in ("all", "any", "unknown", None) or condition_implied(card, key, conditions):
            continue
        known = conditions.get(key)
        allowed = [_norm(x) for x in (expected if isinstance(expected, list) else [expected])]
        if not known:
            missing.add(key)
        elif _norm(known) not in allowed:
            return None
    for exc in exclusions or ():
        if not exc:
            continue
        exc_missing: set[str] = set()
        disagreed = False
        for key, vals in exc.items():
            known = conditions.get(key)
            if not known:
                exc_missing.add(key)
            elif _norm(known) not in {_norm(v) for v in vals}:
                disagreed = True
                break
        if disagreed:
            continue
        if not exc_missing:
            return None
        missing.update(exc_missing)
    return missing


def _matches_conditions(
    card: BrainCard, conditions: dict[str, str], exclusions: list[dict[str, list[str]]] | None = None,
) -> bool:
    return scope_missing(card, conditions, exclusions=exclusions) == set()


def case_context_conditions(card: BrainCard, graph: KnowledgeGraph) -> frozenset[str]:
    """Stage 1 case source campus/format describes the historical event, not all future analogies."""
    if card.card_type != "case_summary" or not card.id.startswith("CASE-") or not card.kb_citation_ids:
        return frozenset()
    source = graph.kb_anchors.get(card.kb_citation_ids[0], {})
    if source.get("kind") != "case":
        return frozenset()
    scope = source.get("scope") or {}
    result = set()
    campus = scope.get("campus")
    if isinstance(campus, dict) and campus.get("kind") == "specific":
        names = campus.get("names")
        if isinstance(names, list) and names == card.conditions.get("campus"):
            result.add("campus")
    if scope.get("format") in ("online", "offline") and scope["format"] == card.conditions.get("format"):
        result.add("format")
    return frozenset(result)


def visible_graph(
    graph: KnowledgeGraph, viewer_role: str, conditions: dict[str, str] | None = None,
    *, eligible_ids: set[str] | None = None,
) -> KnowledgeGraph:
    """Exclude private nodes/anchors before scoring, not only from the final card list."""
    privileged = viewer_role == "leader"
    anchors = {cid: row for cid, row in graph.kb_anchors.items() if privileged or row.get("visibility") == "public"}
    hidden_anchors = set(graph.kb_anchors) - set(anchors)
    legacy_synthesis = graph.source_summary.get("legacy_synthesis", False)
    cards = [
        c for c in graph.cards if c.status == "confirmed" and (privileged or c.tags.visibility == "public")
        and (eligible_ids is None or c.id in eligible_ids)
        and not (not privileged and legacy_synthesis and _looks_synthesized(c))
        and (conditions is None or c.card_type in ("skill", "style", "entity")
             or _matches_conditions(c, conditions, card_rule_exclusions(c, graph)))
    ]
    active = {c.id for c in cards}
    nodes = [
        n for n in graph.nodes
        if n.id in active or (n.id.startswith("kb:") and n.id[3:] in anchors) or n.id.startswith("tag:")
    ]
    node_ids = {n.id for n in nodes}
    edges = [e for e in graph.edges if e.source in node_ids and e.target in node_ids]
    visible_cards = []
    for card in cards:
        cites = [cid for cid in card.kb_citation_ids if cid not in hidden_anchors and cid in anchors]
        rels = [rel for rel in card.relations if rel.target_id in active]
        visible_cards.append(replace(card, kb_citation_ids=cites, relations=rels))
    connected = {edge.source for edge in edges} | {edge.target for edge in edges}
    nodes = [node for node in nodes if not node.id.startswith("tag:") or node.id in connected]
    summary = graph.source_summary if privileged else {"card_count": len(cards), "node_count": len(nodes),
                                                       "edge_count": len(edges)}
    return replace(graph, nodes=nodes, edges=edges, cards=visible_cards, kb_anchors=anchors, source_summary=summary)


def _looks_synthesized(card: BrainCard) -> bool:
    return card.card_type in ("skill", "style", "framework") or card.id.startswith("SELF-ARCH-")


def _match_tokens(value: str) -> set[str]:
    runs = re.findall(r"[\u4e00-\u9fff]+|[a-zA-Z]{3,}", value.casefold())
    tokens: set[str] = set()
    for run in runs:
        if run.isascii():
            tokens.add(run)
        else:
            tokens.update(run[i:i + 2] for i in range(len(run) - 1))
    return tokens - {"怎么", "什么", "如果", "可以", "应该", "一般", "是否", "处理", "问题", "时候", "是否"}


def missing_local_conditions(
    graph: KnowledgeGraph, query: str, viewer_role: str, conditions: dict[str, str],
) -> list[str]:
    tokens = _match_tokens(query)
    missing: set[str] = set()
    for card in visible_graph(graph, viewer_role).cards:
        if not card.id.startswith("LOCAL-"):
            continue
        if len(tokens & _match_tokens(f"{card.title} {card.statement}")) < 3:
            continue
        known = {key: expected for key, expected in card.conditions.items() if key in conditions}
        if not _matches_conditions(replace(card, conditions=known, decisive_conditions=[]), conditions):
            continue
        scoped = [key for key, value in card.conditions.items() if value not in ("all", "any", "unknown", None)]
        missing.update(key for key in [*scoped, *card.decisive_conditions]
                       if not conditions.get(key) and not condition_implied(card, key, conditions))
    return sorted(missing)


def provisional_references(
    store: BrainStore, query: str, viewer_role: str,
    conditions: dict[str, str] | None = None, detected_risks: list[str] | None = None,
) -> list[dict]:
    if not query.strip() or detect_risks(query) or high_risk_or_policy(query) or detected_risks:
        return []
    privileged = viewer_role == "leader"
    query_tokens = _match_tokens(query)
    results = []
    for entry in store.data["managed"].values():
        if entry["review"] not in ("promotion_confirm", "directive_confirm"):
            continue
        c = store.effective_card(card_from_dict(entry["card"]))
        if c is None or c.status != "unconfirmed" or c.card_type == "policy_rule" or c.tags.risks:
            continue
        if not privileged and c.tags.visibility != "public":
            continue
        if high_risk_or_policy(f"{c.title} {c.statement}") or not _matches_conditions(c, conditions or {}):
            continue
        common = len(query_tokens & _match_tokens(f"{c.title} {c.statement} {' '.join(c.tags.topics)}"))
        if common >= 2 and not find_conflicts(store, c):
            results.append((common, c.id, {"card_id": c.id, "title": c.title, "statement": c.statement,
                                          "confidence": "low", "status": "unconfirmed", "citeable": False,
                                          "visibility": c.tags.visibility}))
    return [item for _, _, item in sorted(results, key=lambda row: (-row[0], row[1]))[:3]]
