import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

export class ModelSettingsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelSettingsValidationError'
  }
}

const metadataHosts = new Set(['metadata', 'metadata.google.internal', 'metadata.azure.com', 'metadata.tencentyun.com'])
const restricted = new BlockList()
restricted.addSubnet('169.254.0.0', 16)
restricted.addSubnet('100.64.0.0', 10)
restricted.addSubnet('0.0.0.0', 8)
restricted.addSubnet('224.0.0.0', 4)
restricted.addSubnet('240.0.0.0', 4)
restricted.addSubnet('::', 96, 'ipv6')
restricted.addSubnet('64:ff9b::', 96, 'ipv6')
restricted.addSubnet('64:ff9b:1::', 48, 'ipv6')
// RFC 2765 translated, not the ::ffff:0:0/96 mapped format handled by BlockList's IPv4 rules.
restricted.addSubnet('::ffff:0:0:0', 96, 'ipv6')
restricted.addSubnet('fec0::', 10, 'ipv6')
restricted.addSubnet('ff00::', 8, 'ipv6')
restricted.addSubnet('fe80::', 10, 'ipv6')
restricted.addSubnet('fc00::', 7, 'ipv6')
const loopbacks = new BlockList()
loopbacks.addSubnet('127.0.0.0', 8)
loopbacks.addAddress('::1', 'ipv6')

export function normalizeModelHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function inBlockList(host: string, blocks: BlockList): boolean {
  const family = isIP(host)
  // BlockList also checks IPv4-mapped IPv6 against IPv4 ranges.
  return family !== 0 && blocks.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || inBlockList(host, loopbacks)
}

function isRestricted(host: string): boolean {
  // ::1 is the sole native loopback and overlaps the deprecated IPv4-compatible range.
  return host !== '::1' && (metadataHosts.has(host) || inBlockList(host, restricted))
}

export function isLocalEndpointUrl(rawUrl: string | undefined): boolean {
  try { return isLoopback(normalizeModelHost(new URL(rawUrl ?? '').hostname)) } catch { return false }
}

export function validateModelBaseUrl(raw: string): string {
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw new ModelSettingsValidationError('API Base URL 格式无效。') }
  const host = normalizeModelHost(url.hostname)
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || !isLoopback(host))) {
    throw new ModelSettingsValidationError('非本机模型接口必须使用 HTTPS。')
  }
  if (url.username || url.password) throw new ModelSettingsValidationError('API 地址中不能内嵌用户名或密码。')
  if (/[?#]/u.test(url.href)) throw new ModelSettingsValidationError('API Base URL 不可包含查询参数或片段。')
  if (isRestricted(host)) {
    throw new ModelSettingsValidationError('该主机地址存在安全限制，禁止配置为模型接口。')
  }
  return url.href.replace(/\/+$/, '')
}

type Address = { address: string; family: number }
type LookupAll = (host: string) => Promise<Address[]>

export async function resolveModelPeer(url: URL,
  lookupAll: LookupAll = host => lookup(host, { all: true })): Promise<Address> {
  const host = normalizeModelHost(url.hostname)
  if (isRestricted(host)) throw new Error('Model endpoint is restricted')
  const local = isLoopback(host)
  const family = isIP(host)
  const peers = host === 'localhost' ? [{ address: '127.0.0.1', family: 4 }]
    : family ? [{ address: host, family }] : await lookupAll(host)
  if (!peers.length || peers.some(peer => {
    const address = normalizeModelHost(peer.address)
    return !isIP(address) || isRestricted(address) || isLoopback(address) !== local
  })) throw new Error('Model endpoint resolved to a restricted address')
  return peers.find(peer => peer.family === 4) ?? peers[0]!
}
