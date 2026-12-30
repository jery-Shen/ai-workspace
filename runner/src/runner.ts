import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createWorktree } from './worktree.js'
import { HandoffError, handoffErrorMessage, initialHandoffState, type HandoffState } from './handoff.js'
import { inspectHandoff, publishHandoff, receiveHandoff, verifyHandoffWorktree } from './handoff-git.js'
import { runClaudeAgent, type AgentEvent, type ClaudeRun } from './adapters/claude.js'
import { ToolRegistry, closeTools, type ConnectedTool, type Selection } from './tools/registry.js'
import { loadState, saveState } from './device-state.js'
import { concurrencyLimit, type HandoffCommand, type HandoffResult, type HandoffSnapshot, type HubCommand, type ModelGrant, type PersistedTask, type RunnerConfig, type RunnerEvent } from './protocol.js'

const MAX_EVENTS_PER_TASK = 1_000
const MAX_SPOOL_BYTES = 2 * 1024 * 1024

type StoredState = {
  commands: Record<string, 'accepted' | 'finished'>
  tasks: Record<string, PersistedTask>
  events: Record<string, RunnerEvent[]>
  handoffs?: HandoffState
}

export type AgentExecutor = (options: {
  task: PersistedTask
  tools: ConnectedTool[]
  managedToolIds?: string[]
  gateway?: ModelGrant
  prompt: string
  signal: AbortSignal
  takeInput?: ClaudeRun['takeInput']
  onEvent(event: AgentEvent): void
  waitForApproval(requestId: string, signal: AbortSignal): Promise<boolean>
}) => Promise<{ sessionId?: string }>

export type RunnerTransport = { send(message: unknown): void; isConnected(): boolean }

function initialState(): StoredState { return { commands: {}, tasks: {}, events: {}, handoffs: initialHandoffState() } }
function jsonBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), 'utf8') }
function repositoryBinding(repo: RunnerConfig['repos'][number]): string { return JSON.stringify([repo.id, repo.path]) }

type ActiveTask = {
  controller: AbortController
  selection?: Selection
  managedBinding?: string
  approvals: Map<string, (allow: boolean) => void>
  inputPending?: boolean
  execution?: Promise<void>
  browserClosing?: Promise<void>
}

type RunCommand = Extract<HubCommand, { type: 'command'; action: 'run' }>
type Result = Extract<AgentEvent, { type: 'result' }>['payload']

export class Runner {
  private state = initialState()
  private readonly active = new Map<string, ActiveTask>()
  private readonly browsers = new Map<string, { browser: ConnectedTool; selection: Selection; pageClosed?: Promise<void> }>()
  private readonly closingBrowsers = new Set<Promise<void>>()
  private readonly maxConcurrency: number
  private readonly execute: AgentExecutor
  private write = Promise.resolve()
  private commands = Promise.resolve()
  private connectionEpoch = 0
  private stopping = false
  private persistenceError?: Error
  private readonly handoffOperations = new Map<string, Promise<void>>()

  async shutdown(): Promise<void> {
    this.stopping = true
    await this.commands
    this.abortActive()
    this.closeBrowsers()
    await Promise.all([...this.handoffOperations.values(), ...this.closingBrowsers, this.registry.disconnect(), ...[...this.active.values()].map(task => task.execution)])
    await this.flush()
  }

  async flush(): Promise<void> { await this.write; if (this.persistenceError) throw this.persistenceError }

  constructor(private readonly config: RunnerConfig, private readonly dataDir: string, private readonly transport: RunnerTransport, execute?: AgentExecutor, private readonly registry = new ToolRegistry()) {
    this.maxConcurrency = concurrencyLimit(config.maxConcurrency)
    this.execute = execute ?? ((options) => {
      const { task, gateway } = options
      if (!gateway?.model || !/^[\w-]{43}$/.test(gateway.token)) throw new Error('工作台未提供任务模型授权，请升级网站服务并重新配对。')
      const baseUrl = new URL(`/api/runner-agent/model/${encodeURIComponent(task.taskId)}`, config.hubUrl).href
      return runClaudeAgent({
        gateway: { ...gateway, baseUrl }, dataDir: this.dataDir,
        tools: options.tools, managedToolIds: options.managedToolIds, sessionId: task.sessionId, mode: task.mode, worktree: task.worktree,
        prompt: options.prompt, signal: options.signal, onEvent: options.onEvent, waitForApproval: options.waitForApproval,
        takeInput: options.takeInput,
      })
    })
  }

