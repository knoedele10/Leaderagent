"""Local Ollama bge-m3 embedding index & cosine similarity (stdlib only)."""

from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import urllib.request

from .brain_store import atomic_json
from .llm_client import _parse_env_file
from .loopback_http import open_loopback
from .models import BrainCard


def _l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(x * x for x in vec))
    if norm <= 1e-12:
        return [0.0 for _ in vec]
    return [round(x / norm, 5) for x in vec]


def cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        return 0.0
    return sum(a * b for a, b in zip(vec_a, vec_b))


def build_card_embedding_text(card: BrainCard) -> str:
    if card.card_type == "case_summary":
        head = [f"[{card.card_type}] {card.title[:160]}", card.statement[:120],
                *(step[:100] for step in card.steps[:4])]
        response = card.response
        if len(response) > 1200:
            # Sample across the passage so a long introduction cannot crowd out all detail.
            middle = (len(response) - 400) // 2
            response = "\n".join((response[:400], response[middle:middle + 400], response[-400:]))
        return "\n".join(part for part in (*head, response) if part.strip())[:2000]
    parts = [
        f"[{card.card_type}] {card.title}",
        card.statement[:600],
        card.cue[:240],
        card.response[:1200],
        " ".join(card.tags.archetypes),
        " ".join(card.tags.topics),
        " ".join(card.tags.scenes),
        card.boundary_note[:240],
    ]
    return "\n".join(p for p in parts if p.strip())[:1800]


@dataclass
class OllamaEmbedClient:
    base_url: str = "http://127.0.0.1:11434/v1"
    model_id: str = "bge-m3:latest"
    api_key: str = ""

    @classmethod
    def from_workspace_env(cls, workspace_root: Path) -> OllamaEmbedClient:
        env = {
            **_parse_env_file(workspace_root / ".env"),
            **_parse_env_file(workspace_root / ".data" / "model.env"),
        }
        def setting(key: str) -> str:
            return os.environ.get(key, env.get(key, ""))

        base_url = setting("WORKBENCH_EMBED_URL") or "http://127.0.0.1:11434/v1"
        model_id = setting("WORKBENCH_EMBED_MODEL") or "bge-m3:latest"
        api_key = setting("WORKBENCH_EMBED_API_KEY")
        return cls(base_url=base_url.rstrip("/"), model_id=model_id, api_key=api_key)

    def embed_texts(self, texts: list[str], timeout: float = 30.0) -> list[list[float]]:
        clean = [t.strip()[:2000] for t in texts]
        if not clean or any(not t for t in clean):
            return []
        root = self.base_url.removesuffix("/chat/completions").rstrip("/")
        endpoint = f"{root}/embeddings"
        payload = json.dumps(
            {"model": self.model_id, "input": clean},
            ensure_ascii=False,
        ).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        if self.api_key:
            req.add_header("Authorization", f"Bearer {self.api_key}")
        try:
            with open_loopback(req, timeout=timeout) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return []
        data = body.get("data") if isinstance(body, dict) else None
        if not isinstance(data, list) or len(data) != len(clean):
            return []
        try:
            ordered = sorted(data, key=lambda item: int(item.get("index", 0)))
            vectors = [_parse_vector(item.get("embedding")) for item in ordered]
        except (AttributeError, TypeError, ValueError):
            return []
        return [_l2_normalize(vec) for vec in vectors] if all(vectors) else []


def build_card_embeddings(
    cards: list[BrainCard],
    embed_client: OllamaEmbedClient | None,
    mode: str = "auto",
) -> tuple[dict[str, list[float]], str]:
    if mode == "rule" or embed_client is None or not cards:
        return {}, "disabled"
    texts = [build_card_embedding_text(c) for c in cards]
    vectors: dict[str, list[float]] = {}
    batch_size = 6
    for start in range(0, len(cards), batch_size):
        batch_cards = cards[start : start + batch_size]
        batch_texts = texts[start : start + batch_size]
        embs = embed_client.embed_texts(batch_texts)
        if len(embs) != len(batch_cards):
            embs = []
            for txt in batch_texts:
                one = embed_client.embed_texts([txt])
                if len(one) != 1:
                    return {}, "offline"
                embs.append(one[0])
        for card, vec in zip(batch_cards, embs):
            vectors[card.id] = vec
    return vectors, f"ollama:{embed_client.model_id}"


def save_embeddings(
    out_dir: Path,
    vectors: dict[str, list[float]],
    embedding_mode: str,
    model_id: str,
    fingerprints: dict[str, str] | None = None,
) -> Path:
    graph_dir = out_dir / "graph"
    graph_dir.mkdir(parents=True, exist_ok=True)
    path = graph_dir / "embeddings.json"
    payload = {
        "embedding_mode": embedding_mode,
        "model_id": model_id,
        "vectors": vectors,
    }
    if fingerprints is not None:
        payload["fingerprints"] = fingerprints
    atomic_json(path, payload)
    return path


def _parse_vector(value: object) -> list[float]:
    if not isinstance(value, list) or not value:
        return []
    try:
        vec = [float(x) for x in value]
    except (TypeError, ValueError, OverflowError):
        return []
    return vec if all(math.isfinite(x) for x in vec) else []


def read_embedding_index(brain_dir: Path) -> tuple[dict[str, list[float]], str, dict[str, str] | None]:
    path = brain_dir / "graph" / "embeddings.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}, "", {}
    if not isinstance(raw, dict) or not isinstance(raw.get("vectors"), dict):
        return {}, "", {}
    model = raw.get("model_id")
    if not isinstance(model, str) or not model:
        return {}, "", {}
    vectors = {cid: vec for cid, value in raw["vectors"].items() if (vec := _parse_vector(value))}
    if "fingerprints" not in raw:
        return vectors, model, None
    fingerprints = raw["fingerprints"]
    return vectors, model, fingerprints if isinstance(fingerprints, dict) else {}


def embedding_fingerprints(cards: list[BrainCard]) -> dict[str, str]:
    return {
        card.id: sha256(build_card_embedding_text(card).encode("utf-8")).hexdigest()
        for card in cards if card.status == "confirmed" and card.tags.visibility == "public"
    }


def load_embeddings(brain_dir: Path, cards: list[BrainCard] | None = None) -> tuple[dict[str, list[float]], str]:
    vectors, model, stored = read_embedding_index(brain_dir)
    if cards is None:
        return vectors, model
    current = embedding_fingerprints(cards)
    return {
        cid: vec for cid, vec in vectors.items()
        if cid in current and (stored is None or stored.get(cid) == current[cid])
    }, model
