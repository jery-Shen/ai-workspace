import mysql from 'mysql2/promise'
import { handoffHash, RUNNER_HANDOFF_TTL_MS } from './runner-handoff-store.js'

export function createHandoffPool(config) {
  return mysql.createPool({ ...config, charset: 'utf8mb4', connectionLimit: 5, queueLimit: 50, connectTimeout: 4000 })
}

export function createMysqlHandoffStore({ config, pool: suppliedPool, publicOrigin, now = Date.now }) {
  const pool = suppliedPool || createHandoffPool(config)
  const site = handoffHash(new URL(publicOrigin).origin)
  const cutoff = () => now() - RUNNER_HANDOFF_TTL_MS

  async function get(id) {
    const [rows] = await pool.execute(`SELECT record_json FROM runner_handoffs
      WHERE site_hash = ? AND id = ? AND updated_at_ms > ?`, [site, id, cutoff()])
    return rows[0]?.record_json ?? null
  }

  async function list(userId) {
    const [rows] = await pool.execute(`SELECT record_json FROM runner_handoffs
      WHERE site_hash = ? AND updated_at_ms > ? AND (sender_id = ? OR
        (recipient_id = ? AND status IN ('pending','accepting','accepted','rejected','cancelled')))
      ORDER BY updated_at_ms DESC, id DESC`, [site, cutoff(), userId, userId])
    return rows.map(row => row.record_json)
  }

  async function write(record, expectedVersion, actorId, source) {
    const { id, version, sender, recipient, status } = record
    const updated = Date.parse(record.updatedAt)
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isFinite(updated) || updated <= cutoff()) return false
    if (source === 'workspace' && (version !== expectedVersion + 1 || ![sender.id, recipient.id].includes(actorId))) return false
    const json = JSON.stringify(record)
    const db = await pool.getConnection()
    try {
      await db.beginTransaction()
      if (expectedVersion === 0) {
        try {
          await db.execute(`INSERT INTO runner_handoffs
            (site_hash, id, sender_id, recipient_id, status, version, created_at_ms, updated_at_ms, record_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [site, id, sender.id, recipient.id, status, version, Date.parse(record.createdAt), updated, json])
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') throw error
          await db.rollback()
          return false
        }
      } else {
        const [result] = await db.execute(`UPDATE runner_handoffs SET status = ?, version = ?, updated_at_ms = ?, record_json = ?
          WHERE site_hash = ? AND id = ? AND version = ? AND sender_id = ? AND recipient_id = ? AND updated_at_ms > ?`,
        [status, version, updated, json, site, id, expectedVersion, sender.id, recipient.id, cutoff()])
        if (!result.affectedRows) {
          await db.rollback()
          return false
        }
      }
      await db.execute(`INSERT INTO runner_handoff_audit
        (site_hash, handoff_id, version, status, actor_id, source, changed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [site, id, version, status, actorId, source, updated])
      await db.commit()
      return true
    } catch (error) {
      try { await db.rollback() } catch { db.destroy() }
      throw error
    } finally { db.release() }
  }

  // Reads enforce expiry immediately. Delete in small batches; the FK removes the associated audit rows.
  async function prune() {
    const [result] = await pool.execute('DELETE FROM runner_handoffs WHERE site_hash = ? AND updated_at_ms <= ? LIMIT 500', [site, cutoff()])
    return result.affectedRows
  }
  const timer = setInterval(() => prune().catch(() => console.error('[runner] 清理过期交接记录失败。')), 60 * 60_000)
  timer.unref()
  return {
    get, list, prune,
    put: (record, expectedVersion, actorId) => write(record, expectedVersion, actorId, 'workspace'),
    importRecord: record => write(record, 0, null, 'redis'),
    async close() {
      clearInterval(timer)
      if (!suppliedPool) await pool.end()
    },
  }
}
