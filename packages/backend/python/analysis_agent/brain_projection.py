"""Rebuild runtime projections from the durable ledger, never the reverse after migration."""

from __future__ import annotations

from .brain_store import BrainStore
from .brain_writer import write_brain_artifacts
from .compilers import compile_artifacts
from .derived_projection import project_public_synthesis, project_skill_links
from .embedding_projection import reconcile_embeddings
from .graph_builder import build_knowledge_graph
from .loopback_http import is_loopback_url
from .semantic_index import OllamaEmbedClient


def refresh_brain(
    store: BrainStore, mode: str = "rule", embed_client: OllamaEmbedClient | None = None,
) -> dict:
    cards = project_skill_links(store, project_public_synthesis(store, store.graph_cards()))
    summary = store.data["summary"]
    if embed_client is not None and not is_loopback_url(embed_client.base_url):
        embed_client = None  # Stage 2 never sends local card material to a remote provider.
    embedding_mode, index_path, embedding_counts = reconcile_embeddings(store.root, cards, mode, embed_client)
    graph = build_knowledge_graph(
        cards, store.records(), source_mode=summary.get("kb_source_mode", "local"),
        extractor_mode=summary.get("extractor_mode", "rule"), embedding_mode=embedding_mode,
    )
    if isinstance(summary.get("hygiene_report"), dict):
        graph.source_summary["hygiene_report"] = summary["hygiene_report"]
    paths = write_brain_artifacts(graph, store.root)
    if index_path is not None:
        paths["embeddings_path"] = str(index_path)
    return {
        "ok": True, "embedding_mode": embedding_mode, "embedding_counts": embedding_counts,
        "paths": {**paths, "ledger_path": str(store.path)}, "summary": graph.source_summary,
        "compiled": compile_artifacts(store, graph),
    }
