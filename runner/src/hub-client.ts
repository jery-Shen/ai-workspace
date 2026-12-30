import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { DeviceCredentials, HubCommand, RepoAdvertisement, RunnerProfile } from './protocol.js'

const HEARTBEAT_MS = 20_000
const PONG_DEADLINE_MS = 45_000
const CONNECT_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 30_000

// Leave room for the envelope in the Hub's 64 KiB WebSocket frame.
export function advertisedRepos(repos: RepoAdvertisement[]) {
  const result: RepoAdvertisement[] = repos.map(({ id, name }) => ({ id, name }))
  let available = 60 * 1024 - Buffer.byteLength(JSON.stringify(result))
  repos.forEach(({ icon }, index) => {
    if (!icon || icon.length + 10 > available) return
    result[index].icon = icon
    available -= icon.length + 10
  })
  return result
}

function hubHttp(url: string): URL {
  const hub = new URL(url)
  hub.pathname = '/api/runner-agent/pair'
  hub.search = ''
  hub.hash = ''
  return hub
}

function hubWs(url: string): URL {
  const hub = new URL(url)
  hub.protocol = hub.protocol === 'https:' ? 'wss:' : 'ws:'
  hub.pathname = '/api/runner-agent/connect'
  hub.search = ''
  hub.hash = ''
  return hub
}

export async function pairRunner(hubUrl: string, code: string, name: string, repos: RepoAdvertisement[]): Promise<DeviceCredentials> {
  const response = await fetch(hubHttp(hubUrl), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, repos }),
  })
  if (!response.ok) throw new Error(response.status === 401 ? '配对码无效或已过期，请重新生成。' : `工作台配对失败（HTTP ${response.status}）。`)
  const body = await response.json() as DeviceCredentials
  if (typeof body.deviceId !== 'string' || !body.deviceId || typeof body.token !== 'string' || !/^[\w-]+$/.test(body.token)) throw new Error('工作台返回的配对凭据无效。')
  return body
}

export class HubClient {
  private socket?: WebSocket
  private heartbeat?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private backoff = 500
  private stopped = false
  private authenticated = false
  private profileReady = false
  private repoAppend = false
  private pendingRepos?: { requestId: string; finish: (error?: string) => void }
  private lastPong = 0
  onMessage?: (message: HubCommand) => void
  onInvalidToken?: () => void
  onConnectionChange?: (connected: boolean) => void
  onProfileUnsupported?: () => void

  constructor(private readonly hubUrl: string, private readonly credentials: DeviceCredentials, private readonly profile?: RunnerProfile) {}

  connect(): void {
    if (this.stopped || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) return
    const headers: Record<string, string> = { Authorization: `Bearer ${this.credentials.token}`, 'X-Runner-Gateway': '1' }
    if (this.profile) headers['X-Runner-Profile'] = '1'
    const socket = new WebSocket(hubWs(this.hubUrl), { headers, handshakeTimeout: CONNECT_TIMEOUT_MS, followRedirects: false, maxPayload: 64 * 1024 })
    this.socket = socket
    let sentProfile = false
    let profileTimeout: NodeJS.Timeout | undefined
    socket.on('open', () => {
      if (this.profile) profileTimeout = setTimeout(() => socket.terminate(), CONNECT_TIMEOUT_MS)
      this.authenticated = true
      this.profileReady = !this.profile
      this.lastPong = Date.now()
      if (this.profileReady) {
        this.backoff = 500
        this.onConnectionChange?.(true)
      }
      this.heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return
        if (Date.now() - this.lastPong > PONG_DEADLINE_MS) return socket.terminate()
        socket.ping()
      }, HEARTBEAT_MS)
    })
    socket.on('pong', () => { this.lastPong = Date.now() })
    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as HubCommand
        if (this.profile && message.type === 'hello') {
          if (!message.profileSync) return this.unsupportedProfile(socket)
          if (sentProfile || message.deviceId !== this.credentials.deviceId) return socket.terminate()
          sentProfile = true
          this.repoAppend = message.repoAppend === true
          socket.send(JSON.stringify({
            type: 'profile', name: this.profile.name, repos: advertisedRepos(this.profile.repos), liveInput: true,
            toolsVersion: this.profile.toolsVersion, managedVersion: this.profile.managedVersion, handoffVersion: this.profile.handoffVersion,
            projectCommandsVersion: this.profile.projectCommandsVersion, maxConcurrency: this.profile.maxConcurrency, ...(this.profile.changed ? { changed: true } : {}),
          }))
          return
        }
        if (this.profile && message.type === 'profile_ack') {
          if (!sentProfile || this.profileReady) return socket.terminate()
          clearTimeout(profileTimeout)
          this.backoff = 500
          this.profileReady = true
          this.onMessage?.(message)
          this.profile.changed = false
          this.onConnectionChange?.(true)
          return
        }
        if (message.type === 'repos_ack') {
          if (this.pendingRepos && this.pendingRepos.requestId === message.requestId) this.pendingRepos.finish(message.error)
          return
        }
        if (!this.profile || this.profileReady) this.onMessage?.(message)
      } catch { socket.close(1008, 'invalid protocol message') }
    })
    socket.on('unexpected-response', (_request, response) => {
      response.resume()
      if (response.statusCode === 401 || response.statusCode === 403) this.invalidateToken()
      socket.terminate()
    })
    socket.on('close', (_code, reason) => {
      clearTimeout(profileTimeout)
      this.cleanSocket(socket)
      if (reason.toString().toLowerCase().includes('token')) this.invalidateToken()
      else this.scheduleReconnect()
    })
    socket.on('error', () => undefined)
  }

  send(message: unknown): void {
    if (this.isConnected()) this.socket!.send(JSON.stringify(message))
  }

  isConnected(): boolean { return this.socket?.readyState === WebSocket.OPEN && this.authenticated && this.profileReady }

  requireRepoAppend(): void {
    if (!this.isConnected() || this.stopped) throw new Error('请等待 Runner 连接工作台后再添加仓库。')
    if (!this.repoAppend) throw new Error('当前工作台不支持运行中添加仓库，请升级工作台后端。')
    if (this.pendingRepos) throw new Error('正在同步仓库，请稍后重试。')
  }

  async syncAddedRepos(): Promise<void> {
    this.requireRepoAppend()
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish('等待工作台确认超时。'), CONNECT_TIMEOUT_MS)
      const finish = (error?: string) => {
        clearTimeout(timer)
        this.pendingRepos = undefined
        if (error) reject(new Error(error))
        else resolve()
      }
      this.pendingRepos = { requestId, finish }
      this.send({ type: 'repos_append', requestId, repos: advertisedRepos(this.profile!.repos) })
    })
  }

  stop(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.socket?.close()
  }

  private cleanSocket(socket: WebSocket): void {
    if (this.socket !== socket) return
    this.pendingRepos?.finish('工作台连接已断开。')
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    this.socket = undefined
    const wasConnected = this.authenticated && this.profileReady
    this.authenticated = false
    this.profileReady = false
    if (wasConnected) this.onConnectionChange?.(false)
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.retry) return
    const delay = this.backoff
    this.backoff = Math.min(MAX_BACKOFF_MS, Math.round(this.backoff * 2))
    this.retry = setTimeout(() => { this.retry = undefined; this.connect() }, delay)
  }

  private unsupportedProfile(socket: WebSocket): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    this.onProfileUnsupported?.()
    socket.close(1008, 'profile sync required')
  }

  private invalidateToken(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    this.onInvalidToken?.()
  }
}
