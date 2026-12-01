export type SearchConditions = { campus?: string; format?: 'online' | 'offline' }

export type KnowledgeScope = {
  campus?: { kind: 'all' | 'unknown' } | { kind: 'specific'; names: string[] }
  format?: 'online' | 'offline' | 'any' | 'unknown'
}
