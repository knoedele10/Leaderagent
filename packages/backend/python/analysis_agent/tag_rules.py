"""Tagging, condition, and entity extraction helpers for Stage 1."""

from __future__ import annotations

import re
from typing import Any

from .archetypes import detect_archetypes
from .kb_reader import RawKnowledgeRecord

TOPIC_RULES: list[tuple[str, str]] = [
    ("试听预约", r"试听|约课|预约|初审|复核"),
    ("改期管理", r"改期|顺延|改约|调课"),
    ("家长沟通", r"家长|安抚|话术|回复|抱怨"),
    ("优惠赠课", r"赠课|送课|优惠|折扣|减免|特批|促销|礼盒|礼包|工本费"),
    ("交接签约", r"交接|报名|签约|退费|课程包|单价|换班|换老师|换班主任"),
    ("交付排期", r"重点客户|客户交付|优先级|资源冲突|排期|探索"),
]

SCENE_RULES: list[tuple[str, str]] = [
    ("试听预约与改期", r"试听|预约|改期|初审|复核|调课"),
    ("家长嫌慢安抚沟通", r"嫌.*慢|太麻烦|安抚|等待|催|抱怨|烦"),
    ("优惠赠课特批把关", r"赠课|优惠|折扣|特批|减免|礼盒|工本费|免费送|补偿"),
    ("交付排期冲突裁决", r"交付|资源冲突|排期|内部探索|撞档"),
    ("顾问交接与签约核对", r"交接|报名|签约|退费|换班主任|换老师|转班"),
]

ENTITY_CATALOG: list[dict[str, Any]] = [
    {
        "id": "ENT-CAMPUS-XUHUI",
        "title": "上海徐汇校区",
        "subtype": "org",
        "aliases": ["徐汇", "徐汇校区", "上海徐汇"],
        "statement": (
            "线下试听与到店签约重点校区，"
            "执行提前 24 小时锁教室、开课前 6 小时登记改期规范。"
        ),
        "topics": ["试听预约", "改期管理"],
        "scenes": ["试听预约与改期"],
    },
    {
        "id": "ENT-ORG-TEACHING-OPS",
        "title": "教务排课组",
        "subtype": "org",
        "aliases": ["教务", "排课", "值班教务", "教务复核"],
        "statement": (
            "负责试听第二阶段复核、锁定师资教室、"
            "协调改期释放与实时名额看板维护。"
        ),
        "topics": ["试听预约", "改期管理"],
        "scenes": ["试听预约与改期"],
    },
    {
        "id": "ENT-PROJ-KEY-DELIVERY",
        "title": "已书面承诺节点重点客户项目",
        "subtype": "project",
        "aliases": ["重点客户", "客户项目", "交付节点", "履约"],
        "statement": (
            "拥有最高资源调度优先级；"
            "内部探索类需求资源紧张时必须让位于已书面确认节点客户。"
        ),
        "topics": ["交付排期"],
        "scenes": ["交付排期冲突裁决"],
    },
]


def detect_topics(text: str) -> list[str]:
    hits = [label for label, pat in TOPIC_RULES if re.search(pat, text)]
    return hits or ["通用运营"]


def detect_scenes(text: str) -> list[str]:
    hits = [label for label, pat in SCENE_RULES if re.search(pat, text)]
    return hits or ["常规咨询"]


def detect_risks(text: str) -> list[str]:
    risks: list[str] = []
    if re.search(r"赠课|送课|优惠|折扣|减免|退费|退款|补差价|报销|单价|收款|礼盒|礼包|工本费|手续费|补偿|折算|让利|免费送", text):
        risks.append("money")
    if re.search(r"承诺|答应|签约|延期|履约|报备|松口|担保|保证|协议外|私自", text):
        risks.append("external_commitment")
    if re.search(r"退费|清退|作废", text):
        risks.append("irreversible")
    if re.search(r"人事|晋升|辞退|调岗", text):
        risks.append("personnel")
    return risks


def detect_question_types(kind: str, text: str) -> list[str]:
    qtypes: list[str] = []
    if kind == "policy":
        qtypes.append("流程制度")
    if kind == "judgment" or re.search(r"优先|取舍|冲突|底线|不得|严禁", text):
        qtypes.append("决策取舍")
    if kind == "case" or re.search(r"家长|沟通|安抚|话术", text):
        qtypes.append("人和事的处理")
    return qtypes or ["专业判断"]


def extract_steps(text: str) -> list[str]:
    cleaned = re.sub(r"\s+", " ", text).strip()
    parts = [p.strip("；;。") for p in re.split(r"[；。\n]+", cleaned) if p.strip()]
    return parts[:4] if parts else [cleaned]


def extract_conditions(
    record: RawKnowledgeRecord,
) -> tuple[dict[str, Any], list[str], list[str]]:
    conditions: dict[str, Any] = {}
    exclusions: list[str] = []
    decisive: list[str] = []
    scope = record.scope or {}
    campus = scope.get("campus")
    if isinstance(campus, dict):
        if campus.get("kind") == "specific" and campus.get("names"):
            conditions["campus"] = list(campus["names"])
        elif campus.get("kind") == "all":
            conditions["campus"] = "all"
    fmt = scope.get("format")
    if fmt in ("online", "offline", "any"):
        conditions["format"] = fmt

    full_text = f"{record.title} {record.text}"
    is_general_trial = (
        "试听" in full_text
        and conditions.get("campus") == "all"
        and conditions.get("format") == "any"
    )
    if is_general_trial:
        decisive = ["campus", "format"]
    else:
        if fmt in ("online", "offline"):
            decisive.append("format")
        if isinstance(conditions.get("campus"), list):
            decisive.append("campus")

    if record.exceptions:
        exclusions.append(record.exceptions)
    if "非官方活动期" in full_text or "仅适用于" in full_text:
        exclusions.append("常态常规月度无官方活动批文不适用活动特批")

    return conditions, exclusions, list(dict.fromkeys(decisive))


def detect_entities_in_text(text: str) -> list[dict[str, Any]]:
    return [
        item for item in ENTITY_CATALOG
        if any(alias in text for alias in item["aliases"])
    ]


__all__ = [
    "ENTITY_CATALOG",
    "detect_archetypes",
    "detect_entities_in_text",
    "detect_question_types",
    "detect_risks",
    "detect_scenes",
    "detect_topics",
    "extract_conditions",
    "extract_steps",
]
