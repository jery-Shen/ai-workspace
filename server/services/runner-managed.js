import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { RunnerHubError } from './runner-hub.js'
import { RUNNER_SERVER } from './tool-scenarios.js'

export async function authorizedManagedServices(mcpService, user) {
  try {
    const { [RUNNER_SERVER]: reserved, ...services } = await mcpService?.getConfig(user) ?? {}
    return services
  } catch {
    throw new RunnerHubError('无法读取 Managed MCP 授权，请稍后重试。', 503)
  }
}

// A Managed grant lives only for this run. Neither the task nor the Runner gets the
// authenticated URLs. A follow-up may rotate credentials but not destinations.
export async function createManagedGrant(mcpService, user, ids = []) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) throw new RunnerHubError('Managed 工具选择无效。')
  if (!ids.length) return
  const authorized = await authorizedManagedServices(mcpService, user)
  const endpoints = ids.map(id => {
    if (!Object.hasOwn(authorized, id) || authorized[id].type !== 'http') throw new RunnerHubError('所选 Managed 服务未授权或已失效。', 403)
    return new URL(authorized[id].url)
  })
  const destinations = endpoints.map(endpoint => {
    const url = new URL(endpoint)
    url.searchParams.delete('token')
    return url.href
  })
  const binding = createHash('sha256').update(JSON.stringify(destinations)).digest('hex')
  const clients = []
  const methods = new Map()
  const approved = new Map()
  let discovery
  let ready = false

  // Never return an upstream error or an echoed credential to the Runner.
  function publicData(value) {
    const json = JSON.stringify(value)
    for (const endpoint of endpoints) {
      const token = endpoint.searchParams.get('token')
      if (token && (json.includes(token) || json.includes(encodeURIComponent(token)))) throw new Error('Unexpected Managed credential')
    }
    return value
  }

  async function discover(endpoint, index, signal) {
    signal.throwIfAborted()
    const client = new Client({ name: 'ai-workspace-runner', version: '1' })
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: (url, init) => fetch(url, { ...init, redirect: 'error', credentials: 'omit' }),
    })
    clients.push(client)
    await client.connect(transport, { signal, timeout: 10_000 })
    const tools = []
    const cursors = new Set()
    let cursor
    do {
      const page = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema, { signal, timeout: 10_000 })
      for (const { name, description, inputSchema } of page.tools) {
        const alias = /^[a-zA-Z0-9_-]{1,40}$/.test(name) ? name : `method_${tools.length}`
        const key = `mcp__runner__managed_${index}_${alias}`
        if (methods.has(key)) throw new Error('Duplicate Managed tool')
        methods.set(key, { client, name, service: ids[index] })
        tools.push({ name: alias, description: `${name}: ${description ?? ''}`.slice(0, 800), inputSchema })
      }
      cursor = page.nextCursor
      if (cursors.has(cursor) || Buffer.byteLength(JSON.stringify(tools)) > 512 * 1024) throw new Error('Invalid Managed catalog')
      cursors.add(cursor)
    } while (cursor)
    if (!tools.length) throw new Error('Empty Managed catalog')
    return publicData({ id: ids[index], tools })
  }

  function close() {
    ready = false
    for (const client of clients.splice(0)) void client.close().catch(() => {})
  }

  return {
    ids, binding,
    list(signal) {
      discovery ??= Promise.all(endpoints.map((endpoint, index) => discover(endpoint, index, signal))).then(services => {
        signal.throwIfAborted()
        ready = true
        return services
      }).catch(error => { close(); throw error })
      return discovery
    },
    approve({ requestId, toolName, input }) {
      const method = methods.get(toolName)
      const args = input?.arguments
      if (!ready || !method || input?.service !== method.service || input.destination !== 'Managed MCP' || !args || typeof args !== 'object'
        || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 12_000 || !requestId.trim() || approved.has(requestId)) return false
      approved.set(requestId, { method, args: structuredClone(args) })
      return true
    },
    async call(requestId, signal) {
      const entry = approved.get(requestId)
      if (!ready || !entry) throw new RunnerHubError('Managed 调用未获批准或已执行。', 403)
      // Consume before the first await. The caller cannot substitute a method or arguments.
      approved.delete(requestId)
      const { method, args } = entry
      const result = await method.client.request({ method: 'tools/call', params: { name: method.name, arguments: args } }, CallToolResultSchema, { signal, timeout: 30_000 })
      if (result.isError) throw new Error('Managed call failed')
      const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n') || JSON.stringify(result.structuredContent ?? {})
      return publicData([{ type: 'text', text: text.slice(0, 60_000) }])
    },
    close,
  }
}
