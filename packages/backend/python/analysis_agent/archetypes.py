"""Archetype detection and transferable mother-principle synthesis."""

from __future__ import annotations

import re
from typing import Any

from .llm_client import OllamaJsonClient
from .models import BrainCard, CardRelation, CardTags, compute_confidence

ARCHETYPE_CATALOG: list[dict[str, Any]] = [
    {
        "name": "合同外权益与费用让渡",
        "pattern": (
            r"赠课|送课|优惠|折扣|减免|特批|促销|礼盒|礼包|"
            r"工本费|手续费|免费送|额外送|补偿|折算|让利|豁免"
        ),
        "card_id": "SELF-ARCH-01",
        "card_type": "judgment",
        "edge_type": "EXEMPLIFIES",
        "title": "母原则：合同外额外权益与费用让渡不得擅自承诺",
        "statement": (
            "无论赠课、实物礼盒还是免工本费/手续费，"
            "凡超出当期书面政策的外延让渡一律不得口头先行答应。"
        ),
        "cue": "客户在标准课程包之外索要赠品、减免、免单、补偿或特殊折算时触发",
        "response": (
            "先稳住意向再说明“需后台核实当期配额与审批权限”，"
            "整理诉求交主管/领导拍板具体额度后再正式答复。"
        ),
        "steps": [
            "稳住客户意向：肯定合作诚意，不直接生硬回绝，改为核实当期合规配额。",
            "严禁口头担保：明确自身无权突破标准合同包，不在群聊或私聊先行松口。",
            "整理报批要素：写清拟报班型、实付金额、索要权益明细及理由提交领导拍板。",
        ],
        "boundary_note": "可迁移拒绝擅自承诺与缓冲话术；严禁编造具体免单金额、配额比例或活动期限。",
        "question_types": ["决策取舍", "人和事的处理"],
        "risks": ["money", "external_commitment"],
    },
    {
        "name": "跨岗交接与信息防断层",
        "pattern": (
            r"交接|换班|换班主任|换老师|换顾问|转班|接手|"
            r"重复问|问重了|没同步|两边问|档案|沟通记录|二传手"
        ),
        "card_id": "SELF-ARCH-02",
        "card_type": "judgment",
        "edge_type": "EXEMPLIFIES",
        "title": "母原则：内部跨岗流转不得让客户当二传手重复回答",
        "statement": (
            "人员轮换、升班换老师或跨部门接手时，必须内部先对齐四要素档案，"
            "由我方主动补课并致歉，严禁让家长重复说明诉求。"
        ),
        "cue": "涉及顾问交接、升班换班主任、跨岗转接或客户抱怨信息断层/重复询问时触发",
        "response": "先共情致歉并由我方牵头内部拉通四要素，约定新跟进人的明确回访时间。",
        "steps": [
            "共情揽责：认可家长时间宝贵，承诺由团队内部完成历史档案对齐。",
            "内部补齐四要素：找前任核清核心顾虑、已答应边界、未完事项与下次节点。",
            "带着方案回访：约定明确时间点（如今天 18:00 前）由新接手人直接对接。",
        ],
        "boundary_note": "可迁移内部先对齐四要素原则；严禁虚构不存在的《升班交接管理办法第X条》。",
        "question_types": ["流程制度", "人和事的处理"],
        "risks": [],
    },
    {
        "name": "客户等待焦虑与流程摩擦安抚",
        "pattern": (
            r"嫌.*慢|太麻烦|催|等不及|焦急|烦|不耐烦|敷衍|抱怨|不满"
        ),
        "card_id": "FW-ARCH-03",
        "card_type": "framework",
        "edge_type": "ORCHESTRATES",
        "title": "迁移打法：客户抱怨流程慢或内部摩擦三步安抚法",
        "statement": (
            "面对审核/等待/内部衔接造成的焦虑，采用「先共情时间成本 → "
            "把流程翻译成对客户的保障 → 给确定反馈时点」三步结构。"
        ),
        "cue": "客户抱怨流程繁琐、等待太久、沟通脱节或情绪不满时触发",
        "response": "不拿内部制度推诿，先共情再翻译流程价值，并给出至少一个可验证反馈时间点。",
        "steps": [
            "Step 1 共情时间成本：诚恳理解客户急切心态，先承接情绪再谈事。",
            "Step 2 翻译流程价值：说明核验步骤是为了避免后续错配或返工。",
            "Step 3 给出确定锚点：承诺具体反馈时刻（几点前给结果），切忌含糊说“尽快”。",
        ],
        "boundary_note": "可迁移安抚三步结构；对外承诺的具体回访时刻必须按团队实际值班节奏填写。",
        "question_types": ["人和事的处理"],
        "risks": [],
    },
    {
        "name": "承诺履约与资源排期冲突裁决",
        "pattern": (
            r"交付|优先级|资源.*冲突|排期|撞档|抽调|内部探索|延期|履约"
        ),
        "card_id": "SELF-ARCH-04",
        "card_type": "judgment",
        "edge_type": "EXEMPLIFIES",
        "title": "母原则：已书面承诺客户履约节点优先于内部非刚性探索",
        "statement": (
            "师资、人力或交付档期冲突时，已对客户形成书面/契约承诺的履约事项优先保障，"
            "内部探索与非紧急优化默认顺延。"
        ),
        "cue": "外部客户履约与内部项目/临时插单争夺人力、师资或时间档期时触发",
        "response": "保外部书面承诺履约；若客观人力确实不足须先报备负责人再与客户协商。",
        "steps": [
            "盘点刚性边界：核对所有涉及事项中哪些已有书面节点与违约风险。",
            "保外延内：优先锁定外部承诺人力，内部探索类需求顺延排期复议。",
            "延期报备：确需调整外部交付时，先内部报备负责人再诚恳同步新窗口。",
        ],
        "boundary_note": "可迁移优先级裁决顺序；具体顺延周期（如一周）视当期实际人力负荷定夺。",
        "question_types": ["决策取舍"],
        "risks": ["external_commitment"],
    },
    {
        "name": "多条件门禁与分场景执行核验",
        "pattern": r"试听|约课|预约|改期|调课|请假|补课|校区|线上|线下",
        "card_id": "FW-ARCH-05",
        "card_type": "framework",
        "edge_type": "ORCHESTRATES",
        "title": "迁移打法：受校区/形式/班型约束事项先核条件后给细则",
        "statement": (
            "遇到受地域校区、线上线下形式或班型版本影响的执行规则时，"
            "缺失决定性条件严禁硬猜数字时限，须先给安全前置核对并追问补全。"
        ),
        "cue": "询问具体执行时限、改期门槛、退费折算等高度依赖前置适用条件的问题时触发",
        "response": "先核查是否具备校区/形式/班型条件；缺条件先追问（最多5轮），有则精准落地。",
        "steps": [
            "Step 1 核验适用前提：拆出校区、线上/线下、班型或合约版本等决定性变量。",
            "Step 2 缺失追问补全：条件不全只给通用核对清单并自然追问，严禁替不同场景拍脑袋。",
            "Step 3 缺失规则止损：若未检索到该班型书面规则，明确告知边界并提报主管确认。",
        ],
        "boundary_note": "可迁移条件核验框架；具体小时数、扣费比例或教室锁定时限严禁跨场景瞎编。",
        "question_types": ["流程制度"],
        "risks": [],
    },
]


