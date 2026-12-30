import { createHash, randomUUID } from 'node:crypto'
import { createRedisConnection } from './redis-connection.js'

export const CHAT_TTL_MS = 30 * 24 * 60 * 60_000
const hash = (value) => createHash('sha256').update(String(value)).digest('hex')
const summary = ({ threadId, title, model, modelSelection, toolScenario, channel, createdAt, updatedAt }) => ({ threadId, title, model, modelSelection, toolScenario, ...(channel ? { channel } : {}), createdAt, updatedAt })

export function createChatSessionStore({ config, client, now = Date.now, ttlMs = CHAT_TTL_MS } = {}) {
  const connection = config || client ? createRedisConnection({ config, client }) : null
  // Large SDK payloads must not block history and lock commands or tear down their socket on timeout.
  const mirror = config && !client ? createRedisConnection({ config, timeoutMs: 8000 }) : connection
  const memory = new Map()
  const locks = new Map()
  const stopListeners = new Map()
  const transcripts = new Map()
  const key = (id) => `ai-workspace:thread:${hash(id)}`
  const index = (owner) => `ai-workspace:threads:${hash(owner)}`
  const transcript = (id) => `${key(id)}:transcript`
  const stopKey = (id, runId) => `${key(id)}:stop:${runId}`
  const ttl = Math.ceil(ttlMs / 1000)
  async function isActive(id) {
    return locks.has(id) || Boolean(connection && await connection.run((redis) => redis.get(`${key(id)}:lock`)))
  }
  async function get(id, owner) {
    const raw = connection ? await connection.run((redis) => redis.get(key(id))) : memory.get(id)
    const thread = typeof raw === 'string' ? JSON.parse(raw) : raw ? structuredClone(raw) : null
    if (thread && thread.updatedAt + ttlMs <= now()) {
      if (!connection) { memory.delete(id); transcripts.delete(id) }
      return null
    }
    return thread && thread.ownerId === owner ? thread : null
  }
  async function save(thread) {
    if (connection) {
      await connection.run((redis) => redis.multi()
        .set(key(thread.threadId), JSON.stringify(thread), { EX: ttl })
        .zAdd(index(thread.ownerId), { score: thread.updatedAt, value: thread.threadId })
        .expire(index(thread.ownerId), ttl)
        .expire(transcript(thread.threadId), ttl)
        .exec())
    } else memory.set(thread.threadId, structuredClone(thread))
  }
  return {
    async create(ownerId, fields = {}) {
      // `fields` marks channel-owned threads (e.g. channel: 'external') for the web's read-only view.
      const thread = { threadId: randomUUID(), ownerId, title: '新对话', model: null, modelSelection: null, toolScenario: null,
        createdAt: now(), updatedAt: now(), messages: [], sessionId: null, ...fields }
      await save(thread)
      return thread.threadId
    },
    get,
    save,
    async list(owner) {
      let ids
      if (connection) {
        ids = await connection.run(async (redis) => {
          await redis.zRemRangeByScore(index(owner), '-inf', now() - ttlMs)
          return redis.zRange(index(owner), 0, -1)
        })
      } else ids = [...memory.keys()]
      const threads = await Promise.all(ids.map(async id => {
        const thread = await get(id, owner)
        if (!thread) return
        // Include the selected thread while its very first message is resolving the model and tools.
        const generating = (thread.activeRunId || !thread.messages.length) && await isActive(id)
        if (generating || thread.messages.length) return { ...summary(thread), ...(generating && { generating: true }) }
      }))
      return threads.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
    },
    async begin(id, leaseMs = 240_000) {
      if (locks.has(id)) return false
      const token = randomUUID()
      locks.set(id, token)
      try {
        if (connection && !await connection.run((redis) => redis.set(`${key(id)}:lock`, token, { NX: true, PX: leaseMs }))) {
          locks.delete(id)
          return false
        }
        return true
      } catch (error) { locks.delete(id); throw error }
    },
    isActive,
    // A reconnect can land on a different worker. A delayed stop must never affect the next turn.
    async requestStop(id, runId) {
      const marker = stopKey(id, runId)
      const stop = stopListeners.get(marker)
      if (stop) stop()
      else if (connection) await connection.run(redis => redis.set(marker, '1', { EX: 240 }))
    },
    watchStop(id, runId, stop) {
      const marker = stopKey(id, runId)
      stopListeners.set(marker, stop)
      const timer = connection && setInterval(async () => {
        try {
          if (await connection.run(redis => redis.get(marker))) stopListeners.get(marker)?.()
        } catch { /* Retry while the generation is still running. */ }
      }, 1000)
      return () => {
        clearInterval(timer)
        stopListeners.delete(marker)
      }
    },
    async end(id) {
      const token = locks.get(id)
      try {
        if (connection && token) await connection.run((redis) => redis.eval(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
          { keys: [`${key(id)}:lock`], arguments: [token] }))
      } finally { locks.delete(id) }
    },
    async delete(id, owner) {
      if (connection) await connection.run((redis) => redis.multi()
        .del(key(id)).del(transcript(id)).zRem(index(owner), id).exec())
      else { memory.delete(id); transcripts.delete(id) }
    },
    summary,
    sessionStore(id) {
      // An adapter is scoped to one authorized thread. Never serialize runtime credentials.
      let queue = Promise.resolve()
      // The SDK retries rejected batches. A later, unrelated append must not hide a gap.
      const failed = new Map()
      function checkWrites() {
        if (failed.size) throw failed.values().next().value
      }
      if (!mirror && !transcripts.has(id)) transcripts.set(id, new Map())
      const streams = transcripts.get(id)
      const streamKey = ({ projectKey, sessionId, subpath = '' }) => JSON.stringify([projectKey, sessionId, subpath])
      async function loadAll() {
        if (!mirror) return Object.fromEntries(streams)
        const raw = await mirror.run((redis) => redis.get(transcript(id)))
        return raw ? JSON.parse(raw) : {}
      }
      return {
        append(sdkKey, entries) {
          const k = streamKey(sdkKey)
          const batch = hash(JSON.stringify([k, entries]))
          const write = queue.then(async () => {
            const all = await loadAll()
            const previous = all[k] || []
            const seen = new Set(previous.map((entry) => entry.uuid).filter(Boolean))
            for (const entry of entries) {
              if (entry.uuid && seen.has(entry.uuid)) continue
              previous.push(entry)
              if (entry.uuid) seen.add(entry.uuid)
            }
            all[k] = previous
            if (mirror) await mirror.run((redis) => redis.set(transcript(id), JSON.stringify(all), { EX: ttl }))
            else streams.set(k, previous)
            failed.delete(batch)
          })
          queue = write.catch((error) => { failed.set(batch, error) })
          return write
        },
        async flush() { await queue; checkWrites() },
        async load(sdkKey) { await queue; checkWrites(); return (await loadAll())[streamKey(sdkKey)] || null },
        async listSubkeys({ projectKey, sessionId }) {
          await queue
          return Object.keys(await loadAll()).map((k) => JSON.parse(k))
            .filter(([project, session, subpath]) => project === projectKey && session === sessionId && subpath).map(([, , subpath]) => subpath)
        },
      }
    },
    close() {
      if (mirror !== connection) mirror.close()
      connection?.close()
      memory.clear()
      locks.clear()
      transcripts.clear()
    },
  }
}
