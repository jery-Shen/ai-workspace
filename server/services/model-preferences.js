import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { createRedisConnection } from './redis-connection.js'

const key = (userId) => `ai-workspace:models:v1:${createHash('sha256').update(String(userId)).digest('hex')}`
// A catalog refresh must never overwrite a concurrent selection or model edit.
const compareAndSet = `
  if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[2])
  return 1`

export function createModelPreferences({ secret, ...options } = {}) {
  const connection = createRedisConnection(options)
  const encryptionKey = hkdfSync('sha256', secret, '', 'ai-workspace/custom-models/v1', 32)

  function encrypt(owner, models) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
    cipher.setAAD(Buffer.from(owner))
    const data = Buffer.concat([cipher.update(JSON.stringify(models)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
  }
  function decrypt(owner, encoded) {
    const data = Buffer.from(encoded, 'base64')
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, 12))
    cipher.setAAD(Buffer.from(owner))
    cipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString())
  }

  async function read(userId) {
    const owner = key(userId)
    const raw = await connection.run((client) => client.get(owner))
    if (raw === null) return { raw, model: null, customModels: [], catalogModels: [], catalogUpdatedAt: 0 }
    const { version, model, custom, catalogModels, catalogUpdatedAt } = JSON.parse(raw)
    if (version !== 1 || !Array.isArray(catalogModels)) throw new Error('Invalid model settings')
    return { raw, model, customModels: custom ? decrypt(owner, custom) : [], catalogModels, catalogUpdatedAt }
  }

  async function update(userId, change, snapshot) {
    const owner = key(userId)
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = snapshot ?? await read(userId)
      const next = await change(current)
      const { model, customModels, catalogModels, catalogUpdatedAt } = next
      const custom = customModels.length ? encrypt(owner, customModels) : undefined
      const raw = JSON.stringify({ version: 1, model, custom, catalogModels, catalogUpdatedAt })
      const saved = await connection.run((client) => client.eval(compareAndSet, { keys: [owner], arguments: [current.raw ?? '', raw] }))
      if (saved) return { ...next, raw }
      snapshot = null
    }
    throw new Error('Concurrent model settings update')
  }
  return { read, update, close: connection.close }
}
