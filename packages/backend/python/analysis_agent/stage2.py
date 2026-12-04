"""Local Stage 2 orchestration shared by the CLI, stdio and visual test console."""

from __future__ import annotations

from pathlib import Path

from .brain_projection import refresh_brain
from .brain_store import BrainStore
from .ingestor import Material, identifier
from .semantic_index import OllamaEmbedClient
from .triage import route_material
from .whisper_engine import queue_reviews, resolve_whisper


WORKSPACE = Path(__file__).resolve().parents[4]
DEFAULT_BRAIN = WORKSPACE / ".data" / "brain"


def _publish(store: BrainStore, mode: str) -> dict:
    client = OllamaEmbedClient.from_workspace_env(WORKSPACE) if mode != "rule" else None
    return refresh_brain(store, mode=mode, embed_client=client)


def submit_material(
    material: Material, brain_dir: Path = DEFAULT_BRAIN, mode: str = "rule", request_id: str = "",
) -> dict:
    request_id = identifier(request_id, "request_id")
    with BrainStore.locked(brain_dir) as store:
        store.initialize()
        receipts = store.data["receipts"]
        prior = receipts.get(request_id) if request_id else None
        if prior:
            if prior["digest"] != material.digest or prior["kind"] != material.kind:
                raise ValueError("Request ID was already used for different material.")
            result = prior["result"]
        else:
            result = route_material(store, material)
            whispers = queue_reviews(store, result["card_ids"])
            result["whisper_ids"] = [w["whisper_id"] for w in whispers]
            if request_id:
                receipts[request_id] = {"digest": material.digest, "kind": material.kind, "result": result}
            store.save()
        projection = _publish(store, mode)
    return {**projection, **result}


def record_decision(
    whisper_id: str, decision: str, leader_id: str, note: str,
    brain_dir: Path = DEFAULT_BRAIN, mode: str = "rule",
) -> dict:
    with BrainStore.locked(brain_dir) as store:
        store.initialize()
        result = resolve_whisper(store, whisper_id, decision, leader_id, note)
        store.save()
        projection = _publish(store, mode)
    return {**projection, "decision": result}


def compile_existing(brain_dir: Path = DEFAULT_BRAIN, mode: str = "rule") -> dict:
    with BrainStore.locked(brain_dir) as store:
        store.initialize()
        return _publish(store, mode)


def operation_receipt(brain_dir: Path, request_id: str, whisper_id: str) -> dict:
    store = BrainStore(brain_dir)
    receipt = store.data["receipts"].get(request_id) if request_id else None
    decision = next((d for d in reversed(store.data["decisions"]) if d.get("whisper_id") == whisper_id), None)
    return {"ok": True, "ingest": receipt["result"] if receipt else None, "decision": decision if whisper_id else None}


def pending_reviews(brain_dir: Path = DEFAULT_BRAIN) -> list[dict]:
    store = BrainStore(brain_dir)
    cards = store.all_cards()
    result = []
    for whisper in store.data["whispers"].values():
        if whisper["status"] != "pending":
            continue
        base = cards.get(whisper["card_id"])
        card = store.effective_card(base) if base else None
        result.append({**whisper, "visibility": card.tags.visibility if card else "private"})
    return result
