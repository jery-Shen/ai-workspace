import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Single Hub process. Keep the registry outside both the SDK cwd and the public web root.
export function createRunnerDeviceStore(root, publicOrigin) {
  const origin = new URL(publicOrigin).origin
  const directory = join(root, createHash('sha256').update(origin).digest('hex'))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return {
    load() {
      return readdirSync(directory).filter(file => file.endsWith('.json')).map(file => {
        const record = JSON.parse(readFileSync(join(directory, file), 'utf8'))
        if (file !== `${record.id}.json` || !/^[0-9a-f-]{36}$/.test(record.id)
          || typeof record.ownerId !== 'string' || !record.ownerId.trim() || !/^[0-9a-f]{64}$/.test(record.tokenHash)) {
          throw new Error('Runner 设备记录无效，请检查设备存储目录。')
        }
        return record
      })
    },
    remove(id) {
      rmSync(join(directory, `${id}.json`), { force: true })
    },
    save({ id, ownerId, name, repos, tokenHash, createdAt, updatedAt, tools, toolsSupported }) {
      const temp = join(directory, `${randomUUID()}.tmp`)
      try {
        writeFileSync(temp, JSON.stringify({ id, ownerId, name, repos, tokenHash, createdAt, updatedAt,
          ...(tools !== undefined && { tools }), ...(toolsSupported !== undefined && { toolsSupported }) }),
          { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, join(directory, `${id}.json`))
      } finally {
        rmSync(temp, { force: true })
      }
    },
  }
}
