import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { analyzeTurn } from '../agent/understand.js'
import type { KnowledgeConditions, KnowledgePurpose, KnowledgeRetrieveInput } from './port.js'

const pilotViewer = { userId: 'knowledge-pilot-readiness', role: 'employee' } as const
const knownConditionKeys = ['campus', 'format', 'courseType', 'learnerGroup', 'refundStage', 'refundTask'] as const
const purposes: readonly KnowledgePurpose[] = ['policy', 'fact', 'case', 'mixed']

export function retrievalConditions(input: KnowledgeConditions | undefined): KnowledgeConditions | undefined {
  const conditions: KnowledgeConditions = {}
  for (const key of knownConditionKeys) {
    const value = input?.[key]?.trim()
    if (key === 'format') {
      if (value === 'online' || value === 'offline') conditions.format = value
    } else if (key === 'refundStage') {
      if (value === 'before_start' || value === 'after_start') conditions.refundStage = value
    } else if (value) {
      conditions[key] = value
    }
  }
  return Object.keys(conditions).length ? conditions : undefined
}

export type PilotConfiguration =
  | { status: 'not_configured' | 'invalid' }
  | { status: 'configured'; cases: Array<{ request: KnowledgeRetrieveInput; expectedCitationIds: string[] }> }

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid pilot object')
  return value as Record<string, unknown>
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid pilot string')
  return value.trim()
}

export function parsePilotManifest(raw: string): PilotConfiguration {
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!Array.isArray(parsed)) return { status: 'invalid' }

    const seenIds = new Set<string>()
    const cases: Extract<PilotConfiguration, { status: 'configured' }>['cases'] = []
    for (const value of parsed) {
      const item = asRecord(value)
      const id = optionalString(item.id)
      const query = optionalString(item.query)
      if (!id || !query || seenIds.has(id)) return { status: 'invalid' }
      seenIds.add(id)
      if (item.mode === 'manual') continue
      if (item.mode !== 'evidence' || !Array.isArray(item.expectedCitationIds) || !item.expectedCitationIds.length
        || item.expectedCitationIds.some((citation: unknown) => typeof citation !== 'string' || !citation.trim())) {
        return { status: 'invalid' }
      }

      const purpose = optionalString(item.purpose) as KnowledgePurpose | undefined
      if (purpose && !purposes.includes(purpose)) return { status: 'invalid' }
      const understood = analyzeTurn({ prompt: query })
      if (understood.intent === 'social' || understood.intent === 'realtime_record') return { status: 'invalid' }

      const explicitConditions: KnowledgeConditions = {}
      if (item.conditions !== undefined) {
        for (const [key, rawCondition] of Object.entries(asRecord(item.conditions))) {
          if (!(knownConditionKeys as readonly string[]).includes(key)) return { status: 'invalid' }
          const condition = optionalString(rawCondition)
          if (key === 'format' && condition !== 'online' && condition !== 'offline') return { status: 'invalid' }
          if (key === 'refundStage' && condition !== 'before_start' && condition !== 'after_start') return { status: 'invalid' }
          explicitConditions[key] = condition
        }
      }
      const conditions = retrievalConditions({ ...understood.conditions, ...explicitConditions })
      const scenario = optionalString(item.scenario) ?? understood.scenario
      const task = optionalString(item.task) ?? understood.task
      cases.push({
        request: {
          viewer: pilotViewer,
          query,
          purpose: purpose ?? understood.purpose,
          ...(scenario ? { scenario } : {}),
          ...(task ? { task } : {}),
          ...(conditions ? { conditions } : {}),
        },
        expectedCitationIds: item.expectedCitationIds.map((citation: string) => citation.trim()),
      })
    }
    return cases.length ? { status: 'configured', cases } : { status: 'invalid' }
  } catch {
    return { status: 'invalid' }
  }
}

export function loadPilotManifest(path: string | undefined): PilotConfiguration {
  if (!path?.trim()) return { status: 'not_configured' }
  try {
    const filename = resolve(process.env.INIT_CWD || process.cwd(), path)
    return parsePilotManifest(readFileSync(filename, 'utf8'))
  } catch {
    return { status: 'invalid' }
  }
}
