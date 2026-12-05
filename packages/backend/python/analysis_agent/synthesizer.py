"""Synthesize Framework, Style, and Skill cards dynamically from base cards."""

from __future__ import annotations

from collections import defaultdict

from .kb_reader import RawKnowledgeRecord
from .llm_client import OllamaJsonClient
from .models import BrainCard, CardRelation, CardTags, compute_confidence


def _public_cites(members: list[BrainCard]) -> list[str]:
    cites: list[str] = []
    for m in members:
        if m.tags.visibility == "public":
            cites.extend(m.kb_citation_ids)
    if not cites:
        for m in members:
            cites.extend(m.kb_citation_ids)
    return list(dict.fromkeys(cites))


def _decisive_scope(members: list[BrainCard]) -> list[str]:
    scope: set[str] = set()
    for member in members:
        if member.tags.visibility != "public":
            continue
        names = member.conditions.get("campus")
        if isinstance(names, list) and any(
            isinstance(name, str) and name.strip().casefold() not in {"", "all", "any", "unknown"} for name in names
        ):
            scope.add("campus")
        form = member.conditions.get("format")
        choices = form if isinstance(form, list) else [form]
        if any(value in ("online", "offline") for value in choices):
            scope.add("format")
    return [key for key in ("campus", "format") if key in scope]


def build_framework_cards(
    base_cards: list[BrainCard],
    now_iso: str,
) -> list[BrainCard]:
    """Build domain frameworks by scene & relation clusters without hardcoded IDs."""
    non_entities = [c for c in base_cards if c.card_type != "entity"]
    frameworks: list[BrainCard] = []

    trial_members = [c for c in non_entities if "试听预约与改期" in c.tags.scenes]
    if trial_members:
        decisive = _decisive_scope(trial_members)
        labels = {"campus": "适用校区", "format": "线上或线下"}
        required = "与".join(labels[key] for key in decisive)
        scope_check = f"先核清{required}" if required else "先核对适用依据"
        frameworks.append(
            BrainCard(
                id="FW-0001",
                card_type="framework",
                title="试听预约与改期两步核验框架",
                statement=f"{scope_check}，再串行执行顾问初审与教务复核。",
                cue="员工询问试听预约、改期时限或流程准备时触发",
                response="依据缺少适用条件时先问清条件，条件齐全后匹配具体细则。",
                steps=[
                    f"Step 1：{scope_check}；仅在依据明确区分适用条件时追问。",
                    "Step 2：按「顾问初审 -> 教务复核」串联推进，标明改期提前量。",
                ],
                decisive_conditions=decisive,
                boundary_note="通用步骤可答；具体改期小时数与锁教室时限仅按已核实的适用依据输出。",
                tags=CardTags(
                    category="思维方式",
                    stability="相对稳定",
                    visibility="public",
                    question_types=["流程制度"],
                    topics=["试听预约", "改期管理"],
                    scenes=["试听预约与改期"],
                    archetypes=["多条件门禁与分场景执行核验"],
                ),
                relations=[CardRelation("ORCHESTRATES", m.id) for m in trial_members],
                kb_citation_ids=_public_cites(trial_members),
                status="confirmed",
                confidence=compute_confidence("document", len(trial_members), confirmed=True),
                updated_at=now_iso,
            ).validate_and_normalize()
        )

    promo_members = [
        c for c in non_entities
        if "优惠赠课特批把关" in c.tags.scenes
        or ("合同外权益与费用让渡" in c.tags.archetypes and any(r.relation_type == "CONFLICTS" for r in c.relations))
    ]
    if promo_members:
        frameworks.append(
            BrainCard(
                id="FW-0002",
                card_type="framework",
                title="无制度特批与口径冲突风控框架",
                statement="存在冲突案例或缺少当期书面优惠制度时，严禁替领导先行对外承诺。",
                cue="员工询问能否赠课、打折、送礼盒、减免或特批时触发",
                response="拒绝口头松口承诺，给缓冲核实话术并转领导书面拍板额度。",
                steps=[
                    "Step 1：检查是否有当期正式优惠制度，冲突案例不作常态依据。",
                    "Step 2：置 low 把握度与 external_commitment 风险并转领导确认。",
                ],
                boundary_note="可给缓冲话术，严禁替领导承诺赠课节数、礼盒配额或减免比例。",
                tags=CardTags(
                    category="思维方式",
                    stability="相对稳定",
                    visibility="public",
                    question_types=["决策取舍"],
                    topics=["优惠赠课"],
                    scenes=["优惠赠课特批把关"],
                    archetypes=["合同外权益与费用让渡"],
                    risks=["money", "external_commitment"],
                ),
                relations=[CardRelation("ORCHESTRATES", m.id) for m in promo_members],
                kb_citation_ids=_public_cites(promo_members),
                status="confirmed",
                confidence=compute_confidence("interview", len(promo_members), confirmed=True),
                updated_at=now_iso,
            ).validate_and_normalize()
        )
    return frameworks