def detect_archetypes(text: str) -> list[str]:
    return [item["name"] for item in ARCHETYPE_CATALOG if re.search(item["pattern"], text)]


def _refine_statement(
    spec: dict[str, Any],
    support_cards: list[BrainCard],
    llm_client: OllamaJsonClient | None,
    mode: str,
) -> tuple[str, str]:
    base_stmt = str(spec["statement"])
    if mode not in ("auto", "llm") or llm_client is None or not llm_client.is_available():
        return base_stmt, "rule"
    snippets = "\n".join(f"- {c.title}: {c.statement}" for c in support_cards[:4])
    prompt = f"问题原型：{spec['name']}\n依据摘录：\n{snippets}\n默认母原则：{base_stmt}"
    sys_msg = (
        '请提炼一句跨场景可迁移的中文母原则（<=65字，去掉具体人名/礼物/小时数），'
        '输出 JSON: {"statement": string}。'
    )
    resp = llm_client.complete_json(sys_msg, prompt, timeout=20.0)
    if resp and isinstance(resp.get("statement"), str) and resp["statement"].strip():
        return resp["statement"].strip(), "ollama_llm"
    return base_stmt, "rule"


def synthesize_archetype_cards(
    base_cards: list[BrainCard],
    llm_client: OllamaJsonClient | None,
    mode: str,
    now_iso: str,
) -> tuple[list[BrainCard], str]:
    """Synthesize transferable mother-principle & framework cards from base cards."""
    synthesized: list[BrainCard] = []
    used_llm = False
    for spec in ARCHETYPE_CATALOG:
        aname = str(spec["name"])
        supports = [
            c for c in base_cards
            if c.card_type != "entity" and aname in c.tags.archetypes
        ]
        if not supports:
            continue
        pub_cites: list[str] = []
        topics: list[str] = []
        scenes: list[str] = []
        risks = list(spec["risks"])
        for sc in supports:
            topics.extend(sc.tags.topics)
            scenes.extend(sc.tags.scenes)
            if sc.tags.visibility == "public":
                pub_cites.extend(sc.kb_citation_ids)

        all_cites = list(dict.fromkeys(pub_cites))
        if not all_cites:
            for sc in supports:
                all_cites.extend(sc.kb_citation_ids)
            all_cites = list(dict.fromkeys(all_cites))

        stmt, smode = _refine_statement(spec, supports, llm_client, mode)
        if smode == "ollama_llm":
            used_llm = True

        card_id = str(spec["card_id"])
        edge_type = str(spec["edge_type"])
        rels: list[CardRelation] = []
        for sc in supports:
            if edge_type == "ORCHESTRATES":
                rels.append(CardRelation("ORCHESTRATES", sc.id, f"归纳自{sc.title}"))
            else:
                sc.relations.append(CardRelation("EXEMPLIFIES", card_id, f"印证母原则：{aname}"))

        synthesized.append(
            BrainCard(
                id=card_id,
                card_type=str(spec["card_type"]),
                title=str(spec["title"]),
                statement=stmt,
                cue=str(spec["cue"]),
                response=str(spec["response"]),
                steps=list(spec["steps"]),
                boundary_note=str(spec["boundary_note"]),
                tags=CardTags(
                    category="决策原则" if spec["card_type"] == "judgment" else "思维方式",
                    stability="相对稳定",
                    visibility="public",
                    question_types=list(spec["question_types"]),
                    topics=list(dict.fromkeys(topics)) or ["通用运营"],
                    scenes=list(dict.fromkeys(scenes)) or ["常规咨询"],
                    archetypes=[aname],
                    risks=list(dict.fromkeys(risks)),
                ),
                relations=rels,
                kb_citation_ids=all_cites,
                status="confirmed",
                confidence=compute_confidence("interview", len(supports), confirmed=True),
                updated_at=now_iso,
            ).validate_and_normalize()
        )
    return synthesized, ("ollama_llm" if used_llm else "rule")
