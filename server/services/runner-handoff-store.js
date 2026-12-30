import { createHash } from 'node:crypto'
import { createRedisConnection } from './redis-connection.js'

export const RUNNER_HANDOFF_TTL_MS = 30 * 24 * 60 * 60_000

const compareAndSet = `
  local exists = redis.call('EXISTS', KEYS[1])
  if ARGV[1] == '0' then
    if exists ~= 0 then return 0 end
  elseif exists == 0 or redis.call('GET', KEYS[2]) ~= ARGV[1] then
    return 0
  end
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[4])
  redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
  redis.call('ZADD', KEYS[3], ARGV[5], ARGV[6])
  redis.call('EXPIRE', KEYS[3], ARGV[4])
  redis.call('ZADD', KEYS[4], ARGV[5], ARGV[6])
  redis.call('EXPIRE', KEYS[4], ARGV[4])
  return 1`

export const handoffHash = value => createHash('sha256').update(String(value)).digest('hex')
export const handoffPrefix = publicOrigin => `ai-workspace:runner:handoff:v1:${handoffHash(new URL(publicOrigin).origin)}`
const recipientStatuses = new Set(['pending', 'accepting', 'accepted', 'rejected', 'cancelled'])

export function createRunnerHandoffStore({ config, client, publicOrigin, now = Date.now }) {
  const connection = createRedisConnection({ config, client })
  const prefix = handoffPrefix(publicOrigin)
  const recordKey = id => `${prefix}:record:${handoffHash(id)}`
  const versionKey = id => `${prefix}:version:${handoffHash(id)}`
  const userIndex = userId => `${prefix}:user:${handoffHash(userId)}`
  const ttl = RUNNER_HANDOFF_TTL_MS / 1000

  function visibleTo(record, userId) {
    if (record.sender?.id === userId) return true
    return record.recipient?.id === userId && recipientStatuses.has(record.status)
  }

  return {
    async get(id) {
      const raw = await connection.run(redis => redis.get(recordKey(id)))
      return raw === null ? null : JSON.parse(raw)
    },
    async list(userId) {
      const ids = await connection.run(async redis => {
        await redis.zRemRangeByScore(userIndex(userId), '-inf', now() - RUNNER_HANDOFF_TTL_MS)
        return redis.zRange(userIndex(userId), 0, -1)
      })
      const rows = await connection.run(redis => Promise.all(ids.reverse().map(id => redis.get(recordKey(id)))))
      return rows
        .filter(raw => raw !== null)
        .map(raw => JSON.parse(raw))
        .filter(record => visibleTo(record, userId))
    },
    async put(record, expectedVersion) {
      const updatedAt = Date.parse(record.updatedAt)
      if (!Number.isFinite(updatedAt)) throw new Error('Invalid handoff updatedAt')
      const saved = await connection.run(redis => redis.eval(compareAndSet, {
        keys: [recordKey(record.id), versionKey(record.id), userIndex(record.sender.id), userIndex(record.recipient.id)],
        arguments: [String(expectedVersion), JSON.stringify(record), String(record.version), String(ttl), String(updatedAt), record.id],
      }))
      return saved === 1
    },
    close: connection.close,
  }
}
