import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { RUNNER_HISTORY_MS } from './runner-task-store.js'

const CODE_TTL_MS = 5 * 60_000
const PAIRING_ATTEMPTS = 8
const MAX_PROMPT = 12_000
const MAX_MESSAGE = 12_000
const MAX_EVENTS = 2_000
const MAX_EVENT_BYTES = 512 * 1024
const MAX_PAIRINGS = 1_000
const MAX_DEVICES = 1_000
const MAX_TASKS = 5_000
const MAX_ACTIVE_IMAGE_CHARS = 64 * 1024 * 1024
const MAX_TOOLS = 1 + 8 // Built-in Chrome plus up to eight remote endpoints
const TOOL_NAME_MAX = 40
const MAX_TOOLS_BYTES = 40 * 1024
const TOOL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const ACTIVE = new Set(['queued', 'running', 'waiting_approval', 'stopping'])
const EVENT_TYPES = new Set(['text', 'tool', 'status', 'approval', 'worktree', 'error', 'result', 'input', 'usage'])
const MAX_PENDING = 10
const hash = (value) => createHash('sha256').update(value).digest('hex')
const secret = (bytes = 32) => randomBytes(bytes).toString('base64url')
const timestamp = () => new Date().toISOString()

export class RunnerHubError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

function string(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new RunnerHubError(`${name}无效。`)
  return value.trim()
}

function projectCommandsResult({ commands, status }) {
  const invalid = { commands: [], status: 'invalid' }
  if (status !== 'ready' || !Array.isArray(commands) || commands.length > 40) return invalid
  const ids = new Set()
  try {
    const parsed = commands.map(({ id, scene, title, prompt, pinned, sortOrder }) => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)
        || !['dispatch', 'followup'].includes(scene) || typeof pinned !== 'boolean' || !Number.isInteger(sortOrder)
        || sortOrder < 0 || sortOrder > 9999) throw new Error('invalid command')
      ids.add(id)
      return { id: `project:${id}`, scene, title: string(title, '指令名称', 64), prompt: string(prompt, '提示词', MAX_PROMPT), pinned, sortOrder }
    })
    return { commands: parsed, status: 'ready' }
  } catch { return invalid }
}

function cloneTask(task) {
  const { ownerId, toolSnapshot, managedBinding, inputs, preparing, ...publicTask } = task
  return {
    ...publicTask, pendingApproval: task.pendingApproval && { ...task.pendingApproval },
    ...(inputs?.length && { pendingMessages: inputs.filter(item => item !== preparing).map(({ id, message, images, claimed }) => ({ id, message, imageCount: images.length, claimed })) }),
  }
}

function cloneEvent(event) {
  return { ...event, payload: structuredClone(event.payload) }
}

function publicHttpsOrigin(url) {
  const host = url.hostname.toLowerCase()
  return url.protocol === 'https:' && host.includes('.') && !host.endsWith('.') && host !== 'localhost' && !host.endsWith('.localhost') && !host.endsWith('.local')
    && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && !host.includes(':')
}

function builtinChromeTool() {
  return { id: 'chrome', kind: 'chrome', name: 'Chrome DevTools', enabled: true, repoIds: [] }
}

