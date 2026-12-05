"""CLI and stdio JSON bridge for Stage 1 Python Analysis Agent."""

from __future__ import annotations

import argparse
from functools import partial
import json
from pathlib import Path
import sys
from typing import Any

from .brain_projection import refresh_brain
from .brain_store import BrainStore
from .brain_writer import load_knowledge_graph
from .case_distiller import distill_case_records
from .embedding_projection import refresh_published_embeddings
from .extractor import extract_cards_from_records
from .graph_builder import query_graph
from .ingestor import KINDS, parse_material, read_material
from .interview_cards import handle_interview_action
from .kb_reader import load_kb_records
from .llm_client import OllamaJsonClient
from .loopback_http import is_loopback_url
from .runtime_view import missing_local_conditions, provisional_references
from .semantic_index import OllamaEmbedClient, load_embeddings
from .stage2 import (
    DEFAULT_BRAIN, compile_existing, operation_receipt, pending_reviews, record_decision, submit_material,
)
from .whisper_engine import DECISIONS


def _workspace_root() -> Path:
    return Path(__file__).resolve().parents[4]


def run_build(
    db_path: Path | None = None,
    json_path: Path | None = None,
    out_dir: Path | None = None,
    mode: str = "auto",
    include_samples: bool = False,
    fallback_to_pilot: bool = True,
) -> dict[str, Any]:
    root = _workspace_root()
    resolved_db = db_path if db_path is not None else (root / ".data" / "knowledge.sqlite")
    resolved_out = out_dir if out_dir is not None else (root / ".data" / "brain")

    records, source_mode = load_kb_records(
        db_path=resolved_db,
        json_path=json_path,
        include_samples=include_samples,
        fallback_to_pilot=fallback_to_pilot,
    )
    llm_client = (
        OllamaJsonClient.from_workspace_env(root, brain_dir=resolved_out) if mode in ("auto", "llm") else None
    )
    embed_client = (
        OllamaEmbedClient.from_workspace_env(root) if mode in ("auto", "llm") else None
    )
    distiller = None
    distiller_mode = None
    if llm_client is not None:
        distiller = partial(distill_case_records, llm_client=llm_client, model_id=llm_client.model_id,
                            cache_path=resolved_out / "state" / "distill_cache.json")
        distiller_mode = f"llm:{llm_client.model_id}"
    hygiene_report: dict[str, object] = {}
    cards, extractor_mode = extract_cards_from_records(
        records, mode=mode, llm_client=llm_client, report_out=hygiene_report,
        distiller=distiller, extractor_mode=distiller_mode,
    )
    with BrainStore.locked(resolved_out) as store:
        store.initialize()
        anchors = {record.citation_id: record.to_anchor_dict() for record in records}
        current_cites = set(anchors)
        store.drop_baseline(lambda card: any(cid in current_cites for cid in card.kb_citation_ids))
        store.set_baseline(cards, anchors, {"kb_source_mode": source_mode, "extractor_mode": extractor_mode,
                                           "hygiene_report": hygiene_report})
        store.save()
        result = refresh_brain(store, mode, embed_client)
    return {**result, "source_mode": source_mode, "extractor_mode": extractor_mode,
            "hygiene_report": hygiene_report}


def run_query(
    query_text: str,
    brain_dir: Path | None = None,
    viewer_role: str = "employee",
    hops: int = 2,
    seed_ids: list[str] | None = None,
    conditions: dict[str, str] | None = None,
) -> dict[str, Any]:
    root = _workspace_root()
    resolved_brain = brain_dir if brain_dir is not None else (root / ".data" / "brain")
    if viewer_role not in {"employee", "leader", "admin"} or hops not in (1, 2):
        raise ValueError("Invalid query role or hop count.")
    if conditions is not None and (not isinstance(conditions, dict)
                                   or not all(isinstance(v, str) for v in conditions.values())):
        raise ValueError("conditions must be an object of string values.")
    graph = load_knowledge_graph(resolved_brain)
    card_vectors, embed_model = load_embeddings(resolved_brain, graph.cards)
    query_vector: list[float] | None = None
    if card_vectors and query_text.strip():
        embed_client = OllamaEmbedClient.from_workspace_env(root)
        if embed_model:
            embed_client.model_id = embed_model
        if is_loopback_url(embed_client.base_url):
            q_embs = embed_client.embed_texts([query_text], timeout=8.0)
            if q_embs:
                query_vector = q_embs[0]
    result = query_graph(
        graph,
        query_text=query_text,
        seed_ids=seed_ids,
        hops=hops,
        viewer_role=viewer_role,
        query_vector=query_vector,
        card_vectors=card_vectors,
        conditions=conditions,
    )
    literal_missing = missing_local_conditions(graph, query_text, viewer_role, conditions or {})
    result["missing_conditions"] = sorted(set(result["missing_conditions"]) | set(literal_missing))
    store = BrainStore(resolved_brain)
    result["provisional_references"] = provisional_references(
        store, query_text, viewer_role, conditions, result["detected_risks"],
    )
    return result