  async restore(): Promise<void> {
    this.state = await loadState<StoredState>(this.dataDir) ?? initialState()
    this.state.handoffs ??= initialHandoffState()
    for (const task of Object.values(this.state.tasks)) {
      if (task.status === 'running' || task.status === 'waiting_approval') {
        task.status = 'interrupted'
        this.emit(task.taskId, 'error', { message: 'Runner restarted; interrupted task was not rerun.' })
        this.emit(task.taskId, 'result', { status: 'failed', reason: 'runner_restarted' })
      }
    }
    await this.persist()
  }

  handle(command: HubCommand): Promise<void> {
    if (this.stopping) return Promise.resolve()
    if (command.type === 'handoff') return this.handleHandoff(command)
    if (command.type === 'handoff_ack') return this.handleHandoffAck(command.id)
    const epoch = this.connectionEpoch
    const operation = this.commands.then(async () => {
      // Persistence may have delayed this message past disconnect/reconnect.
      if (epoch !== this.connectionEpoch && (command.type === 'tools_sync' || command.type === 'tools_test')) return
      if (command.type === 'tools_sync') {
        this.registry.sync(command.revision, command.tools)
        // Completed turns can still own a page, but never retain a revoked tool grant.
        const selections = new Map([...this.browsers].map(([id, entry]) => [id, entry.selection]))
        for (const [id, active] of this.active) if (active.selection?.binding) selections.set(id, active.selection)
        for (const [id, selection] of selections) {
          const task = this.state.tasks[id]
          const ids = selection.tools.map(tool => tool.id)
          try {
            if (this.registry.select(ids, task.repoId, task.mode).binding === task.toolsBinding) continue
          } catch { /* Tool removed or disabled. */ }
          this.stop(id, '工具授权已变更。')
        }
        this.transport.send({ type: 'tools_ack', revision: command.revision })
        return
      }
      if (command.type === 'tools_test') {
        this.registry.test(command.revision, command.toolId, result => {
          this.transport.send({ type: 'tools_result', requestId: command.requestId, revision: command.revision, toolId: command.toolId, ...result })
        })
        return
      }
      if (command.type === 'input_pending') {
        const active = this.active.get(command.taskId)
        if (active && this.state.tasks[command.taskId].commandId === command.runId) active.inputPending = true
        return
      }
      if (command.type === 'events_ack') return this.handleAck(command.taskId, command.ackSeq)
      if (command.type === 'profile_ack') {
        const retained = new Set(command.activeTaskIds ?? (command.activeTaskId ? [command.activeTaskId] : []))
        for (const id of this.active.keys()) if (!retained.has(id)) this.stop(id, 'Hub no longer has this task context')
        return
      }
      if (command.type !== 'command') return
      const { commandId, taskId } = command
      const alreadyAccepted = Boolean(this.state.commands[commandId])
      let slot: ActiveTask | undefined
      if (!alreadyAccepted) {
        this.state.commands[commandId] = 'accepted'
        if (command.action === 'run') slot = this.reserve(command)
        await this.persist()
      }
      this.transport.send({ type: 'command_ack', commandId })
      if (alreadyAccepted) return
      if (command.action === 'run' && slot) {
        slot.execution = this.start(command, slot).catch(error => {
          console.error(error instanceof Error ? error.message : 'Task failed')
        })
      }
      if (command.action === 'stop') this.stop(taskId, 'Stopped by Hub')
      if (command.action === 'approve') this.active.get(taskId)?.approvals.get(command.requestId)?.(command.allow)
    })
    this.commands = operation.catch(() => undefined)
    return operation
  }

  private handleHandoff(command: HandoffCommand): Promise<void> {
    const current = this.handoffOperations.get(command.taskId) ?? Promise.resolve()
    const operation = current.then(() => this.runHandoff(command))
    this.handoffOperations.set(command.taskId, operation)
    void operation.finally(() => {
      if (this.handoffOperations.get(command.taskId) === operation) this.handoffOperations.delete(command.taskId)
    }).catch(() => undefined)
    return operation
  }

