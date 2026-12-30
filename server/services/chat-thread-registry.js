import { randomUUID } from 'node:crypto'

export class ChatThreadRegistry {
  #threads = new Map()
  constructor({ ttlMs = 30 * 60_000, onExpire } = {}) {
    this.ttlMs = ttlMs
    this.onExpire = onExpire
    this.timer = setInterval(() => this.cleanup(), Math.min(ttlMs, 60_000))
    this.timer.unref()
  }
  create(ownerId) {
    const id = randomUUID()
    this.#threads.set(id, { ownerId, model: null, active: false, lastActivityAt: Date.now() })
    return id
  }
  has(id) { return this.#threads.has(id) }
  owns(id, ownerId) { return this.#threads.has(id) && this.#threads.get(id).ownerId === ownerId }
  model(id) { return this.#threads.get(id)?.model }
  setModel(id, model) { const thread = this.#threads.get(id); if (thread) thread.model = model }
  isActive(id) { return this.#threads.get(id)?.active === true }
  begin(id) {
    const thread = this.#threads.get(id)
    if (!thread || thread.active) return false
    thread.active = true
    thread.lastActivityAt = Date.now()
    return true
  }
  end(id) {
    const thread = this.#threads.get(id)
    if (thread) { thread.active = false; thread.lastActivityAt = Date.now() }
  }
  delete(id) {
    if (this.isActive(id)) return false
    this.#threads.delete(id)
    this.onExpire?.(id)
    return true
  }
  cleanup(now = Date.now()) {
    for (const [id, thread] of this.#threads) {
      if (!thread.active && now - thread.lastActivityAt >= this.ttlMs) this.delete(id)
    }
  }
  close() {
    clearInterval(this.timer)
    for (const id of this.#threads.keys()) this.onExpire?.(id)
    this.#threads.clear()
  }
}
