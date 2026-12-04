import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  MODEL_PROVIDERS, ModelSettingsValidationError, type ModelSettingsInput, type ModelSettingsStore,
} from '../agent/index.js'
import { invalid, OpsError, readOpsJson, sendOps } from './ops-http.js'

let activeModelProbes = 0

function parseInput(body: Record<string, unknown>): ModelSettingsInput {
  const pickText = (key: string) => {
    const v = body[key]
    if (v === undefined) return undefined
    if (typeof v !== 'string') return invalid(`字段 ${key} 必须为字符串。`)
    return v
  }
  const provider = pickText('provider')
  const baseUrl = pickText('baseUrl')
  const apiKey = pickText('apiKey')
  const modelId = pickText('modelId')
  const modelLabel = pickText('modelLabel')
  const clearApiKey = body.clearApiKey === undefined ? undefined
    : typeof body.clearApiKey === 'boolean' ? body.clearApiKey : invalid('字段 clearApiKey 必须为布尔值。')
  const supportsImage = body.supportsImage === undefined ? undefined
    : typeof body.supportsImage === 'boolean' ? body.supportsImage : invalid('字段 supportsImage 必须为布尔值。')
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(clearApiKey !== undefined ? { clearApiKey } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(modelLabel !== undefined ? { modelLabel } : {}),
    ...(supportsImage !== undefined ? { supportsImage } : {}),
  }
}

export function createAdminSettingsRoutes(modelSettings?: ModelSettingsStore) {
  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> => {
    if (!modelSettings) return false
    if (path === '/api/admin/settings/model') {
      if (req.method === 'GET') {
        sendOps(res, 200, { ...modelSettings.getView(), providers: MODEL_PROVIDERS })
        return true
      }
      if (req.method === 'PUT') {
        const body = await readOpsJson(req)
        try {
          sendOps(res, 200, { ...modelSettings.save(parseInput(body)), providers: MODEL_PROVIDERS })
          return true
        } catch (err) {
          if (err instanceof ModelSettingsValidationError) return invalid(err.message)
          throw err
        }
      }
      if (req.method === 'DELETE') {
        sendOps(res, 200, { ...modelSettings.reset(), providers: MODEL_PROVIDERS })
        return true
      }
    }
    if (path === '/api/admin/settings/model/test' && req.method === 'POST') {
      const input = parseInput(await readOpsJson(req))
      if (activeModelProbes >= 2) throw new OpsError(429, 'REQUEST_CONFLICT', '模型连接探测繁忙，请稍后重试。')
      activeModelProbes += 1
      try {
        sendOps(res, 200, await modelSettings.testConnection(input))
        return true
      } catch (err) {
        if (err instanceof ModelSettingsValidationError) return invalid(err.message)
        throw err
      } finally {
        activeModelProbes -= 1
      }
    }
    return false
  }
}
