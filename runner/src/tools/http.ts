import { lookup, type LookupAddress, type LookupAllOptions } from 'node:dns'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent } from 'undici'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSession } from './types.js'

export function remoteEndpoint(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.hostname.endsWith('.') || isIP(url.hostname)
    || /(^|\.)(localhost|local)$/.test(url.hostname) || url.username || url.password || /[?#\\]/.test(value)) {
    throw new Error('仅支持无凭据的公网 HTTPS MCP 地址。')
  }
  return url
}

export function publicAddress(address: string): boolean {
  return ipaddr.parse(address).range() === 'unicast'
}

// Check the actual addresses used by the TLS socket. A separate preflight DNS check
// would leave a second lookup (and a rebinding window) in the HTTP client.
export function createDispatcher(resolve: typeof lookup = lookup) {
  return new Agent({
    maxResponseSize: 2 * 1024 * 1024, connections: 2,
    connect: {
      timeout: 8_000,
      lookup(host, options, callback) {
        const lookupOptions: LookupAllOptions = { ...options, all: true }
        resolve(host, lookupOptions, (error: NodeJS.ErrnoException | null, results: LookupAddress[]) => {
          if (error || !results.length || !results.every((result: LookupAddress) => publicAddress(result.address))) {
            callback(error ?? new Error('MCP 地址不可用。'), '', 0)
          } else if (options.all) callback(null, results)
          else callback(null, results[0].address, results[0].family)
        })
      },
    },
  })
}

export async function openHttp(value: string, signal: AbortSignal): Promise<ToolSession> {
  const endpoint = remoteEndpoint(value)
  const agent = createDispatcher()
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      if (new URL(url).href !== endpoint.href) throw new Error('MCP endpoint changed')
      const headers = new Headers(init?.headers)
      headers.set('accept-encoding', 'identity')
      const options = {
        ...init, headers, dispatcher: agent, credentials: 'omit' as const, redirect: 'error' as const,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }
      const response = await fetch(endpoint, options)
      if (response.headers.has('content-encoding') && response.headers.get('content-encoding') !== 'identity') {
        await response.body?.cancel()
        throw new Error('MCP 不支持压缩响应。')
      }
      return response
    },
  })
  const client = new Client({ name: 'ai-workspace-runner', version: '0.5.2' })
  async function close() {
    try {
      if (transport.sessionId && !signal.aborted) await Promise.race([
        transport.terminateSession().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1000).unref()),
      ])
    } finally {
      await agent.destroy()
      await client.close()
    }
  }
  try {
    await client.connect(transport, { signal, timeout: 10_000 })
    // Only forward schemas as data. Don't compile validators from third-party output schemas.
    const { tools, nextCursor } = await client.request({ method: 'tools/list' }, ListToolsResultSchema, { signal, timeout: 10_000 })
    if (!tools.length || tools.length > 40 || nextCursor || JSON.stringify(tools).length > 80_000) throw new Error('工具清单超出限制。')
    const names = new Set<string>()
    return {
      tools: tools.map(({ name, description, inputSchema }) => {
        if (!/^[a-zA-Z0-9_-]{1,36}$/.test(name) || names.has(name)) throw new Error('不支持的 MCP 工具名称。')
        names.add(name)
        return { name, description: description?.slice(0, 800) ?? name, inputSchema }
      }),
      async call(name, args) {
        if (!names.has(name)) throw new Error('未知工具。')
        const result = await client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { signal, timeout: 30_000 })
        if (result.isError) throw new Error('MCP 调用失败。')
        const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        return [{ type: 'text', text: (text || JSON.stringify(result.structuredContent ?? {})).slice(0, 60_000) }]
      },
      close,
    }
  } catch {
    await close()
    throw new Error('远程 MCP 连接失败，请确认 HTTPS 地址及服务是否支持免认证 Streamable HTTP。')
  }
}