def build_style_card(
    records: list[RawKnowledgeRecord],
    llm_client: OllamaJsonClient | None,
    mode: str,
    now_iso: str,
) -> tuple[BrainCard, str]:
    cites = [r.citation_id for r in records if r.kind in ("judgment", "case")]
    if not cites:
        cites = [r.citation_id for r in records[:2]]

    statement = "结论先行、先稳情绪、后定边界；未见书面依据或领导拍板前绝不松口承诺。"
    steps = [
        "1. 面对家长或客户抱怨先共情时间成本，再给原因与确定反馈时点；",
        "2. 涉及退费、赠课或额外让渡时宁可等审批也绝不先口头担保；",
        "3. 资源冲突时优先保对外部客户已书面承诺的履约节点；内部流转禁止让家长重复回答。",
    ]
    llm_mode = "rule"

    if mode in ("auto", "llm") and llm_client is not None and llm_client.is_available():
        snips = "\n".join(f"- [{r.kind}] {r.title}: {r.text[:140]}" for r in records[:8])
        sys_prompt = (
            "你是领导风格蒸馏器，输出 JSON: "
            '{"statement": string, "steps": string[]}，不超过 3 步。'
        )
        resp = llm_client.complete_json(sys_prompt, f"摘录：\n{snips}", timeout=25.0)
        if resp and isinstance(resp.get("statement"), str) and resp["statement"].strip():
            statement = resp["statement"].strip()
            raw_steps = resp.get("steps")
            if isinstance(raw_steps, list):
                cleaned = [str(s).strip() for s in raw_steps if str(s).strip()]
                if cleaned:
                    steps = cleaned[:4]
            llm_mode = "ollama_llm"

    card = BrainCard(
        id="STYLE-0001",
        card_type="style",
        title="领导数字分身表达与决策风格档案",
        statement=statement,
        cue="对外答复同事或家长口径润色时全局启用",
        response="用短句先说边界与做法；类比新问题给打法但不编造制度条款。",
        steps=steps,
        boundary_note="类比推理时可迁移沟通姿态与决策顺序，严禁杜撰不存在的制度条号或数字金额。",
        tags=CardTags(
            category="表达习惯",
            stability="相对稳定",
            visibility="public",
            question_types=["决策取舍", "人和事的处理"],
            topics=["通用运营", "家长沟通", "交付排期"],
            scenes=["常规咨询"],
        ),
        kb_citation_ids=cites,
        status="confirmed",
        confidence=compute_confidence("interview", max(1, len(cites)), confirmed=True),
        updated_at=now_iso,
    ).validate_and_normalize()
    return card, llm_mode


def build_skill_cards(
    all_core_cards: list[BrainCard],
    style_id: str | None,
    now_iso: str,
) -> list[BrainCard]:
    clusters: dict[str, list[BrainCard]] = defaultdict(list)
    for card in all_core_cards:
        if card.card_type in ("style", "skill"):
            continue
        for scene in card.tags.scenes:
            clusters[scene].append(card)

    skills: list[BrainCard] = []
    for idx, (scene, members) in enumerate(clusters.items(), start=1):
        pub_cites: list[str] = []
        topics: list[str] = []
        archetypes: list[str] = []
        risks: list[str] = []
        decisive: list[str] = []
        qtypes: list[str] = []
        steps: list[str] = []
        boundaries: list[str] = []
        rels: list[CardRelation] = []

        for m in members:
            rels.append(CardRelation("ORCHESTRATES", m.id))
            topics.extend(m.tags.topics)
            archetypes.extend(m.tags.archetypes)
            risks.extend(m.tags.risks)
            decisive.extend(m.decisive_conditions)
            qtypes.extend(m.tags.question_types)
            if m.boundary_note and m.tags.visibility == "public":
                boundaries.append(m.boundary_note)
            if m.tags.visibility == "public":
                pub_cites.extend(m.kb_citation_ids)
                if m.card_type != "entity":
                    steps.append(f"[{m.card_type}] {m.title}：{m.statement}")

        if style_id is not None:
            rels.append(CardRelation("ORCHESTRATES", style_id, "挂载领导风格卡"))
        topic_list = list(dict.fromkeys(topics))
        arch_list = list(dict.fromkeys(archetypes))
        skills.append(
            BrainCard(
                id=f"SKILL-{idx:04d}",
                card_type="skill",
                title=f"场景技能：{scene}",
                statement=f"整合「{scene}」的规则、案例、母原则与风险边界，支持精准命中与举一反三。",
                cue=f"提问命中场景「{scene}」、主题「{'/'.join(topic_list)}」或原型「{'/'.join(arch_list)}」",
                response=steps[0] if steps else f"围绕场景「{scene}」核验依据后作答。",
                steps=steps[:6] or [f"优先核验场景「{scene}」公开依据，条件缺失先追问。"],
                decisive_conditions=list(dict.fromkeys(decisive)),
                boundary_note="；".join(list(dict.fromkeys(boundaries))[:3]),
                tags=CardTags(
                    category="打法",
                    stability="相对稳定",
                    visibility="public",
                    question_types=list(dict.fromkeys(qtypes)) or ["专业判断"],
                    topics=topic_list,
                    scenes=[scene],
                    archetypes=arch_list,
                    risks=list(dict.fromkeys(risks)),
                ),
                relations=rels,
                kb_citation_ids=list(dict.fromkeys(pub_cites)),
                status="confirmed",
                confidence=compute_confidence("document", len(members), confirmed=True),
                updated_at=now_iso,
            ).validate_and_normalize()
        )
    return skills
