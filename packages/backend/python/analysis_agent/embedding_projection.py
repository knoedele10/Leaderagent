"""Reconcile an embedding sidecar against the old and new published card content."""

from __future__ import annotations

from pathlib import Path

from .brain_writer import load_knowledge_graph
from .models import BrainCard
from .semantic_index import (
    OllamaEmbedClient, build_card_embeddings, embedding_fingerprints, read_embedding_index, save_embeddings,
)


def reconcile_embeddings(
    root: Path, cards: list[BrainCard], mode: str, client: OllamaEmbedClient | None,
) -> tuple[str, Path | None, dict[str, int]]:
    current = embedding_fingerprints(cards)
    stored, model, previous = read_embedding_index(root)
    if previous is None:
        # A Stage 1 sidecar has no fingerprints. Its companion published graph binds IDs to old content.
        try:
            graph = load_knowledge_graph(root)
        except (OSError, ValueError, KeyError, TypeError):
            previous = {}
        else:
            previous = (embedding_fingerprints(graph.cards)
                        if graph.source_summary.get("embedding_mode") == f"ollama:{model}" else {})
    vectors = {cid: vec for cid, vec in stored.items() if cid in current and previous.get(cid) == current[cid]}
    reused = len(vectors)
    generated = 0
    offline = False
    if mode != "rule" and client is not None and current:
        same_model = client.model_id == model
        to_embed = [card for card in cards if card.id in current and (not same_model or card.id not in vectors)]
        if to_embed:
            fresh, _ = build_card_embeddings(to_embed, client, mode)
            widths = {len(v) for v in fresh.values()}
            if same_model:
                widths.update(len(v) for v in vectors.values())
            if len(fresh) == len(to_embed) and len(widths) == 1:
                vectors = {**(vectors if same_model else {}), **fresh}
                model = client.model_id
                generated = len(fresh)
                if not same_model:
                    reused = 0
            else:
                offline = True
    if vectors:
        prefix = "ollama" if len(vectors) == len(current) else "cached"
        status = f"{prefix}:{model}"
    else:
        status = "offline" if offline else "disabled"
    path = root / "graph" / "embeddings.json"
    if vectors or (path.is_file() and model):
        path = save_embeddings(root, vectors, status, model, {cid: current[cid] for cid in vectors})
    else:
        path = None
    return status, path, {"reused": reused, "generated": generated, "missing": len(current) - len(vectors)}
