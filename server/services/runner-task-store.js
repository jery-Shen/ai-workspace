import { createHash } from 'node:crypto'
import { createRedisConnection } from './redis-connection.js'

export const RUNNER_HISTORY_MS = 30 * 24 * 60 * 60_000
const hash = value => createHash('sha256').update(value).digest('hex')

export function createRunnerTaskStore({ config, client, publicOrigin, now = Date.now }) {
  const connection = createRedisConnection({ config, client })
  const prefix = `ai-workspace:runner:v1:${hash(new URL(publicOrigin).origin)}`
  const index = owner => `${prefix}:${hash(owner)}`
  const key = (owner, id) => `${index(owner)}:${hash(id)}`
  const ttl = RUNNER_HISTORY_MS / 1000

  function parse(raw, owner, id) {
    if (!raw) return null
    const task = JSON.parse(raw)
    return task.ownerId === owner && task.id === id && Date.parse(task.updatedAt) > now() - RUNNER_HISTORY_MS ? task : null
  }

  return {
    async list(owner) {
      const ids = await connection.run(async redis => {
        await redis.zRemRangeByScore(index(owner), '-inf', now() - RUNNER_HISTORY_MS)
        return redis.zRange(index(owner), 0, -1)
      })
      const rows = await connection.run(redis => Promise.all(ids.map(id => redis.hGet(key(owner, id), 'task'))))
      return rows.map((raw, i) => parse(raw, owner, ids[i])).filter(Boolean)
    },
    async get(owner, id) {
      const fields = await connection.run(redis => redis.hGetAll(key(owner, id)))
      const task = parse(fields.task, owner, id)
      if (!task) return null
      const events = Array.from({ length: task.lastSeq }, (_, i) => JSON.parse(fields[i + 1]))
      return { task, events }
    },
    async save(task, events, fromSeq) {
      // One hash per task: a retried batch overwrites the same sequence numbers.
      // Never serialize queued inputs (images, gateway resolvers) or live approvals.
      const { inputs, preparing, pendingApproval, ...record } = task
      const fields = { task: JSON.stringify(record) }
      for (let i = fromSeq; i < record.lastSeq; i++) fields[i + 1] = JSON.stringify(events[i])
      const taskKey = key(record.ownerId, record.id)
      const ownerKey = index(record.ownerId)
      await connection.run(redis => redis.multi()
        .hSet(taskKey, fields).expire(taskKey, ttl)
        .zAdd(ownerKey, { score: Date.parse(record.updatedAt), value: record.id }).expire(ownerKey, ttl)
        .exec())
    },
    close: connection.close,
  }
}
