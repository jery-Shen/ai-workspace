import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { HubClient } from './hub-client.js'
import { concurrencyLimit, type RunnerConfig, type RunnerProfile } from './protocol.js'
import { Runner } from './runner.js'
import type { ToolRegistry } from './tools/registry.js'
import { pairedDevice, profileBinding, repositoryToAdd } from './setup.js'
import { saveCredentials, writePrivateJson } from './device-state.js'
import { readProjectQuickCommands } from './project-quick-commands.js'
import { projectThumbnail } from './project-icon.js'

export type RunnerStatus = 'connecting' | 'connected' | 'reconnecting' | 'invalid' | 'unsupported' | 'failed' | 'stopped'

export async function startRunner(config: RunnerConfig, dataDir: string, notify: (status: RunnerStatus) => void, registry?: ToolRegistry) {
  const credentials = await pairedDevice(config, dataDir)
  if (!credentials) throw new Error('尚未配对或配置已变更，请使用网站生成的新配对码。')
  // A new pairing must never replay another device's events or resume its worktrees.
  const stateDir = path.join(dataDir, createHash('sha256').update(credentials.token).digest('hex'))
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const binding = profileBinding(config)
  const profileChanged = credentials.profileBinding !== binding
  let savingProfile: Promise<void> | undefined
  const profile: RunnerProfile = {
    name: config.name, toolsVersion: 1, managedVersion: 1, handoffVersion: 1, projectCommandsVersion: 1,
    maxConcurrency: concurrencyLimit(config.maxConcurrency),
    repos: await Promise.all(config.repos.map(async ({ id, name, path }) => ({ id, name, icon: await projectThumbnail(path) }))),
    ...(profileChanged ? { changed: true } : {}),
  }
  const client = new HubClient(config.hubUrl, credentials, profile)
  const runner = new Runner(config, stateDir, {
    send: (message) => client.send(message),
    isConnected: () => client.isConnected(),
  }, undefined, registry)
  await runner.restore()
  let disconnected: NodeJS.Timeout | undefined
  let stopping: Promise<void> | undefined
  const addRepository = async (file: string, directory: string) => {
    client.requireRepoAppend()
    const repo = await repositoryToAdd(directory, config.repos)
    await savingProfile
    if (stopping) throw new Error('Runner 正在停止。')
    client.requireRepoAppend()
    // Commit locally before the Hub can dispatch work. Reconnects use the same updated list.
    const repos = [...config.repos, repo]
    await writePrivateJson(path.dirname(file), path.basename(file), { ...config, repos })
    config.repos = repos
    profile.repos.push({ id: repo.id, name: repo.name, icon: await projectThumbnail(repo.path) })
    let warning: string | undefined
    try { await client.syncAddedRepos() }
    catch (error) { warning = `已保存到本机，重连时会再次同步。${(error as Error).message}` }
    // An append preserves all existing bindings even if its ACK is lost.
    try {
      await saveCredentials(dataDir, { ...credentials, profileBinding: profileBinding(config) })
    } catch {
      warning ??= '仓库已同步，无法保存设备配置标记，请检查数据目录权限。'
    }
    return warning ? { repo, warning } : { repo }
  }
  function stop(status: RunnerStatus = 'stopped') {
    if (stopping) return stopping
    clearTimeout(disconnected)
    client.onMessage = client.onConnectionChange = client.onInvalidToken = client.onProfileUnsupported = undefined
    stopping = runner.shutdown().then(() => savingProfile).catch(() => { status = 'failed' }).finally(() => {
      client.stop()
      notify(status)
    })
    return stopping
  }
  client.onMessage = (message) => {
    if (message.type === 'project_commands') {
      const { repoId, requestId } = message
      if (typeof requestId !== 'string' || requestId.length > 64) return
      const repo = config.repos.find(item => item.id === repoId)
      if (repo) void readProjectQuickCommands(repo.path).then(result => client.send({ type: 'project_commands_result', requestId, repoId, ...result }))
      return
    }
    if (message.type === 'profile_ack' && profileChanged && !savingProfile) {
      savingProfile = saveCredentials(dataDir, { ...credentials, profileBinding: binding })
      void savingProfile.catch(() => stop('failed'))
    }
    void runner.handle(message).catch(() => stop('failed'))
  }
  client.onConnectionChange = (connected) => {
    clearTimeout(disconnected)
    notify(connected ? 'connected' : 'reconnecting')
    if (connected) runner.replay()
    else {
      runner.disconnected()
      disconnected = setTimeout(() => runner.abortActive('Hub disconnected for more than 30 seconds'), 30_000)
    }
  }
  client.onInvalidToken = () => { void stop('invalid') }
  client.onProfileUnsupported = () => { void stop('unsupported') }
  client.connect()
  notify('connecting')
  return { stop: () => stop(), addRepository }
}