  private async runHandoff(command: HandoffCommand): Promise<void> {
    const result: HandoffResult = { type: 'handoff_result', requestId: command.requestId, id: command.id, action: command.action }
    try {
      if (!isUuid(command.id) || !isUuid(command.requestId) || !isUuid(command.taskId)) throw new HandoffError('交接请求标识无效。')
      const repo = this.config.repos.find(candidate => candidate.id === command.repoId)
      if (!repo) throw new HandoffError('交接仓库未在本机登记。')
      const binding = repositoryBinding(repo)
      if (command.action === 'inspect') {
        const task = this.state.tasks[command.taskId]
        if (!task || task.repoId !== repo.id || task.repoBinding !== binding || !task.worktree || this.active.has(task.taskId)) {
          throw new HandoffError('源任务不是此仓库的已停止任务。')
        }
        result.result = await inspectHandoff(repo.path, task.worktree)
      } else if (command.action === 'publish') {
        const task = this.state.tasks[command.taskId]
        if (!task || task.repoId !== repo.id || task.repoBinding !== binding || !task.worktree || this.active.has(task.taskId)) {
          throw new HandoffError('源任务不是此仓库的已停止任务。')
        }
        const saved = this.state.handoffs!.publications[command.id]
        if (saved && (saved.taskId !== task.taskId || saved.repoId !== repo.id || saved.repository !== command.repository || saved.fingerprint !== command.fingerprint)) {
          throw new HandoffError('交接 ID 与已保存的发布记录不一致。')
        }
        const published = await publishHandoff(repo.path, task.worktree, command.id, command.fingerprint, async sha => {
          this.state.handoffs!.publications[command.id] = {
            id: command.id, repository: command.repository, sha, taskId: task.taskId, repoId: repo.id, fingerprint: command.fingerprint,
          }
          await this.persist()
        }, saved?.sha, command.repository)
        if (published.repository !== command.repository) throw new HandoffError('交接发布仓库与预期不一致。')
        this.state.handoffs!.publications[command.id] = {
          id: command.id, repository: published.repository, sha: published.sha, taskId: task.taskId, repoId: repo.id, fingerprint: command.fingerprint,
          acknowledged: saved?.acknowledged,
        }
        await this.persist()
        result.result = published
      } else {
        const snapshot: HandoffSnapshot = { id: command.id, repository: command.repository, sha: command.sha }
        const prepared = this.state.handoffs!.preparations[command.taskId]
        if (prepared) {
          if (prepared.repoId !== repo.id || prepared.repoBinding !== binding || !sameSnapshot(prepared.snapshot, snapshot)) throw new HandoffError('目标任务已准备了不同的交接版本。')
          await verifyHandoffWorktree(repo.path, prepared.worktree, snapshot)
        } else {
          if (this.state.tasks[command.taskId]) throw new HandoffError('目标任务已存在，不能覆盖其工作区。')
          const worktree = await receiveHandoff(repo.path, command.taskId, snapshot)
          await verifyHandoffWorktree(repo.path, worktree, snapshot)
          this.state.handoffs!.preparations[command.taskId] = { taskId: command.taskId, repoId: repo.id, repoBinding: binding, snapshot, worktree }
          await this.persist()
        }
        result.result = { ready: true }
      }
    } catch (error) {
      result.error = handoffErrorMessage(error)
    }
    this.transport.send(result)
  }

  private async handleHandoffAck(id: string): Promise<void> {
    const published = this.state.handoffs?.publications[id]
    if (!published || published.acknowledged) return
    published.acknowledged = true
    await this.persist()
  }

  replay(): void {
    for (const [taskId, events] of Object.entries(this.state.events)) {
      for (const chunk of chunks(events, 100, 48 * 1024)) this.transport.send({ type: 'events', taskId, events: chunk })
    }
  }

