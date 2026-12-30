import { RunnerHubError } from './runner-hub.js'
import { authorizedManagedServices } from './runner-managed.js'

const MAX_TARGETS = 20
const MAX_TASKS = 20
const MAX_OFFSET = 1_000
const MAX_TEXT = 6_000
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const STATUSES = new Set(['queued', 'running', 'waiting_approval', 'stopping', 'completed', 'failed', 'cancelled'])

function fail(message, status = 400) {
  throw new RunnerHubError(message, status)
}

function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('查询参数无效。')
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail('查询参数包含不支持的字段。')
  return value
}

function optionalString(value, name, max) {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(`${name}无效。`)
  return value.trim()
}

function optionalInteger(value, name, { min, max, fallback } = {}) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${name}无效。`)
  return value
}

function optionalTime(value, name) {
  if (value === undefined) return
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail(`${name}无效。`)
  return Date.parse(value)
}

export function safeText(value, max = MAX_TEXT, worktree) {
  if (typeof value !== 'string') return ''
  const text = (worktree ? value.replaceAll(worktree, '[工作树]') : value)
    .replace(/data:image\/[\w.+-]+;base64,[a-z0-9+/=]+/gi, '[图片已隐藏]')
    .replace(/\b(bearer\s+)[^\s,;]+/gi, '$1[已隐藏]')
    .replace(/\b((?:[\w-]{1,64}[_-])?(?:token|api[_-]?key|secret|password)["']?\s*[:=]\s*)["']?[^\s,;"']+/gi, '$1[已隐藏]')
    .replace(/\bsk-[\w-]{16,}/g, '[已隐藏]')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function targetFor(task, devices) {
  const device = devices.find(item => item.id === task.deviceId)
  const repo = device?.repos?.find(item => item.id === task.repoId)
  return {
    device: { id: task.deviceId, name: safeText(device?.name ?? '已移除设备', 200) },
    repository: { id: task.repoId, name: safeText(repo?.name ?? '已移除仓库', 200) },
  }
}

function visibleTools(device, repoId) {
  if (!device.toolsSupported || !device.toolsSynced) return []
  return (device.tools ?? []).filter(tool => tool?.enabled && (!tool.repoIds?.length || tool.repoIds.includes(repoId)))
    .slice(0, 9).map(tool => ({ id: tool.id, name: tool.name }))
}

export function turnsFrom(events) {
  const turns = []
  let turn = { text: '', error: '', prompt: undefined, result: undefined }
  const finish = () => {
    const summary = turn.text.trim() ? turn.text : turn.summary
    turns.push({ ...turn, output: summary })
    turn = { text: '', error: '', prompt: undefined, result: undefined }
  }
  for (const event of events) {
    const data = event?.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : {}
    if (event?.type === 'text' && typeof data.text === 'string') turn.text += data.text
    if (event?.type === 'error' && typeof data.message === 'string') turn.error ||= data.message
    if (event?.type !== 'result') continue
    if (typeof data.prompt === 'string') turn.prompt = data.prompt
    if (typeof data.summary === 'string') turn.summary = data.summary
    if (typeof data.error === 'string') turn.error ||= data.error
    if (typeof data.status === 'string') turn.result = data.status
    finish()
  }
  if (turn.text || turn.error || turn.prompt) finish()
  return turns
}

function assertUser(user) {
  if (!user || typeof user.id !== 'string' || !user.id.trim()) fail('登录信息无效。', 401)
  return user.id
}

export const queryTools = [
  {
    name: 'list_targets',
    description: '查询当前用户可用的 Runner 设备和仓库。需要了解某个仓库可用的 Chrome、设备远程 MCP 或已授权 Managed 服务时，传入设备和仓库并设置 includeTools。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        deviceId: { type: 'string', description: '要查看的设备 ID，可选。' },
        repoId: { type: 'string', description: '要查看工具的仓库 ID，需与 deviceId 一起使用。' },
        includeTools: { type: 'boolean', description: '是否返回该目标可用工具，默认否。' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TARGETS, description: '最多返回的设备数，默认 20。' },
      },
    },
  },
  {
    name: 'list_tasks',
    description: '查询当前用户的 Runner 历史任务。可按仓库名称、设备、状态或关键词筛选；默认最近 10 条，单次最多 20 条。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        repoName: { type: 'string', description: '仓库名称关键字，可选。' },
        deviceId: { type: 'string', description: '设备 ID，可选。' },
        status: { type: 'string', enum: [...STATUSES], description: '任务状态，可选。' },
        keyword: { type: 'string', description: '任务说明关键字，可选。' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TASKS, description: '返回数量，默认 10。' },
        offset: { type: 'integer', minimum: 0, maximum: MAX_OFFSET, description: '分页偏移量，默认 0。' },
        updatedAfter: { type: 'string', description: '仅返回此时间（ISO 8601）之后更新的任务，可选。' },
        updatedBefore: { type: 'string', description: '仅返回此时间（ISO 8601）之前更新的任务，可选。' },
      },
    },
  },
  {
    name: 'get_task',
    description: '读取当前用户某个 Runner 任务的状态和输出。可指定 turn（从 1 开始）读取较早一轮；不传则读取最新一轮。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '完整 Runner 任务 ID；外层可在省略时填入当前会话任务。' },
        turn: { type: 'integer', minimum: 1, description: '要读取的轮次，从 1 开始，可选。' },
      },
    },
  },
]

export function createRunnerChatQueries({ hub, user, mcpService } = {}) {
  const ownerId = assertUser(user)
  if (!hub || typeof hub.listDevices !== 'function' || typeof hub.listTasks !== 'function' || typeof hub.getTask !== 'function') fail('Runner 服务不可用。', 503)

  async function list_targets(input = {}) {
    const value = object(input, new Set(['deviceId', 'repoId', 'includeTools', 'limit']))
    const deviceId = optionalString(value.deviceId, '设备 ID', 128)
    const repoId = optionalString(value.repoId, '仓库 ID', 128)
    const limit = optionalInteger(value.limit, '数量', { min: 1, max: MAX_TARGETS, fallback: MAX_TARGETS })
    if (value.includeTools !== undefined && typeof value.includeTools !== 'boolean') fail('是否列出工具无效。')
    if (repoId && !deviceId) fail('查询仓库工具时必须指定设备。')
    const devices = (await hub.listDevices(ownerId))?.devices
    if (!Array.isArray(devices)) fail('无法读取 Runner 设备。', 503)
    const selected = deviceId ? devices.filter(device => device?.id === deviceId) : devices
    if (deviceId && !selected.length) fail('设备不存在。', 404)
    const result = selected.slice(0, limit).map(device => {
      const repos = Array.isArray(device.repos) ? device.repos : []
      const selectedRepos = repoId ? repos.filter(repo => repo?.id === repoId) : repos
      if (repoId && !selectedRepos.length) fail('仓库不存在于该设备。', 404)
      return {
        id: device.id,
        name: safeText(device.name, 200),
        online: device.online === true,
        repositories: selectedRepos.slice(0, 50).map(repo => ({
          id: repo.id,
          name: safeText(repo.name, 200),
          ...(value.includeTools && deviceId && repoId ? { tools: visibleTools(device, repo.id) } : {}),
        })),
      }
    })
    const response = { devices: result, hasMore: selected.length > result.length }
    if (!value.includeTools || !deviceId || !repoId || selected[0]?.managedSupported !== true) return response
    const services = await authorizedManagedServices(mcpService, user)
    response.managedServices = Object.entries(services).filter(([id, service]) => typeof id === 'string' && service?.type === 'http')
      .slice(0, MAX_TARGETS).map(([id]) => ({ id, name: id }))
    return response
  }

  async function list_tasks(input = {}) {
    const value = object(input, new Set(['repoName', 'deviceId', 'status', 'keyword', 'limit', 'offset', 'updatedAfter', 'updatedBefore']))
    const repoName = optionalString(value.repoName, '仓库名称', 200)?.toLocaleLowerCase()
    const deviceId = optionalString(value.deviceId, '设备 ID', 128)
    const keyword = optionalString(value.keyword, '关键词', 200)?.toLocaleLowerCase()
    const updatedAfter = optionalTime(value.updatedAfter, '开始时间')
    const updatedBefore = optionalTime(value.updatedBefore, '结束时间')
    if (updatedAfter !== undefined && updatedBefore !== undefined && updatedAfter > updatedBefore) fail('时间范围无效。')
    if (value.status !== undefined && (typeof value.status !== 'string' || !STATUSES.has(value.status))) fail('任务状态无效。')
    const limit = optionalInteger(value.limit, '数量', { min: 1, max: MAX_TASKS, fallback: 10 })
    const offset = optionalInteger(value.offset, '偏移量', { min: 0, max: MAX_OFFSET, fallback: 0 })
    const [listed, deviceResult] = await Promise.all([hub.listTasks(ownerId), hub.listDevices(ownerId)])
    if (!Array.isArray(listed?.tasks) || !Array.isArray(deviceResult?.devices)) fail('无法读取 Runner 任务。', 503)
    const devices = deviceResult.devices
    const matching = listed.tasks.filter(task => {
      if (!task || typeof task.id !== 'string') return false
      const target = targetFor(task, devices)
      const updatedAt = Date.parse(task.updatedAt)
      return (!deviceId || task.deviceId === deviceId)
        && (!value.status || task.status === value.status)
        && (!repoName || target.repository.name.toLocaleLowerCase().includes(repoName))
        && (!keyword || safeText(task.prompt, 12_000).toLocaleLowerCase().includes(keyword))
        && (updatedAfter === undefined || (!Number.isNaN(updatedAt) && updatedAt >= updatedAfter))
        && (updatedBefore === undefined || (!Number.isNaN(updatedAt) && updatedAt <= updatedBefore))
    }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    const page = matching.slice(offset, offset + limit)
    return {
      tasks: page.map(task => ({
        id: task.id,
        status: task.status,
        mode: task.mode,
        prompt: safeText(task.prompt, 240, task.worktree),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        ...targetFor(task, devices),
      })),
      hasMore: offset + page.length < matching.length,
      ...(offset + page.length < matching.length ? { nextOffset: offset + page.length } : {}),
    }
  }

  async function get_task(input = {}) {
    const value = object(input, new Set(['taskId', 'turn']))
    const taskId = optionalString(value.taskId, '任务 ID', 128)
    if (!taskId) fail('任务 ID不能为空。')
    if (!TASK_ID.test(taskId)) fail('任务 ID无效。')
    const requestedTurn = optionalInteger(value.turn, '轮次', { min: 1, max: 1_000 })
    const [{ task, events }, devicesResult] = await Promise.all([hub.getTask(ownerId, taskId, 0), hub.listDevices(ownerId)])
    if (!task || !Array.isArray(events) || !Array.isArray(devicesResult?.devices)) fail('任务不可用。', 404)
    const turns = turnsFrom(events)
    if (!turns.length) turns.push({ text: '', error: '', output: '', outputTruncated: false })
    if (turns.at(-1).result && !['completed', 'failed', 'cancelled'].includes(task.status)) {
      turns.push({ text: '', error: '', output: '', outputTruncated: false })
    }
    const index = requestedTurn === undefined ? turns.length - 1 : requestedTurn - 1
    if (index < 0 || index >= turns.length) fail('任务轮次不存在。', 404)
    const selected = turns[index]
    const error = safeText(selected.error || (index === turns.length - 1 ? task.error : ''), MAX_TEXT, task.worktree)
    const output = safeText(selected.output, MAX_TEXT, task.worktree)
    return {
      id: task.id,
      status: task.status,
      mode: task.mode,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...targetFor(task, devicesResult.devices),
      prompt: safeText(selected.prompt ?? task.prompt, 2_000, task.worktree),
      turn: index + 1,
      turnCount: turns.length,
      ...(selected.result ? { result: selected.result } : {}),
      ...(output ? { output, outputTruncated: output.length > MAX_TEXT } : {}),
      ...(error ? { error } : {}),
      ...(task.status === 'waiting_approval' ? { approvalRequired: true, approvalHint: '任务正在等待审批，请在本机编码页面处理。' } : {}),
    }
  }

  return { list_targets, list_tasks, get_task }
}