function tool(value, { create = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RunnerHubError('工具无效。')
  const keys = Object.keys(value).sort()
  const expected = value.kind === 'chrome' ? ['enabled', 'id', 'kind', 'name', 'repoIds'] : ['enabled', 'id', 'kind', 'name', 'repoIds', 'url']
  const createExpected = ['enabled', 'kind', 'name', 'repoIds', 'url']
  if (JSON.stringify(keys) !== JSON.stringify((create ? createExpected : expected).sort())) throw new RunnerHubError('工具字段无效。')
  if (typeof value.enabled !== 'boolean' || !Array.isArray(value.repoIds) || value.repoIds.some(id => typeof id !== 'string' || !id.trim())
    || new Set(value.repoIds.map(id => id.trim())).size !== value.repoIds.length) throw new RunnerHubError('工具无效。')
  const name = string(value.name, '工具名称', TOOL_NAME_MAX)
  if (value.kind === 'chrome') {
    if (create || value.id !== 'chrome' || name !== 'Chrome DevTools') throw new RunnerHubError('Chrome 工具无效。')
    return { id: 'chrome', kind: 'chrome', name, enabled: value.enabled, repoIds: value.repoIds.map(id => id.trim()) }
  }
  if (value.kind !== 'http' || (!create && (!TOOL_ID.test(value.id)))) throw new RunnerHubError('HTTP 工具无效。')
  let url
  try { url = new URL(value.url) } catch { throw new RunnerHubError('HTTP 工具地址无效。') }
  if (!publicHttpsOrigin(url) || url.username || url.password || url.href.length > 2048 || /[?#\\]/.test(value.url) || (url.origin !== value.url && url.href !== value.url)) {
    throw new RunnerHubError('HTTP 工具地址需为不含凭据、查询参数或片段的公网 HTTPS 地址。')
  }
  return { id: create ? randomUUID() : value.id, kind: 'http', name, enabled: value.enabled, url: url.href, repoIds: value.repoIds.map(id => id.trim()) }
}

function allowedChromeCall(mode, chrome, { toolName, input }) {
  if (chrome?.kind !== 'chrome' || input?.service !== chrome.name) return false
  const args = input.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const keys = Object.keys(args)
  const editing = mode === 'edit' || mode === 'autoEdit'
  const validUid = typeof args.uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(args.uid)
  switch (toolName) {
    case 'mcp__runner__chrome_new_page': {
      if (keys.length !== 1 || typeof args.url !== 'string' || args.url.length > 2048) return false
      const url = URL.parse(args.url)
      return !!url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    }
    case 'mcp__runner__chrome_take_snapshot':
    case 'mcp__runner__chrome_take_screenshot':
      return keys.length === 0
    case 'mcp__runner__chrome_list_console_messages':
      return keys.every(key => Number.isInteger(args[key]) && (
        (key === 'pageSize' && args[key] >= 1 && args[key] <= 100)
        || (key === 'pageIdx' && args[key] >= 0 && args[key] <= 1000)))
    case 'mcp__runner__chrome_click':
      return editing && validUid && keys.length === 1
    case 'mcp__runner__chrome_fill':
      return editing && validUid && keys.length === 2 && typeof args.value === 'string' && args.value.length <= 10_000
    default:
      return false
  }
}

function validRepos(repos) {
  if (!Array.isArray(repos) || !repos.length || repos.length > 50) throw new RunnerHubError('仓库列表无效。')
  const ids = new Set()
  return repos.map((repo) => {
    if (!repo || typeof repo !== 'object') throw new RunnerHubError('仓库列表无效。')
    const id = string(repo.id, '仓库 ID', 128)
    if (ids.has(id)) throw new RunnerHubError('仓库 ID 重复。')
    ids.add(id)
    const result = { id, name: string(repo.name, '仓库名称', 200) }
    if (typeof repo.icon === 'string' && repo.icon.length <= 2732) {
      const bytes = Buffer.from(repo.icon, 'base64')
      if (bytes.length <= 2048 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
        result.icon = bytes.toString('base64')
        result.iconVersion = hash(result.icon).slice(0, 16)
      }
    }
    return result
  })
}

function eventIsValid(event, taskId) {
  if (!event || typeof event !== 'object' || event.taskId !== taskId || !Number.isSafeInteger(event.seq) || event.seq < 1
    || !EVENT_TYPES.has(event.type) || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return false
  if (event.type === 'usage') {
    const { used, limit } = event.payload
    return Number.isSafeInteger(used) && used >= 0 && (limit === undefined || (Number.isSafeInteger(limit) && limit > 0))
  }
  if (event.type === 'input') return Array.isArray(event.payload.ids) && event.payload.ids.length > 0 && event.payload.ids.length <= MAX_PENDING && event.payload.ids.every(id => typeof id === 'string')
  if (event.type === 'status') return typeof event.payload.status === 'string'
  if (event.type === 'approval') return typeof event.payload.requestId === 'string' && typeof event.payload.toolName === 'string'
  if (event.type === 'worktree') return typeof event.payload.path === 'string'
  if (event.type === 'text') return typeof event.payload.text === 'string'
  if (event.type === 'result') return ['completed', 'failed', 'cancelled'].includes(event.payload.status)
  return true
}

export function createRunnerHub({ now = Date.now, pairingTtlMs = CODE_TTL_MS, deviceStore, taskStore } = {}) {
  const pairings = new Map()
  const devices = new Map()
  for (const record of deviceStore?.load() ?? []) {
    devices.set(record.id, { ...record, name: string(record.name, '设备名称', 200), repos: validRepos(record.repos), online: false })
  }
  function saveDevice(device) {
    try { deviceStore?.save(device) }
    catch { throw new RunnerHubError('无法保存设备信息，请稍后重试。', 503) }
  }
  const tasks = new Map()
  const eventsByTask = new Map()
  const eventBytesByTask = new Map()
  // The live Hub owns dispatch. Redis only restores history, never commands or grants.
  const summaries = new Map()
  const writes = new Map()
  const pendingDispatch = new WeakMap()
  const savedSeq = new WeakMap()
  let closed = false

  function restored(task) {
    if (ACTIVE.has(task.status)) {
      task.status = 'failed'
      task.error = '工作台服务已重启，本轮任务中断，未自动重跑。'
    }
    return task
  }

  async function readHistory(read) {
    try { return await read() }
    catch { throw new RunnerHubError('无法读取本机任务历史，请稍后重试。', 503) }
  }

  async function loadHistory(owner) {
    if (!taskStore) return
    // The browser polls every second. Cache only summaries, not all transcripts.
    if (summaries.get(owner)?.until > now()) return
    const rows = await readHistory(() => taskStore.list(owner))
    summaries.set(owner, { until: now() + 60_000, rows: rows.map(restored) })
  }

  async function loadTask(owner, id) {
    const cached = tasks.get(id)
    if (cached && expired(cached)) forget(cached)
    if (tasks.has(id)) return
    const record = await readHistory(() => taskStore.get(owner, id))
    if (!record || closed || tasks.has(id)) return
    const { task, events } = record
    if (tasks.size >= MAX_TASKS) pruneHistory()
    tasks.set(id, restored(task))
    eventsByTask.set(id, events)
    eventBytesByTask.set(id, events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0))
    savedSeq.set(task, task.lastSeq)
  }

  function persist(task) {
    if (!taskStore || closed) return
    const events = eventsByTask.get(task.id)
    const previous = writes.get(task.id)
    const write = (previous || Promise.resolve()).catch(() => {}).then(async () => {
      const seq = task.lastSeq
      await taskStore.save(task, events, savedSeq.get(task) ?? 0)
      savedSeq.set(task, seq)
    })
    writes.set(task.id, write)
    write.catch(() => console.error('[runner] 本机任务历史写入失败。')).finally(() => {
      if (writes.get(task.id) === write) writes.delete(task.id)
    })
    return write
  }

  function forget(task) {
    tasks.delete(task.id)
    eventsByTask.delete(task.id)
    eventBytesByTask.delete(task.id)
    summaries.delete(task.ownerId)
  }

  function pruneHistory() {
    if (!taskStore) return
    for (const [owner, cached] of summaries) if (cached.until <= now()) summaries.delete(owner)
    for (const task of tasks.values()) {
      if (!TERMINAL.has(task.status) || writes.has(task.id) || publishing.has(task.id)) continue
      if (expired(task) || tasks.size >= MAX_TASKS) forget(task)
    }
  }

  const commandsByDevice = new Map()
  const sockets = new Map()
  const publishing = new Set()
  // Separate from tasks and their public snapshots. One grant per run, including follow-ups.
  const grants = new Map()
  function revoke(taskId) {
    const grant = grants.get(taskId)
    if (!grant) return
    grants.delete(taskId)
    clearTimeout(grant.timer)
    grant.controller.abort()
  }
  function authorizeModel(taskId, token) {
    const task = tasks.get(taskId)
    const grant = grants.get(taskId)
    if (!grant || !token || !timingSafeEqual(grant.digest, Buffer.from(hash(token)))
      || !devices.get(task.deviceId)?.online || !['queued', 'running', 'waiting_approval'].includes(task.status)) {
      throw new RunnerHubError('任务模型授权无效或已过期。', 403)
    }
    return { ...grant.gateway, signal: grant.controller.signal }
  }
  function requireGatewayClient(deviceId, gateway) {
    if (!sockets.get(deviceId)?.supportsGateway) throw new RunnerHubError('请先安装并连接支持工作台网关的 Runner（0.2.0 或更高版本）。', 409)
    if (!gateway.images?.length) return
    let chars = 0
    for (const { gateway: active } of grants.values()) {
      for (const image of active.images || []) chars += image.data.length
    }
    for (const task of tasks.values()) {
      for (const input of task.inputs || []) for (const image of input.images) chars += image.data.length
    }
    for (const image of gateway.images) chars += image.data.length
    if (chars > MAX_ACTIVE_IMAGE_CHARS) throw new RunnerHubError('正在处理的图片过多，请稍后重试。', 429)
  }
  function runTask(task, gateway, handoff) {
    // Automatic approval is a Hub policy. The Runner still checks every edit and waits for its own request ID.
    const mode = task.mode === 'autoEdit' ? 'edit' : task.mode
    const command = { type: 'command', commandId: randomUUID(), action: 'run', taskId: task.id, repoId: task.repoId, prompt: task.prompt, mode, ...(task.toolIds?.length && { toolIds: [...task.toolIds] }) }
    if (handoff) command.handoff = handoff
    else if (task.handoffId) command.resumeHandoffId = task.handoffId
    if (task.managedToolIds) command.managedToolIds = [...task.managedToolIds]
    if (gateway) {
      const token = secret()
      const timer = setTimeout(() => revoke(task.id), 30 * 60_000).unref()
      // The SDK replays earlier prompts on resume. Only expand this run's marker at the proxy.
      const imageMarker = gateway.images?.length ? `[runner-images:${randomUUID()}]` : undefined
      if (imageMarker) {
        task.imageCount = gateway.images.length
        command.prompt = `${imageMarker}\n${task.prompt}`
      } else delete task.imageCount
      const controller = new AbortController()
      controller.signal.addEventListener('abort', () => gateway.managed?.close(), { once: true })
      if (sockets.get(task.deviceId)?.liveInput) command.liveInput = true
      grants.set(task.id, { digest: Buffer.from(hash(token)), controller, gateway: { ...gateway, imageMarker }, timer, runId: command.liveInput && command.commandId })
      if (task.model !== gateway.model || !command.liveInput) delete task.usage
      task.model = gateway.model
      command.gateway = { token, model: gateway.model }
    }
    const dispatch = () => {
      enqueue(task.deviceId, command)
      notifyInput(task)
      return { task: cloneTask(task) }
    }
    if (!taskStore) return dispatch()
    // Reserve the slot first, but don't dispatch a run with no durable history.
    pendingDispatch.set(task, command)
    const current = () => !closed && pendingDispatch.get(task) === command && task.status === 'queued'
    return persist(task).then(() => {
      if (!current()) throw new RunnerHubError('任务已停止。', 409)
      pendingDispatch.delete(task)
      return dispatch()
    }, () => {
      if (!current()) throw new RunnerHubError('任务已停止。', 409)
      pendingDispatch.delete(task)
      revoke(task.id)
      delete task.inputs
      task.status = 'failed'
      task.error = '无法保存本机任务历史，未派发任务。'
      if (!savedSeq.has(task)) forget(task)
      throw new RunnerHubError(task.error, 503)
    })
  }
  const clean = () => {
    const current = now()
    for (const [key, pairing] of pairings) if (pairing.expiresAt <= current || pairing.used || pairing.attempts >= PAIRING_ATTEMPTS) pairings.delete(key)
  }
  const pairingCode = () => {
    let code
    do { code = String(randomInt(10_000_000, 100_000_000)) } while (pairings.has(hash(code)))
    return code
  }
  const deviceForOwner = (deviceId, ownerId) => {
    const device = devices.get(deviceId)
    if (!device || device.ownerId !== ownerId) throw new RunnerHubError('设备不存在。', 404)
    return device
  }
  const expired = task => taskStore && TERMINAL.has(task.status) && Date.parse(task.updatedAt) <= now() - RUNNER_HISTORY_MS
  const taskForOwner = (taskId, ownerId) => {
    const task = tasks.get(taskId)
    if (!task || task.ownerId !== ownerId || expired(task)) throw new RunnerHubError('任务不存在。', 404)
    return task
  }
  const activeTasks = (deviceId) => [...tasks.values()].filter(task => task.deviceId === deviceId && ACTIVE.has(task.status))
  function requireCapacity(deviceId) {
    const limit = sockets.get(deviceId)?.maxConcurrency ?? 1
    if (activeTasks(deviceId).length >= limit) throw new RunnerHubError(`该设备已达到最大并发任务数（${limit}），不会排队，请稍后重试。`, 409)
  }
  function clearCommands(task) {
    const commands = commandsByDevice.get(task.deviceId)
    for (const [id, command] of commands || []) if (command.taskId === task.id) commands.delete(id)
  }
  const enqueue = (deviceId, command) => {
    const commands = commandsByDevice.get(deviceId) || new Map()
    commands.set(command.commandId, command)
    commandsByDevice.set(deviceId, commands)
    sendCommand(deviceId, command)
  }
  const sendJson = (socket, payload) => {
    if (socket && socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload))
  }
  const sendCommand = (deviceId, command) => {
    const socket = sockets.get(deviceId)
    if (!devices.get(deviceId)?.online) return
    if ((command.handoff || command.resumeHandoffId) && !socket?.handoffSupported) return
    if (command.action === 'run' && command.toolIds?.length && !socket?.toolsSynced) return
    sendJson(socket, command)
  }
  function update(task) {
    task.updatedAt = new Date(now()).toISOString()
    persist(task)
  }

  function createPairing(ownerId) {
    clean()
    if (pairings.size >= MAX_PAIRINGS) throw new RunnerHubError('配对请求已达到上限。', 429)
    const code = pairingCode()
    const expiresAt = now() + pairingTtlMs
    pairings.set(hash(code), { ownerId, expiresAt, attempts: 0, used: false })
    return { code, expiresAt: new Date(expiresAt).toISOString() }
  }

  function pair({ code, name, repos }) {
    clean()
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) throw new RunnerHubError('配对码无效。', 401)
    const pairing = pairings.get(hash(code))
    if (!pairing || pairing.expiresAt <= now() || pairing.used) throw new RunnerHubError('配对码无效或已过期。', 401)
    pairing.attempts += 1
    if (pairing.attempts > PAIRING_ATTEMPTS) {
      pairings.delete(hash(code))
      throw new RunnerHubError('配对尝试次数过多。', 429)
    }
    if (devices.size >= MAX_DEVICES) throw new RunnerHubError('设备数量已达到上限。', 429)
    const token = secret()
    const device = {
      id: randomUUID(), ownerId: pairing.ownerId, name: string(name, '设备名称', 200), repos: validRepos(repos), online: false,
      tokenHash: hash(token), createdAt: timestamp(), updatedAt: timestamp(),
    }
    saveDevice(device)
    devices.set(device.id, device)
    pairing.used = true
    pairings.delete(hash(code))
    return { deviceId: device.id, token }
  }

  function authenticate(token) {
    if (typeof token !== 'string' || token.length < 32) return null
    const supplied = Buffer.from(hash(token))
    for (const device of devices.values()) {
      const stored = Buffer.from(device.tokenHash)
      if (stored.length === supplied.length && timingSafeEqual(stored, supplied)) return device
    }
    return null
  }

  function listDevices(ownerId) {
    return { devices: [...devices.values()].filter((device) => device.ownerId === ownerId).map(device => {
      const socket = sockets.get(device.id)
      const toolsSupported = Boolean(device.online ? socket?.toolsSupported : device.toolsSupported)
      return {
        id: device.id, name: device.name, online: device.online,
        repos: device.repos.map(({ id, name, iconVersion }) => ({ id, name, ...(iconVersion && { iconVersion }) })),
        ...(socket?.maxConcurrency && { maxConcurrency: socket.maxConcurrency }),
        ...(socket?.managedSupported && { managedSupported: true }),
        ...(socket?.handoffSupported && { handoffSupported: true }),
        ...(device.tools && { tools: structuredClone(device.tools), toolsSupported, toolsSynced: Boolean(toolsSupported && socket?.toolsSynced) }),
      }
    }) }
  }

  function projectIcon(ownerId, deviceId, repoId, version) {
    const repo = deviceForOwner(deviceId, ownerId).repos.find(item => item.id === repoId)
    if (!repo?.icon || repo.iconVersion !== version) throw new RunnerHubError('项目图标不存在。', 404)
    return Buffer.from(repo.icon, 'base64')
  }

  function removeDevice(ownerId, deviceId) {
    const device = deviceForOwner(deviceId, ownerId)
    if (activeTasks(device.id).length) throw new RunnerHubError('该设备仍有执行中的任务，请先停止任务或等待任务结束。', 409)
    try { deviceStore?.remove(device.id) }
    catch { throw new RunnerHubError('无法删除设备，请稍后重试。', 503) }
    devices.delete(device.id)
    commandsByDevice.delete(device.id)
    const socket = sockets.get(device.id)
    if (socket) {
      unbindSocket(device, socket)
      socket.close(1008, 'device token revoked')
    }
    return { deleted: true }
  }

  function listTasks(ownerId) {
    const rows = new Map((summaries.get(ownerId)?.rows ?? []).map(task => [task.id, task]))
    for (const task of tasks.values()) if (task.ownerId === ownerId) rows.set(task.id, task)
    return { tasks: [...rows.values()].filter(task => !expired(task)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(cloneTask) }
  }

  function requireManagedSelection(deviceId, mode, ids, gateway) {
    if (ids === undefined && !gateway?.managed) return
    if (!Array.isArray(ids) || JSON.stringify(ids) !== JSON.stringify(gateway?.managed?.ids ?? [])) throw new RunnerHubError('Managed 工具授权与任务不匹配。', 403)
    if (!ids.length) return
    if (mode === 'plan') throw new RunnerHubError('只读规划任务不能使用 Managed MCP。')
    if (!sockets.get(deviceId)?.managedSupported) throw new RunnerHubError('请先更新并连接支持 Managed MCP 的 Runner。', 409)
  }

  // This admission check is deliberately side-effect free: chat previews may call it
  // repeatedly without reserving a slot, creating a task, or issuing a Runner command.
  function prepareTask(ownerId, { deviceId, repoId, prompt, mode, toolIds, managedToolIds }, gateway) {
    pruneHistory()
    if (tasks.size >= MAX_TASKS) throw new RunnerHubError('任务数量已达到上限。', 429)
    const device = deviceForOwner(string(deviceId, '设备', 128), ownerId)
    const repo = device.repos.find(item => item.id === repoId)
    if (!repo) throw new RunnerHubError('仓库不存在于该设备。')
    if (!device.online) throw new RunnerHubError('设备尚未连接。', 409)
    if (!['plan', 'edit', 'autoEdit'].includes(mode)) throw new RunnerHubError('任务模式无效。')
    if (gateway) requireGatewayClient(device.id, gateway)
    requireManagedSelection(device.id, mode, managedToolIds, gateway)
    const selectedTools = selectedToolsFor(device, repoId, toolIds)
    if (mode === 'plan' && selectedTools.some(item => item.kind !== 'chrome')) throw new RunnerHubError('只读规划任务仅支持 Chrome 工具。')
    requireCapacity(device.id)
    return { device, repo, prompt: string(prompt, '任务说明', MAX_PROMPT), mode, selectedTools, managedToolIds }
  }

  function createPreparedTask(ownerId, input, gateway, id = randomUUID(), handoff) {
    const prepared = prepareTask(ownerId, input, gateway)
    if (handoff) requireHandoffSocket(ownerId, prepared.device.id, prepared.repo.id)
    if (!TOOL_ID.test(id) || tasks.has(id)) throw new RunnerHubError('任务 ID 无效。')
    const createdAt = new Date(now()).toISOString()
    const task = { id, ownerId, deviceId: prepared.device.id, repoId: prepared.repo.id, prompt: prepared.prompt, mode: prepared.mode, ...(prepared.selectedTools.length && { toolIds: prepared.selectedTools.map(item => item.id), toolSnapshot: JSON.stringify(prepared.selectedTools) }), status: 'queued', createdAt, updatedAt: createdAt, lastSeq: 0 }
    if (prepared.managedToolIds?.length) {
      task.managedToolIds = [...prepared.managedToolIds]
      task.managedBinding = gateway.managed.binding
    }
    if (handoff) task.handoffId = handoff.id
    tasks.set(task.id, task)
    eventsByTask.set(task.id, [])
    eventBytesByTask.set(task.id, 0)
    return runTask(task, gateway, handoff)
  }

  function createTask(ownerId, input, gateway) {
    return createPreparedTask(ownerId, input, gateway)
  }

  // Only server-side confirmations may supply an ID or a verified Git snapshot.
  function dispatchTask(ownerId, input, gateway, taskId, handoff) {
    return createPreparedTask(ownerId, input, gateway, taskId, handoff)
  }

  function listProjectCommands(ownerId, deviceId, repoId) {
    const device = deviceForOwner(deviceId, ownerId)
    if (!device.repos.some(repo => repo.id === repoId)) throw new RunnerHubError('设备未登记这个仓库。', 404)
    const socket = sockets.get(deviceId)
    const empty = status => ({ commands: [], status })
    if (!device.online || !socket) return empty('offline')
    if (!socket.projectCommandsSupported) return empty('unsupported')
    socket.projectCommands ??= new Map()
    for (const pending of socket.projectCommands.values()) if (pending.repoId === repoId) return pending.promise
    if (socket.projectCommands.size >= 4) return empty('unavailable')
    const requestId = randomUUID()
    let finish
    const promise = new Promise(resolve => { finish = resolve })
    const timer = setTimeout(() => {
      socket.projectCommands.delete(requestId)
      finish(empty('unavailable'))
    }, 2500).unref()
    socket.projectCommands.set(requestId, { repoId, promise, timer, finish })
    sendJson(socket, { type: 'project_commands', requestId, repoId })
    return promise
  }

  function requireHandoffSocket(ownerId, deviceId, repoId) {
    const device = deviceForOwner(deviceId, ownerId)
    const socket = sockets.get(device.id)
    if (!device.online || !socket) throw new RunnerHubError('请先连接对应的 Runner。', 409)
    if (!socket.handoffSupported) throw new RunnerHubError('请升级到支持任务交接的 Runner。', 409)
    if (!device.repos.some(repo => repo.id === repoId)) throw new RunnerHubError('设备未登记这个仓库。', 409)
    return socket
  }

  function requestHandoff(ownerId, deviceId, operation) {
    const { repoId, taskId, action, id } = operation
    const socket = requireHandoffSocket(ownerId, deviceId, repoId)
    if (action !== 'prepare') {
      const task = taskForOwner(taskId, ownerId)
      if (task.deviceId !== deviceId || task.repoId !== repoId || !TERMINAL.has(task.status) || !task.worktree) {
        throw new RunnerHubError('只能交接本设备已结束且有工作区的任务。', 409)
      }
    }
    socket.handoffs ??= new Map()
    if (socket.handoffs.size >= 10) throw new RunnerHubError('设备正在处理其他交接，请稍后再试。', 429)
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.handoffs.delete(requestId)
        reject(new RunnerHubError('交接请求超时，请检查 Runner 并重试。', 504))
      }, 90_000).unref()
      socket.handoffs.set(requestId, { id, action, timer, resolve, reject })
      sendJson(socket, { ...operation, type: 'handoff', requestId })
    })
  }

  async function withPublication(ownerId, taskId, revision, publish) {
    const task = taskForOwner(taskId, ownerId)
    if (publishing.has(taskId) || !TERMINAL.has(task.status) || task.lastSeq !== revision.seq || task.updatedAt !== revision.updatedAt) {
      throw new RunnerHubError('任务已变更或正在交接，请刷新后重新确认。', 409)
    }
    publishing.add(taskId)
    try { return await publish() } finally { publishing.delete(taskId) }
  }

  function taskManagedToolIds(ownerId, taskId) {
    return taskForOwner(taskId, ownerId).managedToolIds?.slice()
  }

  function getTask(ownerId, taskId, afterSeq = 0) {
    const task = taskForOwner(taskId, ownerId)
    const parsed = Number(afterSeq)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new RunnerHubError('afterSeq 无效。')
    return { task: cloneTask(task), events: (eventsByTask.get(task.id) || []).filter((event) => event.seq > parsed).map(cloneEvent) }
  }

  function checkDevice(task) {
    const device = deviceForOwner(task.deviceId, task.ownerId)
    if (!device.online) throw new RunnerHubError('设备尚未连接。', 409)
    if (!device.repos.some(repo => repo.id === task.repoId)) throw new RunnerHubError('原仓库已从设备移除。', 409)
    if (task.toolIds?.length && JSON.stringify(selectedToolsFor(device, task.repoId, task.toolIds)) !== task.toolSnapshot) throw new RunnerHubError('任务工具配置已变更，请新建任务。', 409)
  }

  // A hint is enough: only the Hub can atomically claim or withdraw a message.
  // Older Runners simply resume the session after the current result.
  function notifyInput(task) {
    const runId = grants.get(task.id)?.runId
    const first = task.inputs?.[0]
    if (runId && first && !first.images.length && !first.claimed) sendJson(sockets.get(task.deviceId), { type: 'input_pending', taskId: task.id, runId })
  }

  function claimInput(taskId) {
    const task = tasks.get(taskId)
    const batch = []
    let size = 0
    for (const input of task.inputs || []) {
      // Never skip past a screenshot: it needs its own image marker and grant.
      if (input.claimed || input.images.length || size + input.message.length > MAX_MESSAGE) break
      input.claimed = true
      size += input.message.length
      batch.push({ id: input.id, message: input.message })
    }
    return batch
  }

  function withdrawMessage(ownerId, taskId, id) {
    const task = taskForOwner(taskId, ownerId)
    const input = task.inputs?.find(item => item.id === id)
    if (!input || input.claimed) throw new RunnerHubError('消息已开始处理或已撤回。', 409)
    task.inputs.splice(task.inputs.indexOf(input), 1)
    notifyInput(task)
    update(task)
    return { task: cloneTask(task) }
  }

  async function submitMessage(ownerId, taskId, value, images, resolveGateway, queued = false) {
    const task = taskForOwner(taskId, ownerId)
    const prompt = string(value, '消息', MAX_MESSAGE)
    // An upload started while running must never reopen a stopped or failed task.
    if (queued && ['failed', 'cancelled'].includes(task.status)) throw new RunnerHubError('任务已停止或失败，请确认后重新发送。', 409)
    if (TERMINAL.has(task.status)) {
      const cursor = task.lastSeq
      const gateway = await resolveGateway(images)
      try {
        if (cursor !== task.lastSeq) throw new RunnerHubError('任务状态已变更，请重试。', 409)
        return message(ownerId, taskId, prompt, gateway)
      } catch (error) {
        gateway?.managed?.close()
        throw error
      }
    }
    if (task.status === 'stopping') throw new RunnerHubError('任务正在停止，不能追加消息。', 409)
    checkDevice(task)
    if (task.inputs?.length >= MAX_PENDING) throw new RunnerHubError(`最多排队 ${MAX_PENDING} 条消息。`, 429)
    if (images.length) requireGatewayClient(task.deviceId, { images })
    task.inputs ??= []
    task.inputs.push({ id: randomUUID(), message: prompt, images, resolveGateway })
    notifyInput(task)
    update(task)
    return { task: cloneTask(task) }
  }

  // Hold this task's existing device slot across the async authorization check.
  // No Runner command exists during this gap, so stopping must finish locally.
  async function resumeNext(task) {
    const input = task.inputs[0]
    task.preparing = input
    task.status = 'queued'
    task.prompt = input.message
    if (input.images.length) task.imageCount = input.images.length
    else delete task.imageCount
    input.claimed = true
    let gateway
    try {
      gateway = await input.resolveGateway(input.images)
      if (task.preparing !== input) return gateway?.managed?.close()
      task.inputs.shift()
      await startMessage(task, input.message, gateway)
    } catch (error) {
      gateway?.managed?.close()
      if (task.preparing !== input) return
      delete task.inputs
      task.status = 'failed'
      task.error = `排队追问未能启动：${error instanceof RunnerHubError ? error.message : '无法获取任务授权。'}`
      update(task)
    } finally {
      if (task.preparing === input) delete task.preparing
    }
  }

  function message(ownerId, taskId, value, gateway) {
    const task = taskForOwner(taskId, ownerId)
    if (!TERMINAL.has(task.status)) throw new RunnerHubError('任务尚未结束，不能重新启动。', 409)
    requireCapacity(task.deviceId)
    return startMessage(task, string(value, '消息', MAX_MESSAGE), gateway)
  }

  function startMessage(task, prompt, gateway) {
    if (publishing.has(task.id)) throw new RunnerHubError('任务正在提交交接分支，暂不能追问。', 409)
    if (task.handoffId) {
      requireHandoffSocket(task.ownerId, task.deviceId, task.repoId)
      if (!task.worktree) throw new RunnerHubError('交接工作区尚未就绪，禁止从本机 HEAD 重新启动。', 409)
    }
    checkDevice(task)
    if (gateway) requireGatewayClient(task.deviceId, gateway)
    requireManagedSelection(task.deviceId, task.mode, task.managedToolIds, gateway)
    if (task.managedBinding !== gateway?.managed?.binding) throw new RunnerHubError('Managed 服务地址已变更，请新建任务。', 409)
    task.prompt = prompt
    task.status = 'queued'
    delete task.pendingApproval
    delete task.error
    task.updatedAt = new Date(now()).toISOString()
    return runTask(task, gateway)
  }

  function stop(ownerId, taskId) {
    const task = taskForOwner(taskId, ownerId)
    if (TERMINAL.has(task.status)) return { task: cloneTask(task) }
    if (task.status !== 'stopping') {
      delete task.inputs
      if (task.preparing || pendingDispatch.has(task)) {
        pendingDispatch.delete(task)
        revoke(task.id)
        delete task.preparing
        task.status = 'cancelled'
        update(task)
        return { task: cloneTask(task) }
      }
      task.status = 'stopping'
      revoke(task.id)
      delete task.pendingApproval
      update(task)
      enqueue(task.deviceId, { type: 'command', commandId: randomUUID(), action: 'stop', taskId: task.id })
    }
    return { task: cloneTask(task) }
  }

  function approval(ownerId, taskId, requestId, allow) {
    const task = taskForOwner(taskId, ownerId)
    if (task.status !== 'waiting_approval' || task.pendingApproval?.requestId !== requestId) throw new RunnerHubError('审批请求不存在或已过期。', 409)
    if (typeof allow !== 'boolean') throw new RunnerHubError('审批结果无效。')
    if (allow && task.pendingApproval.toolName.startsWith('mcp__runner__managed_')) {
      const managed = grants.get(taskId)?.gateway.managed
      if (!managed?.approve(task.pendingApproval)) throw new RunnerHubError('Managed 工具审批无效或已过期。', 409)
    }
    task.status = 'running'
    delete task.pendingApproval
    update(task)
    enqueue(task.deviceId, { type: 'command', commandId: randomUUID(), action: 'approve', taskId: task.id, requestId, allow })
    return { task: cloneTask(task) }
  }

  function autoApproval(device, task, payload) {
    const { toolName, input, requestId } = payload
    const chrome = toolName.startsWith('mcp__runner__chrome_')
    if (toolName === 'Bash' && (task.mode === 'plan' || !requestId.trim() || typeof input?.command !== 'string'
      || !input.command.trim() || input.run_in_background || input.dangerouslyDisableSandbox)) return false
    if (task.mode !== 'autoEdit' && !chrome) return undefined
    if (!device.online || !['running', 'waiting_approval'].includes(task.status) || task.pendingApproval
      || !device.repos.some(repo => repo.id === task.repoId) || (task.model && !grants.has(task.id)) || !requestId.trim()) return false
    if (toolName === 'Bash') return true
    if (toolName === 'Edit' || toolName === 'Write') return typeof input?.file_path === 'string' && Boolean(input.file_path.trim())
    if (eventsByTask.get(task.id).some(event => event.type === 'approval' && event.payload.requestId === requestId)) return false
    if (toolName.startsWith('mcp__runner__managed_')) return Boolean(grants.get(task.id)?.gateway.managed?.approve(payload))
    // Revalidate the same configuration that was bound at dispatch, including the current socket ACK.
    let selected
    try { selected = selectedToolsFor(device, task.repoId, task.toolIds) }
    catch (error) {
      if (error instanceof RunnerHubError) return false
      throw error
    }
    if (JSON.stringify(selected) !== task.toolSnapshot) return false
    if (chrome) return allowedChromeCall(task.mode, selected.find(item => item.id === 'chrome'), payload)
    const remote = /^mcp__runner__remote_([0-9a-f]{8})_[a-zA-Z0-9_-]{1,36}$/.exec(toolName)
    return Boolean(remote && selected.some(item => item.kind === 'http' && item.id.startsWith(remote[1])
      && item.name === input?.service && item.url === input.destination))
  }

  function receiveEvents(device, taskId, received) {
    const task = tasks.get(taskId)
    if (!task || task.deviceId !== device.id || !Array.isArray(received) || received.length > 100) return { ackSeq: 0, error: '事件无效。' }
    for (const event of received) {
      if (!eventIsValid(event, taskId)) return { ackSeq: task.lastSeq, error: '事件格式无效。' }
      if (event.seq <= task.lastSeq) continue
      if (event.seq !== task.lastSeq + 1) return { ackSeq: task.lastSeq }
      const saved = cloneEvent(event)
      const events = eventsByTask.get(task.id)
      if (event.type === 'input') {
        const { ids } = event.payload
        const matched = ids.every((id, i) => task.inputs?.[i]?.claimed && task.inputs[i].id === id)
        // A stop can discard the entire queue while this acknowledgment is in flight.
        saved.payload = { messages: matched ? task.inputs.slice(0, ids.length).map(item => item.message) : [] }
      }
      if (event.type === 'result') {
        saved.payload.prompt = task.prompt
        saved.payload.imageCount = task.imageCount
      }
      // Reserve space for the decision before issuing any single-use tool grant.
      if (saved.type === 'approval') saved.payload.autoApproved = false
      const eventBytes = Buffer.byteLength(JSON.stringify(saved))
      if (events.length >= MAX_EVENTS || eventBytesByTask.get(task.id) + eventBytes > MAX_EVENT_BYTES) return { ackSeq: task.lastSeq, error: '事件存储已达到上限。' }
      if (saved.type === 'approval') saved.payload.autoApproved = autoApproval(device, task, saved.payload)
      events.push(saved)
      eventBytesByTask.set(task.id, eventBytesByTask.get(task.id) + eventBytes)
      task.lastSeq = event.seq
      task.updatedAt = new Date(now()).toISOString()
      if (event.type === 'status' && !TERMINAL.has(task.status) && ['queued', 'running', 'waiting_approval'].includes(event.payload.status) && task.status !== 'stopping') {
        task.status = task.mode === 'autoEdit' && event.payload.status === 'waiting_approval' ? 'running' : event.payload.status
        if (task.status !== 'waiting_approval') delete task.pendingApproval
      }
      if (event.type === 'approval') {
        if (TERMINAL.has(task.status) || task.status === 'stopping') continue
        const { requestId, toolName, input, autoApproved } = saved.payload
        if (typeof autoApproved === 'boolean') {
          if (!task.pendingApproval) task.status = 'running'
          enqueue(device.id, { type: 'command', commandId: randomUUID(), action: 'approve', taskId, requestId, allow: autoApproved === true })
        } else {
          task.status = 'waiting_approval'
          task.pendingApproval = { requestId, toolName, input }
        }
      }
      if (event.type === 'input' && saved.payload.messages.length) {
        task.inputs.splice(0, saved.payload.messages.length)
        notifyInput(task)
      }
      if (event.type === 'usage') task.usage = { used: event.payload.used, limit: event.payload.limit ?? task.usage?.limit }
      if (event.type === 'worktree') task.worktree = event.payload.path
      if (event.type === 'error') task.error = typeof event.payload.message === 'string' ? event.payload.message : 'Runner 执行失败。'
      if (event.type === 'result') {
        revoke(task.id)
        if (!TERMINAL.has(task.status)) task.status = task.status === 'stopping' ? 'cancelled' : event.payload.status
        delete task.pendingApproval
        clearCommands(task)
        if (typeof event.payload.error === 'string') task.error = event.payload.error
        if (task.status === 'completed' && task.inputs?.length) {
          for (const input of task.inputs) delete input.claimed
          void resumeNext(task)
        } else delete task.inputs
      }
    }
    return { ackSeq: task.lastSeq }
  }

  function effectiveTools(device) {
    return device.tools || [builtinChromeTool()]
  }

  function selectedToolsFor(device, repoId, toolIds) {
    if (toolIds === undefined) return []
    if (!Array.isArray(toolIds) || toolIds.length > MAX_TOOLS || toolIds.some(id => typeof id !== 'string') || new Set(toolIds).size !== toolIds.length) throw new RunnerHubError('工具选择无效。')
    if (!toolIds.length) return []
    const socket = sockets.get(device.id)
    if (!device.toolsSupported || !socket?.toolsSupported || !socket.toolsSynced) throw new RunnerHubError('设备尚未同步工具配置。', 409)
    const tools = effectiveTools(device)
    return toolIds.map(id => {
      const selected = tools.find(item => item.id === id)
      if (!selected || !selected.enabled || (selected.repoIds.length && !selected.repoIds.includes(repoId))) throw new RunnerHubError('所选工具不可用于该仓库。')
      return selected
    })
  }

  function cancelToolTests(socket) {
    for (const pending of socket?.toolTests?.values() || []) {
      clearTimeout(pending.timer)
      pending.reject(new RunnerHubError('工具配置已变更，测试已取消。', 409))
    }
    socket?.toolTests?.clear()
  }

  function syncTools(device, socket) {
    if (!socket?.toolsSupported) return
    cancelToolTests(socket)
    socket.toolsSynced = false
    socket.toolsRevision = randomUUID()
    sendJson(socket, { type: 'tools_sync', revision: socket.toolsRevision, tools: structuredClone(effectiveTools(device)) })
  }

  function stopTasksUsingTool(device, toolId) {
    for (const task of activeTasks(device.id).filter(item => item.toolIds?.includes(toolId))) {
      if (task.status !== 'stopping') clearCommands(task)
      stop(task.ownerId, task.id)
      task.error = '任务工具配置已撤销，已停止任务。'
    }
  }

  function listTools(ownerId, deviceId) {
    const device = deviceForOwner(deviceId, ownerId)
    return { tools: structuredClone(device.tools || [builtinChromeTool()]) }
  }

  function saveTools(device, tools, changedId) {
    if (Buffer.byteLength(JSON.stringify(tools)) > MAX_TOOLS_BYTES) throw new RunnerHubError('工具配置过大。')
    const profile = { tools, updatedAt: timestamp() }
    // Don't change permissions or stop tasks if the durable write fails.
    saveDevice({ ...device, ...profile })
    Object.assign(device, profile)
    if (changedId) stopTasksUsingTool(device, changedId)
    syncTools(device, sockets.get(device.id))
    return { tools: structuredClone(tools) }
  }

  function changeTools(ownerId, deviceId, toolId, value, create = false) {
    const device = deviceForOwner(deviceId, ownerId)
    const tools = [...(device.tools || [builtinChromeTool()])]
    const index = create ? tools.length : tools.findIndex(item => item.id === toolId)
    if (create && tools.length >= MAX_TOOLS) throw new RunnerHubError('每台设备最多配置 8 个远程 MCP。')
    if (!create && (index < 0 || value?.id !== toolId)) throw new RunnerHubError('工具不存在。', 404)
    const previous = tools[index]
    const updated = tool(value, { create })
    if (updated.repoIds.some(id => !device.repos.some(repo => repo.id === id))) throw new RunnerHubError('工具仓库不存在于该设备。')
    if (JSON.stringify(previous) === JSON.stringify(updated)) return { tools: structuredClone(tools) }
    tools[index] = updated
    return saveTools(device, tools, toolId)
  }

  function deleteTool(ownerId, deviceId, toolId) {
    const device = deviceForOwner(deviceId, ownerId)
    if (toolId === 'chrome') throw new RunnerHubError('内置 Chrome 工具不能删除。')
    if (!device.tools?.some(item => item.id === toolId)) throw new RunnerHubError('工具不存在。', 404)
    return saveTools(device, device.tools.filter(item => item.id !== toolId), toolId)
  }

  function testTool(ownerId, deviceId, toolId) {
    const device = deviceForOwner(deviceId, ownerId)
    const socket = sockets.get(device.id)
    const selected = effectiveTools(device).find(item => item.id === toolId)
    if (!selected) throw new RunnerHubError('工具不存在。', 404)
    if (!socket?.toolsSupported || !socket.toolsSynced || !device.online) throw new RunnerHubError('设备未在线或工具配置尚未同步。', 409)
    if (socket.toolTests?.size) throw new RunnerHubError('此设备已有连接测试进行中。', 409)
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.toolTests?.delete(requestId); reject(new RunnerHubError('工具测试超时。', 504)) }, 20_000)
      socket.toolTests ||= new Map()
      socket.toolTests.set(requestId, { resolve, reject, timer, toolId, revision: socket.toolsRevision })
      sendJson(socket, { type: 'tools_test', requestId, toolId, revision: socket.toolsRevision })
    })
  }

  function bindSocket(device, socket) {
    const previous = sockets.get(device.id)
    if (previous && previous !== socket) { unbindSocket(device, previous); try { previous.terminate() } catch {} }
    sockets.set(device.id, socket)
    device.online = false
    if (socket.supportsProfile) {
      sendJson(socket, { type: 'hello', deviceId: device.id, profileSync: true, repoAppend: true })
      return
    }
    reconcileTasks(device, 1, false)
    sendJson(socket, { type: 'hello', deviceId: device.id })
    markOnline(device)
  }

  function markOnline(device) {
    device.online = true
    device.updatedAt = timestamp()
    for (const command of commandsByDevice.get(device.id)?.values() || []) sendCommand(device.id, command)
  }

  function reconcileTasks(device, limit, changed) {
    const retained = []
    for (const task of activeTasks(device.id)) {
      // A local mapping may have changed even when the advertised IDs are identical.
      const invalidRepo = changed || !device.repos.some(repo => repo.id === task.repoId)
      if (!invalidRepo && retained.length < limit) {
        retained.push(task.id)
        continue
      }
      revoke(task.id)
      clearCommands(task)
      delete task.inputs
      delete task.preparing
      delete task.pendingApproval
      task.status = 'failed'
      task.error = invalidRepo ? '设备仓库配置已变更，已停止派发原任务。' : '设备并发上限已降低，已停止派发超出上限的任务。'
      update(task)
    }
    return retained
  }

  function syncProfile(device, socket, message) {
    if (!socket.supportsProfile || message.type !== 'profile') return { error: '请先同步设备信息。' }
    const { maxConcurrency, toolsVersion } = message
    if (toolsVersion !== undefined && toolsVersion !== 1) return { error: '工具协议版本无效。' }
    if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 10)) {
      return { error: '最大并发任务数必须为 1 至 10 的整数。' }
    }
    try {
      const name = string(message.name, '设备名称', 200)
      const repos = validRepos(message.repos)
      if (device.name !== name || JSON.stringify(device.repos) !== JSON.stringify(repos) || (toolsVersion === 1 && !device.toolsSupported)) {
        const profile = { name, repos, updatedAt: timestamp(), ...(toolsVersion === 1 && { toolsSupported: true, tools: device.tools || [builtinChromeTool()] }) }
        saveDevice({ ...device, ...profile })
        Object.assign(device, profile)
      }
    } catch (error) {
      return { error: error.message }
    }
    // Capabilities belong to this authenticated connection, not the stored device.
    socket.maxConcurrency = maxConcurrency
    socket.handoffSupported = message.handoffVersion === 1
    socket.projectCommandsSupported = message.projectCommandsVersion === 1
    socket.toolsSupported = toolsVersion === 1
    socket.managedSupported = message.managedVersion === 1 && socket.supportsGateway === true
    socket.liveInput = message.liveInput === true && socket.supportsGateway === true
    socket.toolsSynced = false
    const activeTaskIds = reconcileTasks(device, maxConcurrency ?? 1, message.changed === true)
    sendJson(socket, { type: 'profile_ack', activeTaskId: activeTaskIds[0] ?? null, ...(maxConcurrency && { activeTaskIds }) })
    if (socket.toolsSupported) syncTools(device, socket)
    markOnline(device)
    return {}
  }

  function cancelHandoffs(socket) {
    for (const pending of socket.handoffs?.values() ?? []) {
      clearTimeout(pending.timer)
      pending.reject(new RunnerHubError('Runner 连接已断开，请重连后重试交接。', 503))
    }
    socket.handoffs?.clear()
  }

  function cancelProjectCommands(socket) {
    for (const pending of socket.projectCommands?.values() ?? []) {
      clearTimeout(pending.timer)
      pending.finish({ commands: [], status: 'offline' })
    }
    socket.projectCommands?.clear()
  }

  function unbindSocket(device, socket) {
    if (sockets.get(device.id) !== socket) return
    sockets.delete(device.id)
    cancelHandoffs(socket)
    cancelToolTests(socket)
    cancelProjectCommands(socket)
    // A tool session is tied to this connection. Never deliver an unacknowledged
    // run or approval to a replacement client, including a pre-MCP Runner.
    for (const task of activeTasks(device.id)) {
      if (!task.toolIds?.length && !task.managedToolIds?.length) continue
      revoke(task.id)
      clearCommands(task)
      delete task.inputs
      delete task.preparing
      delete task.pendingApproval
      task.status = 'cancelled'
      task.error = '工具连接中断，已取消任务。'
      update(task)
    }
    device.online = false
    device.updatedAt = timestamp()
  }

  function receiveSocketMessage(device, socket, message) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return { error: '消息格式无效。' }
    if (sockets.get(device.id) !== socket) return { error: '连接已被替换。' }
    if (!device.online) return syncProfile(device, socket, message)
    if (message.type === 'repos_append' && socket.supportsProfile) {
      const { requestId } = message
      if (typeof requestId !== 'string' || !requestId || requestId.length > 64) return { error: '仓库同步请求无效。' }
      const ack = { type: 'repos_ack', requestId }
      try {
        // Keep every live mapping intact. Retrying the same list after a lost ACK is safe.
        const repos = validRepos(message.repos)
        if (device.repos.some(({ id, name }, i) => repos[i]?.id !== id || repos[i].name !== name)) {
          throw new RunnerHubError('运行中只能添加仓库。')
        }
        if (repos.length > device.repos.length) {
          const profile = { repos, updatedAt: timestamp() }
          saveDevice({ ...device, ...profile })
          Object.assign(device, profile)
        }
      } catch (error) {
        ack.error = error.message
      }
      sendJson(socket, ack)
      return {}
    }
    if (message.type === 'project_commands_result') {
      const pending = socket.projectCommands?.get(message.requestId)
      if (!pending || pending.repoId !== message.repoId) return {}
      socket.projectCommands.delete(message.requestId)
      clearTimeout(pending.timer)
      pending.finish(projectCommandsResult(message))
      return {}
    }
    if (message.type === 'handoff_result') {
      const pending = socket.handoffs?.get(message.requestId)
      if (!pending || pending.id !== message.id || pending.action !== message.action) return {}
      clearTimeout(pending.timer)
      socket.handoffs.delete(message.requestId)
      if (typeof message.error === 'string' && message.error) pending.reject(new RunnerHubError(message.error.slice(0, 300), 409))
      else pending.resolve(message.result)
      return {}
    }
    if (message.type === 'tools_ack') {
      if (Object.keys(message).length !== 2 || typeof message.revision !== 'string') return { error: '工具确认格式无效。' }
      if (message.revision !== socket.toolsRevision || socket.toolsSynced) return {}
      socket.toolsSynced = true
      return {}
    }
    if (message.type === 'tools_result') {
      const keys = Object.keys(message).sort()
      const resultFields = message.names === undefined ? ['error', 'requestId', 'revision', 'toolId', 'type'] : ['names', 'requestId', 'revision', 'toolId', 'type']
      if (JSON.stringify(keys) !== JSON.stringify(resultFields) || typeof message.requestId !== 'string' || typeof message.toolId !== 'string' || typeof message.revision !== 'string') return { error: '工具测试结果无效。' }
      const pending = socket.toolTests?.get(message.requestId)
      // A result can race a new revision or a cancelled test; it is stale, not a protocol fault.
      if (!pending || message.toolId !== pending.toolId || message.revision !== pending.revision) return {}
      socket.toolTests.delete(message.requestId)
      clearTimeout(pending.timer)
      if (Array.isArray(message.names) && message.names.length <= 100 && message.names.every(name => typeof name === 'string' && name.length <= 200)) pending.resolve({ names: message.names })
      else pending.reject(new RunnerHubError(pending.toolId === 'chrome' ? '无法启动内置浏览器，请确认使用的是桌面版 Runner 并重启。' : '连接失败，请检查公网 HTTPS 地址和免认证 MCP 服务。', 502))
      return {}
    }
    if (message.type === 'command_ack') {
      const commands = commandsByDevice.get(device.id)
      if (typeof message.commandId !== 'string') return { error: '命令确认格式无效。' }
      commands?.delete(message.commandId)
      return {}
    }
    if (message.type === 'events') {
      const { taskId, events } = message
      // Retire unknown/expired replay batches only after checking persisted history.
      if (!tasks.has(taskId) && typeof taskId === 'string' && /^[0-9a-f-]{36}$/.test(taskId)
        && Array.isArray(events) && events.length && events.length <= 100
        && events.every((event, i) => eventIsValid(event, taskId) && (!i || event.seq === events[i - 1].seq + 1))) {
        sendJson(socket, { type: 'events_ack', taskId, ackSeq: events.at(-1).seq, discarded: true })
        return {}
      }
      const answer = receiveEvents(device, taskId, events)
      const ack = () => {
        sendJson(socket, { type: 'events_ack', taskId, ackSeq: answer.ackSeq })
        return answer.error ? { error: answer.error } : {}
      }
      const task = tasks.get(taskId)
      // The Runner deletes its local spool on ACK. Failed writes must be retried on replay.
      if (taskStore && task && answer.ackSeq > (savedSeq.get(task) ?? 0)) {
        return persist(task).then(ack, () => ({ error: '无法保存本机任务输出。' }))
      }
      return ack()
    }
    return { error: '不支持的消息类型。' }
  }

  async function close() {
    closed = true
    for (const socket of sockets.values()) { cancelHandoffs(socket); cancelToolTests(socket); cancelProjectCommands(socket); try { socket.terminate() } catch {} }
    for (const task of tasks.values()) delete task.preparing
    for (const taskId of grants.keys()) revoke(taskId)
    sockets.clear()
    pairings.clear()
    devices.clear()
    tasks.clear()
    eventsByTask.clear()
    eventBytesByTask.clear()
    commandsByDevice.clear()
    summaries.clear()
    await Promise.allSettled(writes.values())
    taskStore?.close()
  }

  function acknowledgeHandoff(deviceId, id) {
    sendJson(sockets.get(deviceId), { type: 'handoff_ack', id })
  }

  const api = { projectIcon, listProjectCommands, requestHandoff, withPublication, acknowledgeHandoff, createPairing, pair, authenticate, authorizeModel, listDevices, listTools, changeTools, deleteTool, testTool, removeDevice, listTasks, prepareTask, createTask, dispatchTask, getTask, taskManagedToolIds, message, submitMessage, withdrawMessage, claimInput, stop, approval, bindSocket, unbindSocket, receiveSocketMessage, close }
  if (!taskStore) return api
  return {
    ...api,
    async listTasks(owner) {
      await loadHistory(owner)
      return listTasks(owner)
    },
    async getTask(owner, id, afterSeq) {
      await loadTask(owner, id)
      return getTask(owner, id, afterSeq)
    },
    async taskManagedToolIds(owner, id) {
      await loadTask(owner, id)
      return taskManagedToolIds(owner, id)
    },
    async submitMessage(owner, id, ...args) {
      await loadTask(owner, id)
      return submitMessage(owner, id, ...args)
    },
    async receiveSocketMessage(device, socket, message) {
      if (message?.type === 'events' && typeof message.taskId === 'string' && /^[0-9a-f-]{36}$/.test(message.taskId)) {
        await loadTask(device.ownerId, message.taskId)
      }
      return receiveSocketMessage(device, socket, message)
    },
  }
}
