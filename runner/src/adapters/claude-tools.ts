import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import type { ConnectedTool } from '../tools/registry.js'
import type { ClaudeRun } from './claude.js'

const readOnly = new Set(['new_page', 'take_snapshot', 'take_screenshot', 'list_console_messages'])
const MANAGED_TIMEOUT_MS = 40_000
type ManagedToolContent = { type: string; [key: string]: unknown }

type ManagedInputSchema = { type: 'object'; properties?: Record<string, object>; required?: string[]; [key: string]: unknown }
export type ManagedService = {
  id: string
  tools: Array<{ name: string; description: string; inputSchema: ManagedInputSchema }>
}

function managedUrl(baseUrl: string, operation: 'list' | 'call'): string {
  const url = new URL(baseUrl)
  url.pathname = `${url.pathname.replace(/\/$/, '')}/managed/${operation}`
  url.search = ''
  url.hash = ''
  return url.href
}

async function managedRequest<T>(run: ClaudeRun, operation: 'list' | 'call', body: Record<string, unknown>, signal: AbortSignal): Promise<T> {
  if (!run.gateway) throw new Error('Managed MCP requires a task gateway authorization.')
  const response = await fetch(managedUrl(run.gateway.baseUrl, operation), {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([run.signal, signal, AbortSignal.timeout(MANAGED_TIMEOUT_MS)]),
    headers: { Authorization: `Bearer ${run.gateway.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`Managed MCP request failed (HTTP ${response.status}).`)
  return await response.json() as T
}

export async function resolveManagedServices(run: ClaudeRun, managedToolIds: string[] | undefined, signal: AbortSignal): Promise<ManagedService[]> {
  if (!managedToolIds?.length) return []
  if (run.mode !== 'edit') throw new Error('Managed MCP is available only in edit mode.')
  if (!run.gateway) throw new Error('Managed MCP requires a task gateway authorization.')
  if (new Set(managedToolIds).size !== managedToolIds.length || managedToolIds.some(id => typeof id !== 'string' || !id)) throw new Error('Managed MCP selection is invalid.')
  const body = await managedRequest<{ services?: unknown }>(run, 'list', {}, signal)
  if (!Array.isArray(body.services) || body.services.length !== managedToolIds.length) throw new Error('Managed MCP service list does not match the task authorization.')
  const services = body.services as ManagedService[]
  for (let index = 0; index < services.length; index++) {
    const service = services[index]
    if (!service || service.id !== managedToolIds[index] || !Array.isArray(service.tools)) throw new Error('Managed MCP service list does not match the task authorization.')
    for (const tool of service.tools) {
      if (!tool || !/^[A-Za-z0-9_-]{1,40}$/.test(tool.name) || typeof tool.description !== 'string'
        || !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new Error('Managed MCP tool metadata is invalid.')
    }
  }
  return services
}

// The Hub has one visible pending approval per task. Serialize requests from the
// same model turn, including mixed file and MCP calls, without blocking other tasks.
export function taskApprovals(run: ClaudeRun) {
  let pending = Promise.resolve()
  return (requestId: string, toolName: string, input: Record<string, unknown>, signal: AbortSignal) => {
    const decision = pending.then(async () => {
      if (signal.aborted || run.signal.aborted) return false
      run.onEvent({ type: 'status', payload: { status: 'waiting_approval' } })
      run.onEvent({ type: 'approval', payload: { requestId, toolName, input } })
      const allowed = await run.waitForApproval(requestId, signal)
      run.onEvent({ type: 'status', payload: { status: 'running' } })
      return allowed && !signal.aborted && !run.signal.aborted
    })
    pending = decision.then(() => undefined, () => undefined)
    return decision
  }
}

export function taskMcp(run: ClaudeRun, approve: ReturnType<typeof taskApprovals>, managedServices: ManagedService[] = []) {
  const methods = new Map<string, { service: string; destination?: string; local?: { session: ConnectedTool['session']; method: string } }>()
  const tools: Tool[] = []
  for (const source of run.tools ?? []) {
    const { config, session } = source
    const prefix = config.kind === 'chrome' ? 'chrome' : `remote_${config.id.slice(0, 8)}`
    for (const entry of session.tools) {
      if (run.mode === 'plan' && (config.kind !== 'chrome' || !readOnly.has(entry.name))) continue
      const name = `${prefix}_${entry.name}`
      if (methods.has(name) || entry.inputSchema.type !== 'object') throw new Error('工具名称重复或参数格式不受支持。')
      methods.set(name, { service: config.name, destination: config.kind === 'http' ? config.url : undefined, local: { session, method: entry.name } })
      tools.push({
        name, description: `${config.name}: ${entry.description}`,
        inputSchema: { ...entry.inputSchema, type: 'object' }, _meta: { 'anthropic/alwaysLoad': true },
      })
    }
  }
  for (const [index, service] of managedServices.entries()) {
    for (const entry of service.tools) {
      const name = `managed_${index}_${entry.name}`
      if (methods.has(name)) throw new Error('Managed MCP tool name conflicts with another task tool.')
      methods.set(name, { service: service.id, destination: 'Managed MCP' })
      tools.push({ name, description: `${service.id}: ${entry.description}`, inputSchema: entry.inputSchema, _meta: { 'anthropic/alwaysLoad': true } })
    }
  }
  const names = new Set(tools.map(tool => `mcp__runner__${tool.name}`))
  const servers: Record<string, McpSdkServerConfigWithInstance> = {}
  if (!tools.length) return { servers, names, prompt: '' }
  const targets = (run.tools ?? []).flatMap(({ config }) => config.kind === 'http' ? [config.url] : [])
  const prompt = [
    targets.length ? `Authorized remote MCP endpoints: ${JSON.stringify(targets)}.` : '',
    `Use only these MCP tools, directly under the Hub's task approval policy: ${[...names].join(', ')}`,
  ].filter(Boolean).join(' ')

  // Only this in-process proxy is visible to the SDK. It cannot start arbitrary servers,
  // call unlisted tools or bypass a browser decision using an SDK permission setting.
  const instance = new McpServer({ name: 'runner', version: '1' })
  instance.server.registerCapabilities({ tools: {} })
  instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  instance.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const target = methods.get(params.name)
    const input = params.arguments ?? {}
    const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
    if (!target || Buffer.byteLength(JSON.stringify(input)) > 12_000) return fail('工具不可用或参数过大。')
    const signal = AbortSignal.any([run.signal, extra.signal])
    const requestId = randomUUID()
    const { service, destination, local } = target
    const allowed = await approve(requestId, `mcp__runner__${params.name}`, { service, destination, arguments: input }, signal)
    if (!allowed || signal.aborted) return fail('工具调用未获批准。')
    try {
      const content = local ? await local.session.call(local.method, input)
        : (await managedRequest<{ content: ManagedToolContent[] }>(run, 'call', { requestId }, signal)).content
      if (!Array.isArray(content)) return fail('工具返回格式无效。')
      return signal.aborted ? fail('任务已停止。') : { content }
    } catch { return fail('工具调用失败，请检查参数、网络或工具连接。') }
  })
  servers.runner = { type: 'sdk', name: 'runner', instance }
  return { servers, names, prompt }
}
