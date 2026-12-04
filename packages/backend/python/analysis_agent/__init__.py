"""Python Analysis Agent: cognitive cards, graph retrieval and the Stage 2 studio."""

from .archetypes import ARCHETYPE_CATALOG, detect_archetypes
from .brain_writer import (
    load_knowledge_graph,
    render_card_markdown,
    render_index_markdown,
    write_brain_artifacts,
)
from .extractor import extract_cards_from_records
from .graph_builder import build_knowledge_graph, query_graph
from .kb_reader import (
    RawKnowledgeRecord,
    load_builtin_pilot_records,
    load_kb_records,
    read_from_knowledge_sqlite,
)
from .llm_client import OllamaJsonClient, extract_json_object, strip_thinking_blocks
from .models import (
    BrainCard,
    CARD_TYPES,
    CardRelation,
    CardTags,
    EDGE_TYPES,
    GraphEdge,
    GraphNode,
    KnowledgeGraph,
    QUESTION_TYPES,
    RISK_VALUES,
    STABILITY_VALUES,
    compute_confidence,
)
from .semantic_index import (
    OllamaEmbedClient,
    build_card_embeddings,
    cosine_similarity,
    load_embeddings,
    save_embeddings,
)

def __getattr__(name: str):
    if name in {"handle_stdio_payload", "run_build", "run_query"}:
        from . import cli
        return getattr(cli, name)
    raise AttributeError(name)


__all__ = [
    "ARCHETYPE_CATALOG",
    "BrainCard",
    "CARD_TYPES",
    "CardRelation",
    "CardTags",
    "EDGE_TYPES",
    "GraphEdge",
    "GraphNode",
    "KnowledgeGraph",
    "OllamaEmbedClient",
    "OllamaJsonClient",
    "QUESTION_TYPES",
    "RISK_VALUES",
    "RawKnowledgeRecord",
    "STABILITY_VALUES",
    "build_card_embeddings",
    "build_knowledge_graph",
    "compute_confidence",
    "cosine_similarity",
    "detect_archetypes",
    "extract_cards_from_records",
    "extract_json_object",
    "handle_stdio_payload",
    "load_builtin_pilot_records",
    "load_embeddings",
    "load_kb_records",
    "load_knowledge_graph",
    "query_graph",
    "read_from_knowledge_sqlite",
    "render_card_markdown",
    "render_index_markdown",
    "run_build",
    "run_query",
    "save_embeddings",
    "strip_thinking_blocks",
    "write_brain_artifacts",
]