  disconnected(): void {
    // Offline tool grants cannot be verified. File-only tasks retain the reconnect grace period.
    this.connectionEpoch++
    void this.registry.disconnect()
    this.closeBrowsers()
    for (const [id, active] of this.active) {
      if (active.selection?.binding || active.managedBinding) this.stop(id, '工具连接中断，已停止任务。')
    }
  }

  abortActive(reason = 'Runner stopped'): void {
    for (const id of this.active.keys()) this.stop(id, reason)
  }

  private closeBrowsers(): void {
    for (const id of this.browsers.keys()) this.closeBrowser(id)
  }

  private closeBrowser(taskId: string) {
    const retained = this.browsers.get(taskId)
    if (!retained) return
    this.browsers.delete(taskId)
    // Disconnect and revocation can initiate cleanup just before shutdown.
    const closing = closeTools([retained.browser])
    const active = this.active.get(taskId)
    if (active) active.browserClosing = closing
    this.closingBrowsers.add(closing)
    void closing.then(() => this.closingBrowsers.delete(closing))
  }

  private stop(taskId: string, reason: string): void {
    this.closeBrowser(taskId)
    const active = this.active.get(taskId)
    if (!active) return
    for (const resolve of active.approvals.values()) resolve(false)
    active.controller.abort(new Error(reason))
  }

  private reserve(command: RunCommand): ActiveTask | undefined {
    const { taskId, commandId, repoId, mode } = command
    if (this.handoffOperations.has(taskId)) {
      const repo = this.config.repos.find(candidate => candidate.id === repoId)
      const task = this.state.tasks[taskId] ??= { taskId, repoId, repoBinding: repo && repositoryBinding(repo), mode, worktree: '', ackSeq: 0, nextSeq: 1, status: 'failed', commandId }
      this.state.commands[commandId] = 'finished'
      this.emit(taskId, 'error', { message: '此任务的交接操作进行中。' })
      this.emit(taskId, 'result', { status: 'failed' })
      return
    }
    if (this.active.has(taskId)) {
      // A second run must never publish a result on the first run's stream.
      this.state.commands[commandId] = 'finished'
      return
    }
    const repo = this.config.repos.find(candidate => candidate.id === repoId)
    const task = this.state.tasks[taskId] ??= {
      taskId, repoId, repoBinding: repo && repositoryBinding(repo), mode, worktree: '',
      ackSeq: 0, nextSeq: 1, status: 'running', commandId,
    }
    task.commandId = commandId
    if (this.active.size >= this.maxConcurrency) {
      task.status = 'failed'
      this.state.commands[commandId] = 'finished'
      this.emit(taskId, 'error', { message: 'Runner 已达到最大并发任务数。' })
      this.emit(taskId, 'result', { status: 'failed' })
      return
    }
    // Reserve before asynchronous persistence and Git setup, including follow-ups.
    task.status = 'running'
    const slot = { controller: new AbortController(), approvals: new Map<string, (allow: boolean) => void>() }
    this.active.set(taskId, slot)
    return slot
  }

