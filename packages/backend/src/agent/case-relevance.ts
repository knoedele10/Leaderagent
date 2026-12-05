import type { BrainCard } from '../brain-bridge/index.js'

// Remove conversational scaffolding before forming bigrams so it cannot join unrelated content words.
const scaffolding = /一般来说|不知道|可不可以|能不能|怎么办|为什么|怎么样|是不是|需不需要|想了解|想知道|我想问|怎么|如何|怎样|什么|可以|应该|是否|如果|问题|处理|排查|请问|一下|一般|这个|那个|一个|我们|咱们|你们|他们|对方|具体|情况|觉得|把它|它们|的时候|时候|之前|之后|补充背景|家长|学生|学员|老师|客户|同事|顾问|回复|说明|解释|告诉|建议|流程|需要|可以先|先确认|先了解|继续|有关|相关|线上|线下|上线|上课|反馈|调整|有没有|没有|成功|一位|一名|步骤|哪些|地方|这边|那边|然后|接着|还有|或者|以及|就是|也是|不是|还是|已经|目前|现在|最后|顺便|帮我|想要|打算|准备/gu
const particles = /[的了吗么呢啊呀着吧]+/gu
const words = /\p{Script=Han}{2,}|[a-z0-9]+(?:[._/-][a-z0-9]+)*/gu
const strictScenarios = new Set(['payment', 'invoice', 'transfer'])

export function caseTerms(value: string): Set<string> {
  const terms = new Set<string>()
  for (const word of value.normalize('NFKC').toLowerCase().replace(scaffolding, ' ').replace(particles, ' ').match(words) ?? []) {
    if (/^[a-z0-9]/u.test(word)) {
      if (word.length >= 2) terms.add(word)
      continue
    }
    const chars = [...word]
    for (let index = 1; index < chars.length; index++) terms.add(chars[index - 1]! + chars[index]!)
  }
  return terms
}

export function caseOverlap(queryTerms: ReadonlySet<string>, value: string): number {
  if (queryTerms.size === 0) return 0
  const terms = caseTerms(value)
  let overlap = 0
  for (const term of queryTerms) if (terms.has(term)) {
    // An exact structured identifier carries more information than an incidental short word.
    overlap += /^[a-z][a-z0-9._/-]*\d/u.test(term) ? 6 : /^[a-z0-9]/u.test(term) ? 2 : 1
  }
  return overlap
}

export function minimumCaseOverlap(queryTerms: ReadonlySet<string>): number {
  return Math.min(5, Math.max(2, Math.ceil(queryTerms.size / 4)))
}

export function caseHasNoLexicalSupport(card: BrainCard, queryTerms: ReadonlySet<string>, scenario?: string): boolean {
  return card.card_type === 'case_summary' && needsCaseOverlap(card, queryTerms, scenario) && card.match_score?.literal === 0
    && caseOverlap(queryTerms, [card.title, card.statement, ...card.steps ?? [], card.response].join('\n')) === 0
}

export function needsCaseOverlap(card: BrainCard, queryTerms: ReadonlySet<string>, scenario?: string): boolean {
  const score = card.match_score
  return (!scenario || strictScenarios.has(scenario)) && queryTerms.size >= 2 && score?.archetype === 0
}
