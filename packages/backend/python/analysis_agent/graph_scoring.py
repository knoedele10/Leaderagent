"""Rank visible graph cards by literal, archetype and vector evidence."""

from __future__ import annotations

from dataclasses import asdict, dataclass
import re
from unicodedata import normalize

from .archetypes import detect_archetypes
from .models import BrainCard
from .semantic_index import cosine_similarity

MIN_COSINE = 0.54
MIN_TOTAL = 2.2
RISK_COSINE = 0.58
SEED_LIMIT = 4
NOISE_BIGRAMS = set(
    "家长 客户 学员 老师 顾问 员工 领导 主管 同事 我们 怎么 么回 如何 怎样 什么 可以 能不 不能 应该 问题 "
    "情况 这个 那个 非常 有点 今天 明天 最近 准备 打算 已经 需要 是否 处理 回复 一下 一点 觉得 抱怨 现在 "
    "方面 规定 规范 原则 案例 沟通 说明 解释 告诉 知道".split()
)
STOP_TOKENS = set("家长 客户 学员 老师 顾问 怎么 怎么回 怎么办 怎么处理".split())
TECH_TERMS = re.compile(r"[a-z0-9]+(?:[._/-][a-z0-9]+)*")


@dataclass(frozen=True)
class MatchScore:
    cosine: float | None = None
    literal: float = 0.0
    archetype: float = 0.0
    semantic: float = 0.0
    case_detail: float = 0.0

    @property
    def total(self) -> float:
        return self.literal + self.archetype + self.semantic + self.case_detail

    def qualifies(self) -> bool:
        return (self.cosine is not None and self.cosine >= MIN_COSINE) or self.total >= MIN_TOTAL

    def direct(self, card: BrainCard) -> bool:
        return card.card_type in ("policy_rule", "case_summary") and (
            self.literal >= 4 or (self.cosine is not None and self.cosine >= 0.82 and self.literal >= 2)
        )

    def serialize(self, hop: int) -> dict:
        return {**asdict(self), "total": self.total, "hop": hop}


def _bigrams(text: str) -> set[str]:
    runs = re.findall(r"[\u4e00-\u9fa5]{2,}", text)
    return {run[i:i + 2] for run in runs for i in range(len(run) - 1)} - NOISE_BIGRAMS


def _semantic(cosine: float | None) -> float:
    if cosine is None or cosine <= 0.50:
        return 0.0
    if cosine >= MIN_COSINE:
        return MIN_TOTAL + (cosine - MIN_COSINE) * 28.0
    return MIN_TOTAL * (cosine - 0.50) / (MIN_COSINE - 0.50)


def _case_detail_score(response: str, bigrams: set[str], technical: set[str]) -> float:
    text = normalize("NFKC", response).lower()
    strongest = max((len(bigrams & _bigrams(part)) for part in re.split(r"[。；！？!?\n]", text)), default=0)
    # A handful of matches in the same passage are stronger than incidental words across the whole record.
    phrase_score = min(6.4, strongest * 1.6) if strongest >= 2 else 0
    return max(phrase_score, 4.0 if technical.intersection(TECH_TERMS.findall(text)) else 0.0)


def _score(card: BrainCard, query: str, tokens: list[str], bigrams: set[str], archetypes: set[str],
           query_vector: list[float] | None, vector: list[float] | None, technical: set[str]) -> MatchScore:
    topics = [topic for topic in card.tags.topics if topic != "通用运营"]
    scenes = [scene for scene in card.tags.scenes if scene != "常规咨询"]
    core = " ".join([card.title, card.statement, *card.aliases, *topics, *scenes])
    literal = (sum(4.5 for alias in card.aliases if alias in query) + sum(3 for topic in topics if topic in query)
               + sum(2 for token in tokens if token in core) + min(12, len(bigrams & _bigrams(core)) * 1.6))
    detail = 0.0
    if card.card_type == "case_summary":
        case_text = "\n".join([*card.steps, card.response])
        detail = max(0.0, _case_detail_score(case_text, bigrams, technical) - literal)
    hits = len(archetypes.intersection(card.tags.archetypes))
    weight = 7.5 if card.id.startswith(("SELF-ARCH-", "FW-ARCH-")) else (
        5 if card.card_type in ("judgment", "framework") else 3
    )
    cosine = None
    if query_vector and vector and len(query_vector) == len(vector) and any(query_vector) and any(vector):
        cosine = max(-1.0, min(1.0, cosine_similarity(query_vector, vector)))
    return MatchScore(cosine, literal, hits * weight, _semantic(cosine), detail)


def score_cards(cards: list[BrainCard], query: str, query_vector: list[float] | None,
                vectors: dict[str, list[float]] | None) -> tuple[dict[str, MatchScore], list[str]]:
    if not query.strip():
        return {c.id: MatchScore() for c in cards}, []
    tokens = [t for t in re.split(r"[\s，。？！?!、,：:；;]+", query) if len(t) >= 2 and t not in STOP_TOKENS]
    bigrams, archetypes = _bigrams(query), detect_archetypes(query)
    technical = {term for term in TECH_TERMS.findall(normalize("NFKC", query).lower())
                 if len(term) >= 3 and re.search("[a-z]", term)}
    return {
        c.id: _score(c, query, tokens, bigrams, set(archetypes), query_vector, (vectors or {}).get(c.id), technical)
        for c in cards
    }, archetypes


def rank_score(score: MatchScore) -> tuple[float, float]:
    return score.total, score.cosine if score.cosine is not None else -2.0


def select_seeds(cards: list[BrainCard], scores: dict[str, MatchScore], explicit_ids: list[str] | None,
                 ) -> tuple[list[str], list[str]]:
    available = {c.id: c for c in cards}
    seeds = list(dict.fromkeys(cid for cid in explicit_ids or [] if cid in available))[:SEED_LIMIT]
    ranked = sorted((c.id for c in cards if c.card_type != "style" and scores[c.id].qualifies()),
                    key=lambda cid: (-rank_score(scores[cid])[0], -rank_score(scores[cid])[1], cid))
    seeds.extend(cid for cid in ranked if cid not in seeds)
    seeds = seeds[:SEED_LIMIT]
    return seeds, [cid for cid in seeds if scores[cid].direct(available[cid])]
