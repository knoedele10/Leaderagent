import unittest

from analysis_agent.models import BrainCard, CardTags
from analysis_agent.synthesizer import build_framework_cards, build_skill_cards


class FrameworkScopeTest(unittest.TestCase):
    def test_campus_is_inherited_only_from_concrete_public_members(self):
        def member(identifier, conditions, visibility="public"):
            return BrainCard(id=identifier, card_type="policy_rule", title="预约依据", statement="提交申请",
                             cue="预约", response="先提交申请", conditions=conditions,
                             tags=CardTags(scenes=["试听预约与改期"], visibility=visibility))

        now = "2026-03-01T01:00:00Z"
        members = [member("RULE-1", {"format": "offline", "campus": ["any", "unknown"]}),
                   member("RULE-2", {"campus": ["不公开的校区"]}, "private")]
        framework, = build_framework_cards(members, now)
        skill, = build_skill_cards([*members, framework], None, now)
        self.assertEqual(framework.decisive_conditions, ["format"])
        self.assertEqual(skill.decisive_conditions, ["format"])
        self.assertNotIn("校区", framework.statement + "\n".join(framework.steps))

        members.append(member("RULE-3", {"campus": ["星河校区"], "format": "offline"}))
        framework, = build_framework_cards(members, now)
        skill, = build_skill_cards([*members, framework], None, now)
        self.assertEqual(framework.decisive_conditions, ["campus", "format"])
        self.assertEqual(skill.decisive_conditions, ["campus", "format"])
