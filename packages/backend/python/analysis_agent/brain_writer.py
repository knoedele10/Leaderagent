"""Write and load readable 7-card Markdown files, INDEX.md, and JSON graph."""

from __future__ import annotations

from collections import defaultdict
import json
from pathlib import Path

from .brain_store import atomic_json, atomic_text, check_card_id
from .models import BrainCard, CARD_TYPES, KnowledgeGraph

CARD_TYPE_LABELS: dict[str, str] = {
    "judgment": "判断与原则 (judgment)",
    "framework": "思考与打法框架 (framework)",
    "style": "领导表达风格 (style)",
    "entity": "实体认知卡 (entity)",
    "policy_rule": "制度与条件门禁 (policy_rule)",
    "case_summary": "真实案例精要 (case_summary)",
    "skill": "场景蒸馏技能 (skill)",
}


def _yaml_scalar(value: object) -> str:
    return json.dumps(value, ensure_ascii=False)


def render_card_markdown(card: BrainCard, graph: KnowledgeGraph) -> str:
    lines: list[str] = [
        "---",
        f"id: {_yaml_scalar(card.id)}",
        f"card_type: {_yaml_scalar(card.card_type)}",
        f"title: {_yaml_scalar(card.title)}",
        f"status: {_yaml_scalar(card.status)}",
        f"confidence: {card.confidence}",
        f"updated_at: {_yaml_scalar(card.updated_at)}",
        f"category: {_yaml_scalar(card.tags.category)}",
        f"stability: {_yaml_scalar(card.tags.stability)}",
        f"visibility: {_yaml_scalar(card.tags.visibility)}",
        f"question_types: {_yaml_scalar(card.tags.question_types)}",
        f"topics: {_yaml_scalar(card.tags.topics)}",
        f"scenes: {_yaml_scalar(card.tags.scenes)}",
        f"archetypes: {_yaml_scalar(card.tags.archetypes)}",
        f"risks: {_yaml_scalar(card.tags.risks)}",
        f"decisive_conditions: {_yaml_scalar(card.decisive_conditions)}",
        f"boundary_note: {_yaml_scalar(card.boundary_note)}",
        f"kb_citation_ids: {_yaml_scalar(card.kb_citation_ids)}",
        "---",
        "",
        f"# {card.id} · {card.title}",
        "",
        f"> **核心判断 / 说明**：{card.statement}",
        "",
    ]

    if card.cue:
        lines.extend(["## 触发信号 (Cue)", "", card.cue, ""])
    if card.response:
        lines.extend(["## 应对策略 (Response)", "", card.response, ""])
    if card.steps:
        lines.extend(["## 执行步骤", ""])
        for idx, step in enumerate(card.steps, start=1):
            lines.append(f"{idx}. {step}")
        lines.append("")

    if card.conditions or card.exclusions or card.decisive_conditions:
        lines.extend(["## 适用条件与排除门槛", ""])
        if card.conditions:
            cond_json = json.dumps(card.conditions, ensure_ascii=False)
            lines.append(f"- 适用范围：`{cond_json}`")
        if card.decisive_conditions:
            lines.append(f"- 决定性追问条件：`{', '.join(card.decisive_conditions)}`")
        if card.exclusions:
            lines.append(f"- 排除条件：`{'；'.join(card.exclusions)}`")
        lines.append("")

    if card.boundary_note:
        lines.extend(["## 举一反三迁移边界", "", card.boundary_note, ""])

    if card.aliases or card.entity_subtype:
        lines.extend(["## 实体属性", ""])
        if card.entity_subtype:
            lines.append(f"- 实体子类型：`{card.entity_subtype}`")
        if card.aliases:
            lines.append(f"- 别名：`{', '.join(card.aliases)}`")
        lines.append("")

    if card.relations:
        lines.extend(["## 图谱关系边", ""])
        for rel in card.relations:
            note = f"（{rel.note}）" if rel.note else ""
            lines.append(f"- `{rel.relation_type}` → `{rel.target_id}`{note}")
        lines.append("")

    lines.extend(["## 关联知识库真实依据 (`kb_citation_ids`)", ""])
    if not card.kb_citation_ids:
        lines.append("- （暂无关联知识库条目）")
    else:
        for cid in card.kb_citation_ids:
            anchor = graph.kb_anchors.get(cid, {})
            title = anchor.get("title", cid)
            locator = anchor.get("locator", "")
            vis = anchor.get("visibility", "public")
            loc_suffix = f" · `{locator}`" if locator else ""
            lines.append(f"- `{cid}` [{vis}] — {title}{loc_suffix}")
    lines.append("")
    return "\n".join(lines)


