import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import { HandoffError } from './handoff.js'
import path from 'node:path'
import { createWorktreeAtCommit, git, validateRepository } from './worktree.js'

const SHA = /^[0-9a-f]{40}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
type Snapshot = { id: string; repository: string; sha: string }

function handoffBranch(id: string): string {
  if (!UUID.test(id)) throw new HandoffError('交接编号无效。')
  return `refs/heads/runner-handoff/${id}`
}

async function repositoryName(remote: string): Promise<string> {
  if (!remote || /[\r\n\0]/.test(remote)) throw new HandoffError('交接只支持单一 origin。')
  if (path.isAbsolute(remote)) {
    const directory = await realpath(remote)
    if (await git(directory, ['rev-parse', '--is-bare-repository']) !== 'true') throw new HandoffError('本地远端须为裸仓库。')
    return `local/${createHash('sha256').update(directory).digest('hex')}`
  }
  // Git's scp-style SSH remotes and HTTPS clones can identify the same repository.
  const scp = !remote.includes('://') && /^(?:[\w.-]+@)?([\w.-]+):([\w./-]+)$/.exec(remote)
  const url = URL.parse(scp ? `ssh://${scp[1]}/${scp[2]}` : remote)
  if (url?.protocol === 'http:') throw new HandoffError('交接不支持此 HTTP 远端，请将 origin 改为 SSH 或 HTTPS。')
  if (!url || !['ssh:', 'https:'].includes(url.protocol) || !url.hostname || url.search || url.hash || url.password
    || (url.protocol === 'https:' && url.username) || url.hostname === 'local') throw new HandoffError('请为 origin 配置无凭据的 SSH 或 HTTPS 地址。')
  const repo = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  if (!repo || /[\s@?#]/.test(repo)) throw new HandoffError('origin 仓库路径无效。')
  return `${url.host.toLowerCase()}/${repo}`
}

function originGit(root: string, args: string[]) {
  return git(root, ['-c', 'protocol.http.allow=never', ...args])
}

async function originRepository(root: string): Promise<string> {
  const [fetchUrl, pushUrl] = await Promise.all([
    originGit(root, ['remote', 'get-url', '--all', 'origin']), originGit(root, ['remote', 'get-url', '--push', '--all', 'origin']),
  ]).catch(() => { throw new HandoffError('请先配置 Git origin 远端。') })
  const repository = await repositoryName(fetchUrl)
  if (await repositoryName(pushUrl) !== repository) throw new HandoffError('origin 的拉取和推送仓库不一致。')
  return repository
}

async function checkedWorktree(repoPath: string, worktree: string) {
  const root = await validateRepository(repoPath)
  const directory = await validateRepository(worktree)
  const common = async (cwd: string) => realpath(path.resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'])))
  const parent = await common(root)
  if (parent !== await common(directory) || (directory !== root && path.dirname(directory) !== path.join(parent, 'runner-worktrees'))) {
    throw new HandoffError('工作树与登记仓库不匹配。')
  }
  return { root, directory, parent }
}

const sensitive = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|(?:\.aws|\.ssh|\.claude)(?:\/.*)?|id_(rsa|ed25519)|credentials(?:\.json)?|[^/]+\.(?:pem|p12|pfx|key))$/i
const secrets = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[\w-]{20,}|gh[pousr]_[\w]{24,}|AKIA[A-Z0-9]{16})\b|(?:password|api[_-]?key|secret|token)\s*['"]?\s*[:=]\s*['"][^'"\s]{12,}['"]/i

// Use the same immutable Git tree for review and publication. The private index never
// touches the user's staging area; preview also isolates all newly written Git objects.
async function candidate(repoPath: string, worktree: string, preview: boolean) {
  const { root, directory, parent } = await checkedWorktree(repoPath, worktree)
  const repository = await originRepository(root)
  const head = await git(directory, ['rev-parse', 'HEAD'])
  if (!SHA.test(head) || await git(directory, ['ls-files', '-u'])) throw new HandoffError('请先解决 Git 冲突并检查提交版本。')
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'runner-handoff-'))
  try {
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') }
    if (preview) {
      env.GIT_OBJECT_DIRECTORY = path.join(tmp, 'objects')
      await mkdir(env.GIT_OBJECT_DIRECTORY)
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(parent, 'objects')
    }
    const staged = (args: string[]) => git(directory, args, env)
    await staged(['read-tree', head])
    await staged(['add', '--all', '--', '.'])
    const tree = await staged(['write-tree'])
    if (!SHA.test(tree)) throw new HandoffError('无法生成交接快照。')
    const changed = await staged(['diff', '--no-renames', '--name-status', '-z', head, tree, '--'])
    const names = changed.split('\0')
    const added = new Set((await git(directory, ['diff', '--cached', '--name-only', '--diff-filter=A', '--no-renames', '-z', head, '--'])).split('\0'))
    const files = []
    for (let i = 0; i < names.length - 1; i += 2) {
      const file = names[i + 1]
      if (!file || sensitive.test(file) || /[\x00-\x1f]/.test(file)) throw new HandoffError('变更中含敏感文件或异常文件名，请先处理。')
      if (names[i] !== 'D' && !(await lstat(path.join(directory, file))).isFile()) throw new HandoffError('交接不支持符号链接或子模块变更。')
      const change = names[i] === 'A' ? (added.has(file) ? 'added' : 'untracked') : names[i] === 'D' ? 'deleted' : 'modified'
      files.push(`${change} ${file}`)
    }
    // Detached Runner worktrees have no @{upstream}. Compare against the origin refs.
    const history = await git(directory, ['log', '--format=%h %s', head, '--not', '--remotes=origin'])
    const commits = history ? history.split('\n') : []
    const fingerprint = createHash('sha256').update(JSON.stringify([repository, head, tree])).digest('hex')
    const inspection = { repository, head, fingerprint, files, commits }
    if (Buffer.byteLength(JSON.stringify(inspection)) > 40 * 1024) throw new HandoffError('变更清单过大，请拆分任务后再交接。')
    if (files.length) {
      const patch = await staged(['diff', '--no-ext-diff', '--no-textconv', '-U0', head, tree, '--'])
      if (patch.split('\n').some(line => line.startsWith('+') && secrets.test(line))) throw new HandoffError('改动中含疑似密钥，请处理后再交接。')
    }
    if (commits.length) {
      const patch = await git(directory, ['log', '--no-ext-diff', '--no-textconv', '--format=%s', '-p', '-U0', head, '--not', '--remotes=origin'])
      if (secrets.test(patch) || patch.split('\n').some(line => line.startsWith('+++ b/') && sensitive.test(line.slice(6)))) {
        throw new HandoffError('待推送的提交中含疑似密钥或敏感文件。')
      }
    }
    return { inspection, root, tree }
  } finally { await rm(tmp, { recursive: true, force: true }) }
}

