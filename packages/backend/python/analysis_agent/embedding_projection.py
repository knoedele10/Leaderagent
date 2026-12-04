"""Reconcile an embedding sidecar against the old and new published card content."""

from __future__ import annotations

from pathlib import Path

from .brain_store import BrainStore
from .brain_writer import load_knowledge_graph
from .loopback_http import is_loopback_url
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


def _valid_index(root: Path, graph) -> tuple[dict[str, list[float]], str]:
    vectors, model, fingerprints = read_embedding_index(root)
    current = embedding_fingerprints(graph.cards)
    if fingerprints is None:
        fingerprints = current if graph.source_summary.get("embedding_mode") == f"ollama:{model}" else {}
    return {cid: vec for cid, vec in vectors.items() if cid in current and fingerprints.get(cid) == current[cid]}, model


def refresh_published_embeddings(root: Path, client: OllamaEmbedClient) -> dict:
    """Calculate outside the writer lock; install only vectors matching the current published snapshot."""
    if not is_loopback_url(client.base_url):
        return {"ok": True, "status": "disabled", "missing": 0}
    try:
        graph = load_knowledge_graph(root)
    except FileNotFoundError:
        return {"ok": True, "status": "ready", "missing": 0}
    snapshot = embedding_fingerprints(graph.cards)
    old, old_model = _valid_index(root, graph)
    target = [card for card in graph.cards if card.id in snapshot
              and (old_model != client.model_id or card.id not in old)]
    if not target:
        return {"ok": True, "status": "ready", "missing": 0}
    updated, _ = build_card_embeddings(target, client)
    if not updated:
        return {"ok": True, "status": "offline", "missing": len(target)}

    with BrainStore.locked(root):
        graph = load_knowledge_graph(root)
        current = embedding_fingerprints(graph.cards)
        existing, model = _valid_index(root, graph)
        valid_new = {cid: vec for cid, vec in updated.items() if cid in current and snapshot[cid] == current[cid]}
        if not valid_new:
            return {"ok": True, "status": "pending", "missing": len(current) - len(existing)}
        next_vectors = {**(existing if model == client.model_id else {}), **valid_new}
        if len({len(v) for v in next_vectors.values()}) != 1 or (
            existing and model != client.model_id and len(next_vectors) != len(current)
        ):
            return {"ok": True, "status": "pending", "missing": len(current) - len(existing)}
        missing = len(current) - len(next_vectors)
        prefix = "cached" if missing else "ollama"
        save_embeddings(root, next_vectors, f"{prefix}:{client.model_id}", client.model_id,
                        {cid: current[cid] for cid in next_vectors})
    return {"ok": True, "status": "pending" if missing else "ready", "missing": missing}
