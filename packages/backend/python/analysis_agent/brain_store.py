"""Durable card ledger; the Markdown views and graph can always be rebuilt from it."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import fields, replace
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
from typing import Any, Iterator

from .kb_reader import RawKnowledgeRecord
from .models import BrainCard, CardRelation, KnowledgeGraph, card_from_dict


_STAGE1_SOURCE_ID = re.compile(r"(?:SELF|CASE|RULE)-\d+")
_CARD_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}")


def check_card_id(value: str) -> str:
    if not _CARD_ID.fullmatch(value) or value.upper() in {"CON", "PRN", "AUX", "NUL"}:
        raise ValueError(f"Invalid card ID: {value!r}")
    return value


def atomic_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as output:
            output.write(text)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def atomic_json(path: Path, value: object) -> None:
    atomic_text(path, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def fingerprint(value: object) -> str:
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return sha256(encoded).hexdigest()


def card_revision(card: BrainCard) -> str:
    data = card.to_dict()
    data.pop("updated_at")
    return fingerprint(data)


class BrainStore:
    """A single atomic JSON ledger with immutable revision snapshots and an append-only decision log."""

    def __init__(self, root: Path):
        self.root = root
        self.path = root / "state" / "brain.json"
        self.data: dict[str, Any] = {
            "schema": 1,
            "baseline": {}, "active_base": [], "anchors": {}, "summary": {},
            "managed": {}, "history": {}, "decisions": [],
            "uploads": {}, "candidates": {}, "whispers": {}, "receipts": {},
        }
        if self.path.exists():
            payload = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict) or payload.get("schema") != 1:
                raise ValueError("Unsupported brain ledger schema.")
            self.data.update(payload)

    @classmethod
    @contextmanager
    def locked(cls, root: Path) -> Iterator[BrainStore]:
        state_dir = root / "state"
        state_dir.mkdir(parents=True, exist_ok=True)
        lock = sqlite3.connect(state_dir / "writer.sqlite", timeout=0)
        try:
            try:
                lock.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                raise ValueError("Brain store is busy.") from exc
            yield cls(root)
        finally:
            lock.close()

    def save(self) -> None:
        atomic_json(self.path, self.data)

    def initialize(self) -> None:
        """Adopt an existing Stage 1 graph and preserve the exact Markdown before the first refresh."""
        if self.path.exists():
            return
        cards_dir = self.root / "cards"
        backup = self.root / "state" / "legacy_cards"
        if cards_dir.is_dir() and not backup.exists():
            with tempfile.TemporaryDirectory(dir=backup.parent) as tmp:
                staged = Path(tmp) / "legacy_cards"
                shutil.copytree(cards_dir, staged)
                staged.replace(backup)
        path = self.root / "graph" / "knowledge_graph.json"
        if path.exists():
            graph = KnowledgeGraph.from_dict(json.loads(path.read_text(encoding="utf-8")))
            summary = {**graph.source_summary, "legacy_synthesis": graph.source_summary.get("extractor_mode") != "rule"}
            self.set_baseline(graph.cards, graph.kb_anchors, summary)
        self.save()

    def drop_baseline(self, predicate: Any) -> int:
        """Remove derived cards whose source records are part of the current knowledge build."""
        stale = [cid for cid, raw in self.data["baseline"].items() if predicate(card_from_dict(raw))]
        for cid in stale:
            del self.data["baseline"][cid]
        keep = set(self.data["baseline"])
        self.data["active_base"] = [cid for cid in self.data.get("active_base", []) if cid in keep]
        return len(stale)

    def set_baseline(self, cards: list[BrainCard], anchors: dict, summary: dict) -> list[BrainCard]:
        baseline = self.data["baseline"]
        identities = {
            identity: cid for cid, raw in baseline.items() if (identity := _source_identity(card_from_dict(raw)))
        }
        reserved = set(baseline) | self.data["managed"].keys()
        mapping: dict[str, str] = {}
        for card in cards:
            identity = _source_identity(card)
            if identity in identities:
                target = identities[identity]
            elif identity and card.id in reserved:
                prefix = card.id.split("-")[0]
                target = f"{prefix}-{fingerprint(identity)[:20]}"
            else:
                target = card.id
            check_card_id(target)
            if target in mapping.values() or target in self.data["managed"]:
                raise ValueError(f"Duplicate card ID: {target}")
            mapping[card.id] = target
            reserved.add(target)
        remapped = []
        for card in cards:
            rels = [replace(rel, target_id=mapping.get(rel.target_id, rel.target_id)) for rel in card.relations]
            current = replace(card, id=mapping[card.id], relations=rels)
            prior = baseline.get(current.id)
            if prior is not None:
                old = card_from_dict(prior)
                if card_revision(old) == card_revision(current):
                    current.updated_at = old.updated_at
                else:
                    self.remember(old)
            baseline[current.id] = current.to_dict()
            remapped.append(current)
        self.data.update(active_base=[c.id for c in remapped], anchors=anchors, summary=summary)
        return remapped

    def remember(self, card: BrainCard) -> None:
        revisions = self.data["history"].setdefault(card.id, {})
        revisions.setdefault(card_revision(card), card.to_dict())

    def put_card(self, card: BrainCard, **attributes: Any) -> None:
        check_card_id(card.id)
        if card.id in self.data["baseline"]:
            raise ValueError(f"Managed card collides with baseline card {card.id}.")
        managed = self.data["managed"]
        entry = managed.get(card.id, {})
        if "card" in entry:
            prior = card_from_dict(entry["card"])
            if card_revision(prior) != card_revision(card):
                self.remember(prior)
        managed[card.id] = {**entry, **attributes, "card": card.to_dict()}

    def all_cards(self) -> dict[str, BrainCard]:
        baseline = self.data["baseline"]
        cards = {cid: card_from_dict(baseline[cid]) for cid in self.data["active_base"]}
        cards.update((cid, card_from_dict(entry["card"])) for cid, entry in self.data["managed"].items())
        for decision in self.data["decisions"]:
            old_id = decision.get("replaces")
            if old_id:
                recorded = self.data["history"].get(old_id, {}).get(decision.get("target_revision"))
                old = cards.get(old_id) or card_from_dict(baseline[old_id])
                cards[old_id] = replace(card_from_dict(recorded) if recorded else old, status="superseded")
        return cards

    def effective_card(self, card: BrainCard) -> BrainCard | None:
        sources = [self.data["anchors"].get(ref, {}) for ref in card.kb_citation_ids]
        if any(source.get("status") != "reviewed" for source in sources):
            return None
        if card.tags.visibility == "public" and any(source.get("visibility") != "public" for source in sources):
            return replace(card, tags=replace(card.tags, visibility="private"))
        return card

    def graph_cards(self) -> list[BrainCard]:
        cards = self.all_cards()
        publishable = {}
        for cid, card in cards.items():
            if card.status not in ("confirmed", "superseded"):
                continue
            projected = self.effective_card(card)
            if projected is not None or card.status == "superseded":
                publishable[cid] = projected or replace(card, tags=replace(card.tags, visibility="private"))
        stale = {cid for cid, card in cards.items() if cid not in publishable or card.status != "confirmed"}
        private = {cid for cid, card in publishable.items() if card.tags.visibility == "private"}
        while True:
            obsolete = {
                cid for cid, card in publishable.items() if cid not in stale and is_derived_card(card)
                and any(rel.target_id in stale or (cid not in private and rel.target_id in private)
                        for rel in card.relations)
            }
            if not obsolete:
                break
            stale.update(obsolete)
        publishable = {
            cid: card for cid, card in publishable.items() if cid not in stale or card.status == "superseded"
        }
        return [_safe_relations(card, publishable) for card in publishable.values()]

    def records(self) -> list[RawKnowledgeRecord]:
        keys = {field.name for field in fields(RawKnowledgeRecord)}
        return [
            RawKnowledgeRecord(**{key: value for key, value in raw.items() if key in keys})
            for raw in self.data["anchors"].values()
        ]


def is_derived_card(card: BrainCard) -> bool:
    return card.card_type in ("skill", "framework", "style") or card.id.startswith("SELF-ARCH-")


def _source_identity(card: BrainCard) -> tuple[str, str] | None:
    if card.card_type == "skill" and len(card.tags.scenes) == 1:
        return card.card_type, card.tags.scenes[0]
    if card.kb_citation_ids and _STAGE1_SOURCE_ID.fullmatch(card.id):
        return card.card_type, card.kb_citation_ids[0]
    if card.kb_citation_ids and re.fullmatch(r"(?:SELF|CASE|RULE)-[0-9a-f]{20}", card.id):
        return card.card_type, card.kb_citation_ids[0]
    return None


def _safe_relations(card: BrainCard, cards: dict[str, BrainCard]) -> BrainCard:
    valid: list[CardRelation] = []
    for rel in card.relations:
        target = cards.get(rel.target_id)
        if target is not None and target.status in ("confirmed", "superseded"):
            valid.append(rel)
    return replace(card, relations=valid)
