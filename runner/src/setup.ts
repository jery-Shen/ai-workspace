import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { loadCredentials, saveCredentials, validateHubUrl, writePrivateJson } from './device-state.js'
import { pairRunner } from './hub-client.js'
import { concurrencyLimit, type RunnerConfig } from './protocol.js'
import { validateRepository } from './worktree.js'

export async function readSettings(file: string): Promise<RunnerConfig> {
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取配置文件，请检查文件权限。')
    return { hubUrl: '', name: hostname(), repos: [], dataDir: './.data', maxConcurrency: 3 }
  }
  let config: RunnerConfig
  try {
    const { hubUrl, name, repos, dataDir, maxConcurrency } = JSON.parse(text) as RunnerConfig
    if (typeof hubUrl !== 'string' || typeof name !== 'string' || !Array.isArray(repos)
      || (dataDir !== undefined && typeof dataDir !== 'string')) throw new Error()
    const projects = repos.map(({ id, name, path }) => {
      if (typeof id !== 'string' || typeof name !== 'string' || typeof path !== 'string') throw new Error()
      return { id, name, path }
    })
    config = { hubUrl, name, repos: projects, dataDir: dataDir ?? './.data', maxConcurrency }
  } catch { throw new Error('runner.config.json 格式错误，请先修复或备份移走该文件。') }
  config.maxConcurrency = concurrencyLimit(config.maxConcurrency)
  return config
}

function required(value: string, field: string, limit = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) throw new Error(`请填写有效的${field}（最多 ${limit} 个字符）。`)
  return value.trim()
}

async function prepareDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  const entries = await readdir(dir)
  if (!stat.isDirectory() || (entries.length && !entries.includes('credentials.json'))
    || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new Error('请选择专用的私有数据目录，例如 ./.data。可填写尚不存在的子目录。')
  }
  if (entries.includes('credentials.json')) {
    const file = await lstat(path.join(dir, 'credentials.json'))
    const credentials = file.isFile() ? await loadCredentials(dir).catch(() => undefined) : undefined
    if (typeof credentials?.token !== 'string' || !credentials.token || typeof credentials.deviceId !== 'string' || !credentials.deviceId) {
      throw new Error('该目录已包含其他凭据，请换一个数据目录。')
    }
  }
}

async function prepareSettings(file: string, input: RunnerConfig) {
  let hub: URL
  try { hub = validateHubUrl(input.hubUrl) } catch {
    throw new Error('请填写有效的 HTTP/HTTPS 工作台地址，不含账号、密码、查询参数或片段。')
  }
  if (hub.pathname !== '/') throw new Error('工作台地址只需填写域名和端口，不要包含页面路径。')
  const name = required(input.name, '设备名称', 200)
  const dataDir = required(input.dataDir ?? './.data', '数据目录')
  if (!Array.isArray(input.repos) || !input.repos.length || input.repos.length > 50) throw new Error('请添加 1 至 50 个仓库。')
  const ids = new Set<string>()
  const repos: RunnerConfig['repos'] = []
  for (const repo of input.repos) {
    const id = required(repo.id, '仓库 ID', 128)
    if (ids.has(id)) throw new Error(`仓库 ID 重复：${id}`)
    ids.add(id)
    const label = required(repo.name, '仓库名称', 200)
    const directory = path.resolve(path.dirname(file), required(repo.path, '仓库路径'))
    const root = await validateRepository(directory).catch(() => {
      throw new Error(`「${label}」不是有效的 Git 仓库。请选择有提交记录的仓库根目录，并确认已安装 Git。`)
    })
    repos.push({ id, name: label, path: root })
  }
  const maxConcurrency = concurrencyLimit(input.maxConcurrency)
  const config = { hubUrl: hub.origin, name, repos, dataDir, maxConcurrency }
  const directory = path.resolve(path.dirname(file), dataDir)
  await prepareDirectory(directory)
  return { config, dataDir: directory }
}

export async function loadConfig(file: string) {
  return prepareSettings(file, await readSettings(file))
}

export async function saveSettings(file: string, input: RunnerConfig) {
  const saved = await prepareSettings(file, input)
  await writePrivateJson(path.dirname(file), path.basename(file), saved.config)
  return saved
}

export async function repositoryToAdd(directory: string, repos: RunnerConfig['repos']) {
  if (repos.length >= 50) throw new Error('最多可添加 50 个仓库。')
  const root = await validateRepository(directory).catch(() => {
    throw new Error('请选择有提交记录的 Git 仓库根目录，并确认已安装 Git。')
  })
  if (repos.some(repo => repo.path === root)) throw new Error('此仓库已在本机仓库列表中。')
  const name = required(path.basename(root), '仓库名称', 200)
  const base = name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 124)
  let id = base
  for (let i = 2; repos.some(repo => repo.id === id); i++) id = `${base}-${i}`
  return { id, name, path: root }
}

// Version 2 credentials are strictly bound to the canonical Hub origin. Repository
// scope is synchronized after authentication, so changing the local whitelist does
// not send an old token to a different Hub.
function binding(config: RunnerConfig) {
  return `v2:${createHash('sha256').update(new URL(config.hubUrl).origin).digest('hex')}`
}

// Version 1 bound the full local profile. It may be migrated only after that exact
// old profile has been validated; never treat an unbound credential as trusted.
export function profileBinding(config: RunnerConfig) {
  const repos = config.repos.map(({ id, name, path }) => [id, name, path])
  return createHash('sha256').update(JSON.stringify([config.name, repos])).digest('hex')
}

function legacyBinding(config: RunnerConfig) {
  return createHash('sha256').update(JSON.stringify([new URL(config.hubUrl).origin, config.name, config.repos.map(({ id, name, path }) => [id, name, path])])).digest('hex')
}

export async function pairedDevice(config: RunnerConfig, dataDir: string) {
  const credentials = await loadCredentials(dataDir)
  if (!credentials) return undefined
  if (credentials.binding === binding(config)) return credentials
  if (credentials.binding !== legacyBinding(config)) return undefined
  const migrated = { ...credentials, binding: binding(config), profileBinding: profileBinding(config) }
  await saveCredentials(dataDir, migrated)
  return migrated
}

export async function pairDevice(config: RunnerConfig, dataDir: string, code: string) {
  if (!/^\d{8}$/.test(code)) throw new Error('请输入网站生成的 8 位配对码。')
  const repos = config.repos.map(({ id, name }) => ({ id, name }))
  const credentials = await pairRunner(config.hubUrl, code, config.name, repos)
  await saveCredentials(dataDir, { deviceId: credentials.deviceId, token: credentials.token, binding: binding(config), profileBinding: profileBinding(config) })
  return credentials.deviceId
}