def handle_stdio_payload(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Expected one JSON request object.")
    action = str(payload.get("action", "")).strip()
    if action == "build":
        return run_build(
            db_path=Path(payload["db_path"]) if payload.get("db_path") else None,
            json_path=Path(payload["json_path"]) if payload.get("json_path") else None,
            out_dir=Path(payload["out_dir"]) if payload.get("out_dir") else None,
            mode=str(payload.get("mode", "auto")),
            include_samples=bool(payload.get("include_samples", False)),
            fallback_to_pilot=bool(payload.get("fallback_to_pilot", True)),
        )
    if action == "query":
        seeds = list(payload["seed_ids"]) if payload.get("seed_ids") else None
        return run_query(
            query_text=str(payload.get("query", "")),
            brain_dir=Path(payload["brain_dir"]) if payload.get("brain_dir") else None,
            viewer_role=str(payload.get("viewer_role", "employee")),
            hops=int(payload.get("hops", 2)),
            seed_ids=seeds,
            conditions=payload.get("conditions"),
        )
    if action == "refresh_embeddings":
        root = Path(payload.get("brain_dir") or DEFAULT_BRAIN)
        return refresh_published_embeddings(root, OllamaEmbedClient.from_workspace_env(_workspace_root()))
    if action in {"ingest", "resolve_whisper", "compile", "list_whispers", "receipt"}:
        root = Path(payload.get("brain_dir") or payload.get("out_dir") or DEFAULT_BRAIN)
        mode = str(payload.get("mode", "rule"))
        if mode not in ("rule", "auto"):
            raise ValueError("Stage 2 mode must be rule or auto.")
        if action == "ingest":
            args = (str(payload["kind"]), payload.get("source_id", ""), payload.get("leader_id", ""))
            material = (parse_material(payload["text"], *args) if "text" in payload
                        else read_material(Path(payload["input"]), *args))
            return submit_material(material, root, mode, payload.get("request_id", ""))
        if action == "resolve_whisper":
            return record_decision(str(payload["whisper_id"]), str(payload["decision"]),
                                   payload["leader_id"], str(payload["note"]), root, mode)
        if action == "compile":
            return compile_existing(root, mode)
        if action == "receipt":
            return operation_receipt(root, str(payload.get("request_id", "")), str(payload.get("whisper_id", "")))
        return {"ok": True, "whispers": pending_reviews(root)}
    if action in {"check_interview_conflicts", "publish_interview"}:
        root = Path(payload.get("brain_dir") or payload.get("out_dir") or DEFAULT_BRAIN)
        return handle_interview_action(action, payload, root)
    raise ValueError(f"Unsupported stdio action: {action!r}")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="analysis_agent",
        description="Python Analysis Agent · local card studio and graph query",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    bp = sub.add_parser("build", help="Scan KB and build 7 cards + graph")
    bp.add_argument("--db", type=Path, default=None, help="Path to knowledge.sqlite")
    bp.add_argument("--json", type=Path, default=None, help="Optional JSON snapshot")
    bp.add_argument("--out", type=Path, default=None, help="Output brain directory")
    bp.add_argument("--mode", choices=("auto", "rule", "llm"), default="auto")
    bp.add_argument("--include-samples", action="store_true", help="Include sample rows")
    bp.add_argument("--no-fallback", action="store_true", help="Disable pilot fallback")

    qp = sub.add_parser("query", help="Query 1-2 hop graph neighborhood")
    qp.add_argument("text", help="Question or topic query text")
    qp.add_argument("--brain", type=Path, default=None, help="Brain directory")
    qp.add_argument(
        "--role",
        choices=("employee", "leader", "admin"),
        default="employee",
    )
    qp.add_argument("--hops", type=int, choices=(1, 2), default=2)
    qp.add_argument("--condition", action="append", type=_condition, default=[])

    ip = sub.add_parser("ingest", help="Redact and route local material")
    ip.add_argument("--input", required=True)
    ip.add_argument("--kind", choices=KINDS, required=True)
    ip.add_argument("--source-id", default="")
    ip.add_argument("--leader-id", default="")
    rp = sub.add_parser("resolve-whisper", help="Record a leader decision locally")
    rp.add_argument("whisper_id")
    rp.add_argument("--decision", choices=DECISIONS, required=True)
    rp.add_argument("--leader-id", required=True)
    rp.add_argument("--note", required=True)
    cp = sub.add_parser("compile", help="Rebuild the graph, role-filtered prompts and SOPs")
    lp = sub.add_parser("list-whispers", help="List pending reviews for the trusted local operator")
    for command in (ip, rp, cp, lp):
        command.add_argument("--out", "--brain", dest="brain_dir")
        command.add_argument("--mode", choices=("rule", "auto"), default="rule")
    sub.add_parser("stdio", help="Read JSON request from stdin")
    return parser


def _condition(raw: str) -> tuple[str, str]:
    key, sep, val = raw.partition("=")
    if not sep or not key.strip() or not val.strip():
        raise argparse.ArgumentTypeError("Conditions must use key=value.")
    return key.strip(), val.strip()


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    args = _build_parser().parse_args(argv)
    try:
        return _dispatch(args)
    except (ValueError, OSError, KeyError, TypeError) as exc:
        error = {"ok": False, "error": str(exc)}
        print(json.dumps(error, ensure_ascii=False), file=sys.stdout if args.command == "stdio" else sys.stderr)
        return 1


def _dispatch(args: argparse.Namespace) -> int:
    if args.command == "build":
        res = run_build(
            db_path=args.db,
            json_path=args.json,
            out_dir=args.out,
            mode=args.mode,
            include_samples=args.include_samples,
            fallback_to_pilot=not args.no_fallback,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "query":
        res = run_query(
            query_text=args.text,
            brain_dir=args.brain,
            viewer_role=args.role,
            hops=args.hops,
            conditions=dict(args.condition),
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "stdio":
        limit = 8 * 1024 * 1024
        raw_input = sys.stdin.read(limit + 1)
        if len(raw_input) > limit:
            raise ValueError("Stdio request exceeds limit.")
        payload = json.loads(raw_input) if raw_input.strip() else {}
        res = handle_stdio_payload(payload)
        print(json.dumps(res, ensure_ascii=False))
        return 0

    payload = vars(args).copy()
    payload["action"] = payload.pop("command").replace("-", "_")
    print(json.dumps(handle_stdio_payload(payload), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
