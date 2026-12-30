import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectQuickCommand } from './protocol.js'

const MAX_BYTES = 48 * 1024

function parseCommands(raw: unknown): ProjectQuickCommand[] {
  if (!raw || typeof raw !== 'object' || !('commands' in raw) || !Array.isArray(raw.commands) || raw.commands.length > 40) throw new Error('invalid commands')
  const ids = new Set<string>()
  return raw.commands.map((item, index) => {
    const { id, scene, title, prompt, pinned = false, sortOrder = index } = item ?? {}
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)
      || !['dispatch', 'followup'].includes(scene) || typeof title !== 'string' || !title.trim() || title.length > 64
      || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12000
      || typeof pinned !== 'boolean' || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) throw new Error('invalid command')
    ids.add(id)
    return { id, scene, title: title.trim(), prompt: prompt.trim(), pinned, sortOrder }
  })
}

// Read one fixed file from the registered source repository,
// never a caller-supplied path or a task worktree file. Don't follow symlinks.
export async function readProjectQuickCommands(root: string): Promise<{ commands: ProjectQuickCommand[]; status: 'ready' | 'invalid' }> {
  try {
    const directory = path.join(root, '.runner')
    const file = path.join(directory, 'quick-commands.json')
    if (await realpath(root) !== root || !(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw new Error('invalid path')
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('invalid file')
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || await realpath(file) !== file) throw new Error('file changed')
      const buffer = Buffer.alloc(MAX_BYTES + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > MAX_BYTES) throw new Error('file too large')
      const commands = parseCommands(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))))
      if (Buffer.byteLength(JSON.stringify(commands)) > MAX_BYTES) throw new Error('commands too large')
      return { commands, status: 'ready' }
    } finally { await handle.close() }
  } catch (error) {
    return { commands: [], status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ready' : 'invalid' }
  }
}
