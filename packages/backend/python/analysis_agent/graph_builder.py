"""Build knowledge graph with archetype bridges and semantic index summary."""

from __future__ import annotations

from typing import Any

from .graph_query import query_graph
from .kb_reader import RawKnowledgeRecord
from .models import (
    BrainCard,
    CARD_TYPES,
    GraphEdge,
    GraphNode,
    KnowledgeGraph,
    utc_now_iso,
)


def build_knowledge_graph(
    cards: list[BrainCard],
    records: list[RawKnowledgeRecord],
    source_mode: str,
    extractor_mode: str = "rule",
    embedding_mode: str = "disabled",
) -> KnowledgeGraph:
    """Assemble multi-layer KnowledgeGraph including tag:archetype bridge nodes."""
    nodes_by_id: dict[str, GraphNode] = {}
    edges_seen: set[tuple[str, str, str, str]] = set()
    edges: list[GraphEdge] = []

    def add_node(node: GraphNode) -> None:
        if node.id not in nodes_by_id:
            nodes_by_id[node.id] = node

    def add_edge(src: str, dst: str, etype: str, note: str = "") -> None:
        key = (src, dst, etype, note)
        if key not in edges_seen:
            edges_seen.add(key)
            edges.append(GraphEdge(source=src, target=dst, edge_type=etype, note=note))

    kb_anchors: dict[str, dict[str, Any]] = {}
    for rec in records:
        kb_anchors[rec.citation_id] = rec.to_anchor_dict()
        add_node(
            GraphNode(
                id=f"kb:{rec.citation_id}",
                node_type="kb_citation",
                label=rec.title,
                visibility=rec.visibility,
                metadata={
                    "citation_id": rec.citation_id,
                    "kind": rec.kind,
                    "locator": rec.locator,
                },
            )
        )

    for card in cards:
        add_node(
            GraphNode(
                id=card.id,
                node_type=card.card_type,
                label=card.title,
                visibility=card.tags.visibility,
                metadata={
                    "category": card.tags.category,
                    "confidence": card.confidence,
                    "status": card.status,
                    "archetypes": card.tags.archetypes,
                    "risks": card.tags.risks,
                },
            )
        )

        for cid in card.kb_citation_ids:
            anchor_id = f"kb:{cid}"
            if anchor_id not in nodes_by_id:
                vis = "private" if "private" in cid else "public"
                add_node(
                    GraphNode(
                        id=anchor_id,
                        node_type="kb_citation",
                        label=cid,
                        visibility=vis,
                        metadata={"citation_id": cid},
                    )
                )
            add_edge(card.id, anchor_id, "EVIDENCED_BY")

        for topic in card.tags.topics:
            tnode = f"tag:topic:{topic}"
            add_node(GraphNode(id=tnode, node_type="topic", label=topic))
            add_edge(card.id, tnode, "APPLIES_TO_TOPIC")

        for scene in card.tags.scenes:
            snode = f"tag:scene:{scene}"
            add_node(GraphNode(id=snode, node_type="scene", label=scene))
            add_edge(card.id, snode, "APPLIES_TO_SCENE")

        for arch in card.tags.archetypes:
            anode = f"tag:archetype:{arch}"
            add_node(GraphNode(id=anode, node_type="archetype", label=arch))
            add_edge(card.id, anode, "APPLIES_TO_ARCHETYPE")

        for rel in card.relations:
            add_edge(card.id, rel.target_id, rel.relation_type, rel.note)

    type_counts = {ct: sum(1 for c in cards if c.card_type == ct) for ct in CARD_TYPES}
    return KnowledgeGraph(
        nodes=list(nodes_by_id.values()),
        edges=edges,
        cards=cards,
        kb_anchors=kb_anchors,
        generated_at=utc_now_iso(),
        source_summary={
            "kb_source_mode": source_mode,
            "extractor_mode": extractor_mode,
            "embedding_mode": embedding_mode,
            "kb_record_count": len(records),
            "card_count": len(cards),
            "node_count": len(nodes_by_id),
            "edge_count": len(edges),
            "card_type_counts": type_counts,
        },
    )


__all__ = ["build_knowledge_graph", "query_graph"]
