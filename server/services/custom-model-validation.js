import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'

const allowedKeys = new Set(['model', 'baseUrl', 'apiKey', 'authType'])

export class CustomModelConfigError extends Error {
  constructor(code, message = '自定义模型配置无效。') {
    super(message)
    this.code = code
  }
}

function assertString(value, name, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new CustomModelConfigError('CUSTOM_MODEL_INVALID', `${name} 无效。`)
  }
  return value.trim()
}

function ipv4IsForbidden(ip) {
  const [a, b] = ip.split('.').map(Number)
  return a === 0 || a === 127 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 192 && (b === 0 || b === 2)) || (a === 198 && (b === 18 || b === 19 || b === 51))
    || (a === 203 && b === 0) || a >= 224
}

function ipv6ToBigInt(ip) {
  const [head, tail = ''] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  return words.reduce((value, word) => (value << 16n) + BigInt(`0x${word || '0'}`), 0n)
}

function inIpv6Range(value, prefix, bits) {
  return value >> BigInt(128 - bits) === prefix >> BigInt(128 - bits)
}

function ipv4FromLow32(value) {
  const low = Number(value & 0xffffffffn)
  return [low >>> 24, (low >>> 16) & 255, (low >>> 8) & 255, low & 255].join('.')
}

export function isForbiddenAddress(address) {
  const family = isIP(address)
  if (family === 4) return ipv4IsForbidden(address)
  if (family !== 6) return true
  const normalized = new URL(`https://[${address}]`).hostname.slice(1, -1)
  const value = ipv6ToBigInt(normalized)
  // IPv4-mapped literals are often canonicalized to hexadecimal by URL parsing.
  // Check their low 32 bits rather than relying on a dotted-text representation.
  if (inIpv6Range(value, 0xffffn << 32n, 96)) return ipv4IsForbidden(ipv4FromLow32(value))
  // Allow private IPv6 model endpoints, excluding AWS and Google metadata addresses.
  if (inIpv6Range(value, 0xfc00n << 112n, 7)) return normalized === 'fd00:ec2::254' || normalized === 'fd20:ce::254'
  // Exclude translation and tunnel prefixes (for example NAT64 and 6to4).
  if (!inIpv6Range(value, 0x2000n << 112n, 3)) return true
  return inIpv6Range(value, 0x20010db8n << 96n, 32)
    || inIpv6Range(value, 0x20010000n << 96n, 32)
    || inIpv6Range(value, 0x2002n << 112n, 16)
}

function normalizeBaseUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new CustomModelConfigError('CUSTOM_MODEL_URL_INVALID', '自定义模型地址必须是有效的 HTTP 或 HTTPS 地址。')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CustomModelConfigError('CUSTOM_MODEL_URL_INVALID', '自定义模型地址必须是有效的 HTTP 或 HTTPS 地址。')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  if (url.pathname.endsWith('/v1')) url.pathname = url.pathname.slice(0, -3) || '/'
  return url.toString().replace(/\/$/, '')
}

async function assertAllowedHost(url, lookup) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) {
    if (isForbiddenAddress(host)) throw new CustomModelConfigError('CUSTOM_MODEL_HOST_FORBIDDEN', '自定义模型不能使用回环、链路本地、元数据或其他保留地址。')
    return
  }
  let records
  try {
    records = await lookup(host, { all: true, verbatim: true })
  } catch {
    records = []
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new CustomModelConfigError('CUSTOM_MODEL_DNS_INVALID', '工作台服务器无法解析自定义模型域名，请检查 Base URL 或 DNS 配置。')
  }
  if (records.some((record) => !record?.address || isForbiddenAddress(record.address))) {
    throw new CustomModelConfigError('CUSTOM_MODEL_HOST_FORBIDDEN', '工作台服务器将自定义模型域名解析到了回环、链路本地、元数据或其他保留地址，请检查 DNS 配置。')
  }
}

export async function validateSavedModel(value, { previous, lookup } = {}) {
  if (!value || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.id)) {
    throw new CustomModelConfigError('CUSTOM_MODEL_INVALID')
  }
  const { id, name, ...config } = value
  const displayName = assertString(name, '名称', 80)
  const reuseKey = previous && (config.apiKey === undefined || config.apiKey === '')
  if (reuseKey) config.apiKey = previous.apiKey
  const validated = await validateCustomModelConfig(config, { lookup })
  if (reuseKey && validated.baseUrl !== previous.baseUrl) {
    throw new CustomModelConfigError('CUSTOM_MODEL_KEY_REQUIRED', '更改 Base URL 时请重新填写 API Key。')
  }
  return { id, name: displayName, ...validated }
}

export async function validateCustomModelConfig(value, { lookup = dns.lookup } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== allowedKeys.size || Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new CustomModelConfigError('CUSTOM_MODEL_INVALID')
  }
  const model = assertString(value.model, '模型', 200)
  const baseUrl = assertString(value.baseUrl, '模型地址', 2048)
  const apiKey = assertString(value.apiKey, 'API Key', 4096)
  if (value.authType !== 'bearer' && value.authType !== 'x-api-key') throw new CustomModelConfigError('CUSTOM_MODEL_INVALID')
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl)
  await assertAllowedHost(new URL(normalizedBaseUrl), lookup)
  return { model, baseUrl: normalizedBaseUrl, apiKey, authType: value.authType }
}
