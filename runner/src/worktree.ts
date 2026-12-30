import { access, lstat, mkdir, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile as execFileCallback } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import path from 'node:path'

const execFile = promisify(execFileCallback)
const RESERVED_TOP_LEVEL = new Set(['.git', '.claude', '.runner-worktrees'])

export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { stdout } = await execFile(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { cwd, encoding: 'utf8', timeout: 45_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } },
  )
  return args.includes('-z') ? stdout : stdout.trim()
}

async function requireRealDirectory(candidate: string, message: string): Promise<string> {
  const stat = await lstat(candidate)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(message)
  return realpath(candidate)
}

function isInside(parent: string, target: string): boolean {
  return target !== parent && target.startsWith(`${parent}${path.sep}`)
}

async function worktreeParent(root: string): Promise<string> {
  const commonValue = await git(root, ['rev-parse', '--git-common-dir'])
  const common = await requireRealDirectory(
    path.resolve(root, commonValue),
    'Git common directory must be a real directory, not a symlink',
  )
  const parent = path.join(common, 'runner-worktrees')
  if (!isInside(common, parent)) throw new Error('invalid controlled worktree parent')
  // Concurrent first tasks may create the shared directory at the same time.
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await requireRealDirectory(parent, 'runner worktree parent must be a real directory, not a symlink')
  return parent
}

export async function validateRepository(repoPath: string): Promise<string> {
  const supplied = path.resolve(repoPath)
  const suppliedStat = await lstat(supplied)
  if (suppliedStat.isSymbolicLink() || !suppliedStat.isDirectory()) throw new Error('configured repository must be a real directory, not a symlink')
  const root = await realpath(supplied)
  const top = await realpath(await git(root, ['rev-parse', '--show-toplevel']))
  if (top !== root) throw new Error('configured repository path must be its Git top-level directory')
  await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  return root
}

export async function createWorktree(repoPath: string, taskId: string): Promise<string> {
  return createWorktreeAtCommit(repoPath, taskId, 'HEAD')
}

export async function createWorktreeAtCommit(repoPath: string, taskId: string, commit: string): Promise<string> {
  const root = await validateRepository(repoPath)
  if (typeof taskId !== 'string' || taskId.length === 0) throw new Error('invalid task id')
  if (!/^(?:HEAD|[0-9a-f]{40})$/i.test(commit)) throw new Error('invalid worktree commit')
  await git(root, ['rev-parse', '--verify', `${commit}^{commit}`])
  const parent = await worktreeParent(root)
  // The destination is generated locally rather than derived from user-controlled task text.
  const destination = path.join(parent, randomUUID())
  if (!isInside(parent, destination)) throw new Error('invalid worktree destination')
  try {
    await access(destination, constants.F_OK)
    throw new Error('worktree destination already exists')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  await git(root, ['worktree', 'add', '--detach', destination, commit])
  try {
    const resolved = await requireRealDirectory(destination, 'created worktree must be a real directory, not a symlink')
    if (!isInside(parent, resolved)) throw new Error('created worktree escaped controlled parent')
    return resolved
  } catch (error) {
    await git(root, ['worktree', 'remove', '--force', destination]).catch(() => undefined)
    throw error
  }
}

function rejectReservedPath(root: string, target: string): void {
  const relative = path.relative(root, target)
  const first = relative.split(path.sep)[0]
  if (RESERVED_TOP_LEVEL.has(first)) throw new Error(`tool path accesses reserved metadata: ${first}`)
}

export async function guardedPath(worktree: string, candidate: unknown): Promise<string> {
  if (typeof candidate !== 'string' || candidate.length === 0) throw new Error('tool path is required')
  const root = await realpath(worktree)
  const target = path.resolve(root, candidate)
  if (target !== root && !isInside(root, target)) throw new Error('tool path escapes worktree')
  rejectReservedPath(root, target)
  let cursor = target
  while (cursor !== root) {
    try {
      const stat = await lstat(cursor)
      if (stat.isSymbolicLink()) throw new Error('symbolic links are not allowed in tool paths')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    cursor = path.dirname(cursor)
  }
  return target
}

function guardPattern(candidate: unknown): void {
  if (typeof candidate !== 'string' || candidate.length === 0) throw new Error('tool pattern is required')
  if (path.isAbsolute(candidate) || /(^|[\\/])\.\.([\\/]|$)/.test(candidate)) {
    throw new Error('tool pattern escapes worktree')
  }
}

export async function guardToolInput(worktree: string, toolName: string, input: Record<string, unknown>): Promise<void> {
  if (!['Read', 'Edit', 'Write', 'Glob', 'Grep'].includes(toolName)) throw new Error(`tool ${toolName} is not allowed`)
  for (const key of ['file_path', 'path', 'directory', 'cwd']) {
    if (key in input) await guardedPath(worktree, input[key])
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    for (const key of ['pattern', 'glob', 'file_pattern']) {
      if (key in input) guardPattern(input[key])
    }
  }
}