export async function inspectHandoff(repoPath: string, worktree: string) {
  return (await candidate(repoPath, worktree, true)).inspection
}

async function remoteBranchSha(root: string, ref: string) {
  const result = await originGit(root, ['ls-remote', '--refs', 'origin', ref])
  if (!result) return undefined
  const [sha, branch] = result.split(/\s+/)
  if (!SHA.test(sha) || branch !== ref) throw new HandoffError('远端分支校验失败。')
  return sha
}

export async function publishHandoff(repoPath: string, worktree: string, id: string, fingerprint: string,
  save: (sha: string) => Promise<void>, savedSha?: string, expectedRepository?: string) {
  const ref = handoffBranch(id)
  const { inspection, root, tree } = await candidate(repoPath, worktree, false)
  const { repository, head } = inspection
  if (expectedRepository && repository !== expectedRepository) throw new HandoffError('交接仓库已变更。')
  if (inspection.fingerprint !== fingerprint) throw new HandoffError('交接预览已变化，请重新确认后发布。')
  let sha = savedSha || head
  if (savedSha) {
    if (!SHA.test(savedSha) || await git(root, ['rev-parse', `${savedSha}^{tree}`]) !== tree) {
      throw new HandoffError('已保存的交接版本与当前内容不匹配。')
    }
  } else if (tree !== await git(root, ['rev-parse', `${head}^{tree}`])) {
    sha = await git(root, ['commit-tree', tree, '-p', head, '-m', `Runner handoff ${id}`])
      .catch(() => { throw new HandoffError('创建提交失败，请检查本机 Git 用户名和邮箱。') })
  }
  if (!SHA.test(sha)) throw new HandoffError('提交版本无效。')
  const existing = await remoteBranchSha(root, ref)
  if (existing && existing !== sha) throw new HandoffError('远端交接分支已有其他版本，已停止推送。')
  if (!savedSha) await save(sha)
  if (!existing) {
    if (await originRepository(root) !== repository) throw new HandoffError('推送地址已变更。')
    // Empty expected value requires a new branch, even if another writer raced the check.
    await originGit(root, ['push', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${ref}:`, 'origin', `${sha}:${ref}`])
      .catch(() => { throw new HandoffError('推送失败，请检查 Git 权限和交接分支。') })
    if (await remoteBranchSha(root, ref) !== sha) throw new HandoffError('远端交接版本校验失败。')
  }
  return { sha, repository }
}

export async function receiveHandoff(repoPath: string, taskId: string, snapshot: Snapshot): Promise<string> {
  const root = await validateRepository(repoPath)
  const ref = handoffBranch(snapshot.id)
  if (await originRepository(root) !== snapshot.repository) throw new HandoffError('此仓库的 origin 与交接仓库不匹配。')
  if (!SHA.test(snapshot.sha) || await remoteBranchSha(root, ref) !== snapshot.sha) throw new HandoffError('交接分支不存在或与指定 SHA 不匹配。')
  const localRef = `refs/remotes/origin/runner-handoff/${snapshot.id}`
  await originGit(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', 'origin', `${ref}:${localRef}`])
  if (await git(root, ['rev-parse', '--verify', `${localRef}^{commit}`]) !== snapshot.sha) throw new HandoffError('交接分支已变更。')
  return createWorktreeAtCommit(root, taskId, snapshot.sha)
}

export async function verifyHandoffWorktree(repoPath: string, worktree: string, snapshot: Snapshot): Promise<void> {
  const { root, directory } = await checkedWorktree(repoPath, worktree)
  if (!SHA.test(snapshot.sha) || await originRepository(root) !== snapshot.repository || await git(directory, ['rev-parse', 'HEAD']) !== snapshot.sha) {
    throw new HandoffError('已准备的工作区与交接仓库或提交不一致。')
  }
  if (await git(directory, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) throw new HandoffError('已准备的交接工作区存在本地改动。')
}