def render_index_markdown(graph: KnowledgeGraph) -> str:
    by_type: dict[str, list[BrainCard]] = defaultdict(list)
    for card in graph.cards:
        by_type[card.card_type].append(card)

    summary = graph.source_summary
    src_mode = summary.get("kb_source_mode", "unknown")
    rec_cnt = summary.get("kb_record_count", 0)
    ext_mode = summary.get("extractor_mode", "rule")
    emb_mode = summary.get("embedding_mode", "disabled")
    card_cnt = summary.get("card_count", len(graph.cards))
    node_cnt = summary.get("node_count", len(graph.nodes))
    edge_cnt = summary.get("edge_count", len(graph.edges))

    lines: list[str] = [
        "# Leader 认知外脑与知识图谱总览（Stage 1）",
        "",
        f"- 生成时间：`{graph.generated_at}`",
        f"- 数据来源模式：`{src_mode}`（知识库条目 `{rec_cnt}` 条）",
        f"- 蒸馏与向量引擎：`{ext_mode}` ｜ 语义索引：`{emb_mode}`",
        f"- 产物规模：`{card_cnt}` 张卡片 ｜ `{node_cnt}` 节点 ｜ `{edge_cnt}` 条边",
        "",
        "## 一、7 大认知卡片清单",
        "",
    ]

    for ctype in CARD_TYPES:
        group = by_type.get(ctype, [])
        label = CARD_TYPE_LABELS.get(ctype, ctype)
        lines.extend([f"### {label}（{len(group)} 张）", ""])
        if not group:
            lines.extend(["- 暂无", ""])
            continue
        for card in group:
            vis = "私密" if card.tags.visibility == "private" else "公开"
            cites = ", ".join(card.kb_citation_ids) if card.kb_citation_ids else "无"
            rel_path = f"cards/{card.card_type}/{card.id}.md"
            lines.append(
                f"- [{card.id}]({rel_path}) **{card.title}** "
                f"(`{vis}` · 把握度 `{card.confidence}` · 关联 `{cites}`)"
            )
        lines.append("")

    guard_types = ("CONFLICTS", "EXCEPTION_OF", "SUPERSEDES")
    guardrails = [e for e in graph.edges if e.edge_type in guard_types]
    lines.extend(["## 二、冲突与例外护栏关系边", ""])
    if not guardrails:
        lines.append("- 暂无冲突或例外关系边")
    else:
        for edge in guardrails:
            note = f" — {edge.note}" if edge.note else ""
            edge_line = f"- `{edge.source}` —**{edge.edge_type}**→ `{edge.target}`{note}"
            lines.append(edge_line)
    lines.append("")

    lines.extend(["## 三、挂接知识库原文锚点清单", ""])
    for cid, anchor in graph.kb_anchors.items():
        kind = anchor.get("kind", "fact")
        vis = anchor.get("visibility", "public")
        title = anchor.get("title", cid)
        lines.append(f"- `{cid}` (`{kind}` · `{vis}`) — {title}")
    lines.append("")
    return "\n".join(lines)


def write_brain_artifacts(graph: KnowledgeGraph, out_dir: Path) -> dict[str, str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    cards_root = out_dir / "cards"
    for card in graph.cards:
        card.validate_and_normalize()
        card_path = cards_root / card.card_type / f"{check_card_id(card.id)}.md"
        atomic_text(card_path, render_card_markdown(card, graph))

    index_path = out_dir / "INDEX.md"
    atomic_text(index_path, render_index_markdown(graph))
    graph_path = out_dir / "graph" / "knowledge_graph.json"
    atomic_json(graph_path, graph.to_dict())

    return {
        "out_dir": str(out_dir),
        "index_path": str(index_path),
        "graph_path": str(graph_path),
        "cards_dir": str(cards_root),
    }


def load_knowledge_graph(brain_dir: Path) -> KnowledgeGraph:
    graph_path = brain_dir / "graph" / "knowledge_graph.json"
    if not graph_path.exists():
        raise FileNotFoundError(
            f"Knowledge graph not found at {graph_path}. Run `build` first."
        )
    raw = json.loads(graph_path.read_text(encoding="utf-8"))
    return KnowledgeGraph.from_dict(raw)
