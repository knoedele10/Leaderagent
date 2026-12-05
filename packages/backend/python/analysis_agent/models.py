"""Core models for Stage 1 Analysis Agent (7 card types + tags + graph)."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any

CARD_TYPES: tuple[str, ...] = (
    "judgment", "framework", "style", "entity", "policy_rule", "case_summary", "skill",
)
STABILITY_VALUES: tuple[str, ...] = ("长期不变", "相对稳定", "可变", "临时")
VISIBILITY_VALUES: tuple[str, ...] = ("public", "private")
QUESTION_TYPES: tuple[str, ...] = ("决策取舍", "专业判断", "流程制度", "人和事的处理")
RISK_VALUES: tuple[str, ...] = ("money", "personnel", "external_commitment", "irreversible")
CARD_STATUS_VALUES: tuple[str, ...] = ("confirmed", "unconfirmed", "superseded", "expired")
EDGE_TYPES: tuple[str, ...] = (
    "EVIDENCED_BY", "EXEMPLIFIES", "EXCEPTION_OF", "CONFLICTS", "SUPERSEDES",
    "INVOLVES_ENTITY", "APPLIES_TO_TOPIC", "APPLIES_TO_SCENE", "APPLIES_TO_ARCHETYPE",
    "ORCHESTRATES",
)

SOURCE_LEVEL_BASE_CONFIDENCE: dict[str, float] = {
    "correction": 0.90,
    "interview": 0.75,
    "document": 0.70,
    "chat_inference": 0.45,
}


def utc_now_iso() -> str:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    return now.isoformat().replace("+00:00", "Z")


def _dedupe(items: list[str], limit: int | None = None) -> list[str]:
    clean = list(dict.fromkeys(x.strip() for x in items if x.strip()))
    return clean[:limit] if limit is not None else clean


def compute_confidence(
    source_level: str,
    recurrence: int = 1,
    has_positive_outcome: bool = False,
    counterexamples: int = 0,
    confirmed: bool = False,
) -> float:
    """Deterministic confidence score aligned with architecture spec 5.3."""
    base = SOURCE_LEVEL_BASE_CONFIDENCE.get(source_level, 0.55)
    recurrence_bonus = min(0.15, max(0, recurrence - 1) * 0.05)
    outcome_bonus = 0.05 if has_positive_outcome else 0.0
    counter_penalty = max(0, counterexamples) * 0.10
    score = base + recurrence_bonus + outcome_bonus - counter_penalty
    if confirmed:
        score = max(score, 0.85)
    return round(max(0.10, min(1.00, score)), 2)


@dataclass
class CardTags:
    category: str = "打法"
    stability: str = "相对稳定"
    visibility: str = "public"
    question_types: list[str] = field(default_factory=list)
    topics: list[str] = field(default_factory=list)
    scenes: list[str] = field(default_factory=list)
    archetypes: list[str] = field(default_factory=list)
    risks: list[str] = field(default_factory=list)


@dataclass
class CardRelation:
    relation_type: str
    target_id: str
    note: str = ""


@dataclass
class BrainCard:
    id: str
    card_type: str
    title: str
    statement: str
    cue: str
    response: str
    steps: list[str] = field(default_factory=list)
    conditions: dict[str, Any] = field(default_factory=dict)
    exclusions: list[str] = field(default_factory=list)
    decisive_conditions: list[str] = field(default_factory=list)
    boundary_note: str = ""
    entity_subtype: str = ""
    aliases: list[str] = field(default_factory=list)
    tags: CardTags = field(default_factory=CardTags)
    relations: list[CardRelation] = field(default_factory=list)
    kb_citation_ids: list[str] = field(default_factory=list)
    quote: str = ""
    status: str = "confirmed"
    confidence: float = 0.70
    updated_at: str = field(default_factory=utc_now_iso)
    case_distilled: bool = False

    def validate_and_normalize(self) -> BrainCard:
        if self.card_type not in CARD_TYPES:
            raise ValueError(f"Unsupported card_type: {self.card_type!r}")
        if self.status not in CARD_STATUS_VALUES:
            raise ValueError(f"Unsupported card status: {self.status!r}")
        if self.tags.stability not in STABILITY_VALUES:
            self.tags.stability = "相对稳定"
        if self.tags.visibility not in VISIBILITY_VALUES:
            self.tags.visibility = "public"

        # 未经领导确认的分析推断禁止锁死为长期不变
        if self.status != "confirmed" and self.tags.stability == "长期不变":
            self.tags.stability = "相对稳定"

        self.tags.question_types = _dedupe(
            [qt for qt in self.tags.question_types if qt in QUESTION_TYPES]
        )
        self.tags.risks = _dedupe(
            [r for r in self.tags.risks if r in RISK_VALUES]
        )
        self.tags.topics = _dedupe(self.tags.topics, limit=60)
        self.tags.scenes = _dedupe(self.tags.scenes, limit=40)
        self.tags.archetypes = _dedupe(self.tags.archetypes, limit=20)
        self.kb_citation_ids = _dedupe(self.kb_citation_ids)
        self.aliases = _dedupe(self.aliases)

        if (
            self.card_type == "entity"
            and self.entity_subtype == "person"
            and self.tags.category == "偏好"
        ):
            self.tags.visibility = "private"

        for rel in self.relations:
            if rel.relation_type not in EDGE_TYPES:
                raise ValueError(f"Unsupported relation_type: {rel.relation_type!r}")

        self.confidence = round(max(0.10, min(1.00, float(self.confidence))), 2)
        return self

    def to_dict(self) -> dict[str, Any]:
        result = asdict(self)
        if not self.case_distilled:
            result.pop("case_distilled")
        return result


@dataclass
class GraphNode:
    id: str
    node_type: str
    label: str
    visibility: str = "public"
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class GraphEdge:
    source: str
    target: str
    edge_type: str
    note: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def card_from_dict(raw: dict[str, Any]) -> BrainCard:
    raw_tags = raw.get("tags", {})
    tags = CardTags(
        category=raw_tags.get("category", "打法"),
        stability=raw_tags.get("stability", "相对稳定"),
        visibility=raw_tags.get("visibility", "public"),
        question_types=list(raw_tags.get("question_types", [])),
        topics=list(raw_tags.get("topics", [])),
        scenes=list(raw_tags.get("scenes", [])),
        archetypes=list(raw_tags.get("archetypes", [])),
        risks=list(raw_tags.get("risks", [])),
    )
    relations = [
        CardRelation(
            relation_type=r["relation_type"],
            target_id=r["target_id"],
            note=r.get("note", ""),
        )
        for r in raw.get("relations", [])
    ]
    return BrainCard(
        id=raw["id"],
        card_type=raw["card_type"],
        title=raw["title"],
        statement=raw["statement"],
        cue=raw.get("cue", ""),
        response=raw.get("response", ""),
        steps=list(raw.get("steps", [])),
        case_distilled=raw.get("case_distilled") is True,
        conditions=dict(raw.get("conditions", {})),
        exclusions=list(raw.get("exclusions", [])),
        decisive_conditions=list(raw.get("decisive_conditions", [])),
        boundary_note=raw.get("boundary_note", ""),
        entity_subtype=raw.get("entity_subtype", ""),
        aliases=list(raw.get("aliases", [])),
        tags=tags,
        relations=relations,
        kb_citation_ids=list(raw.get("kb_citation_ids", [])),
        quote=raw.get("quote", ""),
        status=raw.get("status", "confirmed"),
        confidence=float(raw.get("confidence", 0.70)),
        updated_at=raw.get("updated_at", utc_now_iso()),
    )


@dataclass
class KnowledgeGraph:
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    cards: list[BrainCard]
    kb_anchors: dict[str, dict[str, Any]]
    generated_at: str
    source_summary: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "generated_at": self.generated_at,
            "source_summary": self.source_summary,
            "kb_anchors": self.kb_anchors,
            "cards": [c.to_dict() for c in self.cards],
            "nodes": [n.to_dict() for n in self.nodes],
            "edges": [e.to_dict() for e in self.edges],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> KnowledgeGraph:
        cards = [card_from_dict(c) for c in data.get("cards", [])]
        nodes = [
            GraphNode(
                id=n["id"],
                node_type=n["node_type"],
                label=n["label"],
                visibility=n.get("visibility", "public"),
                metadata=dict(n.get("metadata", {})),
            )
            for n in data.get("nodes", [])
        ]
        edges = [
            GraphEdge(
                source=e["source"],
                target=e["target"],
                edge_type=e["edge_type"],
                note=e.get("note", ""),
            )
            for e in data.get("edges", [])
        ]
        return cls(
            nodes=nodes,
            edges=edges,
            cards=cards,
            kb_anchors=dict(data.get("kb_anchors", {})),
            generated_at=data.get("generated_at", utc_now_iso()),
            source_summary=dict(data.get("source_summary", {})),
        )