  private async start(command: RunCommand, active: ActiveTask): Promise<void> {
    const { controller, approvals } = active
    const task = this.state.tasks[command.taskId]
    let connected: ConnectedTool[] = []
    let pendingResult: Result | undefined
    let finalPayload: Result = { status: 'failed' }
    try {
      const repo = this.config.repos.find((candidate) => candidate.id === command.repoId)
      if (!repo) throw new Error('Unknown configured repository.')
      if (task.repoId !== repo.id || task.repoBinding !== repositoryBinding(repo) || task.mode !== command.mode) {
        throw new Error('Command does not match the original configured repository/mode.')
      }
      const prepared = this.state.handoffs!.preparations[task.taskId]
      if (command.resumeHandoffId && (!task.worktree || task.handoff?.id !== command.resumeHandoffId)) {
        throw new Error('本机交接工作区记录已丢失或不匹配，无法继续追问。')
      }
      if (command.handoff) {
        if (task.handoff || !prepared || prepared.repoId !== repo.id || prepared.repoBinding !== repositoryBinding(repo) || !sameSnapshot(prepared.snapshot, command.handoff)) {
          throw new Error('交接工作区尚未准备完成、已启动或版本不一致。')
        }
        if (command.toolIds?.length || command.managedToolIds?.length) throw new Error('交接任务首次运行不允许使用工具。')
      }
      if (!task.worktree && prepared && !command.handoff) throw new Error('交接任务首次运行缺少交接版本。')
      const selection = this.registry.select(command.toolIds, task.repoId, task.mode)
      if (task.worktree && selection.binding !== task.toolsBinding) throw new Error('原任务的工具配置已变化，请重新派发任务。')
      if (command.managedToolIds !== undefined && (!Array.isArray(command.managedToolIds)
        || task.mode !== 'edit' || !command.gateway || new Set(command.managedToolIds).size !== command.managedToolIds.length
        || command.managedToolIds.some(id => typeof id !== 'string' || !id))) throw new Error('Managed MCP task selection is invalid.')
      const managedBinding = command.managedToolIds?.length ? JSON.stringify(command.managedToolIds) : undefined
      if ((selection.binding || managedBinding) && !this.transport.isConnected()) throw new Error('工具连接已断开。')
      if (task.worktree && managedBinding !== task.managedBinding) throw new Error('原任务的 Managed MCP 授权已变化，请重新派发任务。')
      task.toolsBinding = selection.binding
      task.managedBinding = managedBinding
      active.selection = selection
      active.managedBinding = managedBinding
      if (!task.worktree) {
        if (prepared) {
          if (!command.handoff) throw new Error('交接任务首次运行缺少交接版本。')
          await verifyHandoffWorktree(repo.path, prepared.worktree, prepared.snapshot)
            .catch(error => { throw new Error(handoffErrorMessage(error)) })
          task.worktree = prepared.worktree
          task.handoff = prepared.snapshot
        } else task.worktree = await createWorktree(repo.path, command.taskId)
        this.emit(task.taskId, 'worktree', { path: task.worktree })
      }
      await this.persist()
      controller.signal.throwIfAborted()
      this.emit(task.taskId, 'status', { status: 'running' })
      const retained = this.browsers.get(task.taskId)
      connected = await this.registry.connect(selection, controller.signal, retained?.browser.session)
      // Keep ownership of the wrapper even if the user closes and reopens its page mid-turn.
      const browser = connected.find(item => item.config.kind === 'chrome')
      if (browser) this.browsers.set(task.taskId, { browser, selection, pageClosed: retained?.pageClosed })
      const result = await this.execute({
        task, tools: connected, managedToolIds: command.managedToolIds, gateway: command.gateway, prompt: command.prompt, signal: controller.signal,
        takeInput: command.liveInput && command.gateway ? async () => {
          if (!active.inputPending || controller.signal.aborted) return []
          active.inputPending = false
          try {
            const url = new URL(`/api/runner-agent/model/${encodeURIComponent(task.taskId)}/input`, this.config.hubUrl)
            const response = await fetch(url, {
              method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${command.gateway!.token}` },
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
            })
            if (response.ok) return (await response.json()).inputs
          } catch { /* Unacknowledged messages will start a new turn at the Hub. */ }
          return []
        } : undefined,
        onEvent: (event) => {
          if (this.active.get(task.taskId) !== active) return
          if (event.type === 'result') { pendingResult = event.payload; return }
          if (event.type === 'usage' && !command.liveInput) return
          if (event.type === 'status') task.status = event.payload.status
          this.emit(task.taskId, event.type, event.payload)
        },
        waitForApproval: (requestId, signal) => this.waitForApproval(active, requestId, signal),
      })
      task.sessionId = result.sessionId ?? task.sessionId
      finalPayload = pendingResult ?? { status: 'completed' }
    } catch (error) {
      this.emit(task.taskId, 'error', { message: error instanceof Error ? error.message : 'Agent failed' })
    } finally {
      for (const resolve of approvals.values()) resolve(false)
      const id = task.taskId
      if (finalPayload.status !== 'completed' || controller.signal.aborted) this.closeBrowser(id)
      await closeTools(connected.filter(item => item.config.kind !== 'chrome'))
      // Persist the session while still marked running: a crash here must report interruption.
      try { await this.persist() } finally {
        const entry = this.browsers.get(id)
        const pageClosed = entry?.browser.session.pageClosed
        if (!pageClosed) this.closeBrowser(id)
        else if (entry && entry.pageClosed !== pageClosed) {
          entry.pageClosed = pageClosed
          void pageClosed.then(() => {
            if (!this.active.has(id) && this.browsers.get(id)?.pageClosed === pageClosed) this.browsers.delete(id)
          })
        }
        if (active.browserClosing) await active.browserClosing
        this.active.delete(id)
      }
      if (controller.signal.aborted) finalPayload = { status: 'cancelled' }
      this.state.commands[command.commandId] = 'finished'
      task.status = finalPayload.status
      // An immediate follow-up can now safely reuse this task's slot and session.
      this.emit(task.taskId, 'result', finalPayload)
    }
  }

  private waitForApproval(active: ActiveTask, requestId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.transport.isConnected() || signal.aborted || active.controller.signal.aborted || active.approvals.has(requestId)) return Promise.resolve(false)
    return new Promise((resolve) => {
      let settled = false
      const finish = (allow: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', reject)
        active.approvals.delete(requestId)
        resolve(allow)
      }
      const reject = () => finish(false)
      const timeout = setTimeout(reject, 5 * 60_000)
      signal.addEventListener('abort', reject, { once: true })
      active.approvals.set(requestId, finish)
    })
  }

  private handleAck(taskId: string, ackSeq: number): void {
    const task = this.state.tasks[taskId]
    if (!task || ackSeq <= task.ackSeq) return
    const events = this.state.events[taskId] ?? []
    const last = events.at(-1)?.seq ?? task.ackSeq
    if (ackSeq > last) return
    task.ackSeq = ackSeq
    this.state.events[taskId] = events.filter((event) => event.seq > ackSeq)
    void this.persist()
  }

  private emit(taskId: string, type: RunnerEvent['type'], payload: Record<string, unknown>): void {
    const task = this.state.tasks[taskId]
    if (!task) throw new Error(`cannot emit event for unknown task ${taskId}`)
    const event: RunnerEvent = { taskId, seq: task.nextSeq, type, payload }
    const spool = this.state.events[taskId] ?? (this.state.events[taskId] = [])
    const terminal = type === 'result' || type === 'error'
    if (!terminal && (jsonBytes(event) > 48 * 1024 || spool.length >= MAX_EVENTS_PER_TASK - 2 || jsonBytes([...spool, event]) > MAX_SPOOL_BYTES - 16 * 1024)) {
      task.status = 'failed'
      this.stop(taskId, 'Event spool limit reached')
      throw new Error(`Event spool limit reached for task ${taskId}; execution stopped rather than dropping events.`)
    }
    // Keep the terminal status deliverable even when the SDK repeats a large streamed answer.
    if (terminal && jsonBytes(event) > 48 * 1024) {
      event.payload = type === 'result' ? { status: payload.status } : { message: 'Runner error exceeded transport limit.' }
    }
    task.nextSeq += 1
    spool.push(event)
    void this.persist()
    if (this.transport.isConnected()) this.transport.send({ type: 'events', taskId, events: [event] })
  }

  private persist(): Promise<void> {
    this.write = this.write.then(() => saveState(this.dataDir, this.state))
    void this.write.catch((error) => {
      this.persistenceError = error instanceof Error ? error : new Error('Runner state storage failed')
      this.abortActive('Runner state storage failed')
    })
    return this.write
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function sameSnapshot(left: HandoffSnapshot, right: HandoffSnapshot): boolean {
  return left.id === right.id && left.repository === right.repository && left.sha === right.sha
}

function chunks(events: RunnerEvent[], maxEvents: number, maxBytes: number): RunnerEvent[][] {
  const batches: RunnerEvent[][] = []
  let batch: RunnerEvent[] = []
  for (const event of events) {
    if (batch.length >= maxEvents || (batch.length && jsonBytes(batch) + jsonBytes(event) > maxBytes)) { batches.push(batch); batch = [] }
    batch.push(event)
  }
  if (batch.length) batches.push(batch)
  return batches
}

export function defaultDataPath(configPath: string): string { return path.join(path.dirname(configPath), '.data') }
export const newRequestId = () => randomUUID()
