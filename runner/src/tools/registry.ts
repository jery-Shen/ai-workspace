import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { RunnerTool, RunMode } from '../protocol.js'
import type { ToolSession } from './types.js'
import { remoteEndpoint, openHttp } from './http.js'
import { deferredChrome, type OpenChrome } from './chrome.js'

const common = {
  name: z.string().trim().min(1).max(40), enabled: z.boolean(),
  repoIds: z.array(z.string().min(1).max(128)).max(50),
}
const toolList = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('chrome'), id: z.literal('chrome') }),
  z.strictObject({ ...common, kind: z.literal('http'), id: z.uuid(), url: z.string().max(2048) }),
])).max(9)

export type Selection = { tools: RunnerTool[]; binding?: string }
export type ConnectedTool = { config: RunnerTool; session: ToolSession }
export type OpenTool = (config: RunnerTool, signal: AbortSignal) => Promise<ToolSession>

class DesktopRequired extends Error {}

function toolOpener(browser?: OpenChrome, probe = false): OpenTool {
  return async (config, signal) => {
    signal.throwIfAborted()
    if (config.kind === 'http') return openHttp(config.url, signal)
    if (!browser) throw new DesktopRequired('Chrome DevTools 需要桌面版 Runner。')
    return probe ? browser(signal) : deferredChrome(signal, browser)
  }
}

export class ToolRegistry {
  private revision?: string
  private configs = new Map<string, RunnerTool>()
  private probe?: { controller: AbortController; done: Promise<void> }

  constructor(private readonly open: OpenTool = toolOpener(), private readonly probeOpen: OpenTool = toolOpener()) {}

  static withBrowser(browser: OpenChrome): ToolRegistry {
    return new ToolRegistry(toolOpener(browser), toolOpener(browser, true))
  }

  sync(revision: string, input: RunnerTool[]): void {
    this.disconnect()
    const parsed = toolList.safeParse(input)
    if (!parsed.success || !revision || typeof revision !== 'string') throw new Error('工作台工具配置无效。')
    if (parsed.data.filter(tool => tool.kind === 'http').length > 8) throw new Error('远程 MCP 数量超出限制。')
    const configs = new Map<string, RunnerTool>()
    for (const config of parsed.data) {
      if (config.kind === 'http') remoteEndpoint(config.url)
      if (configs.has(config.id)) throw new Error('工作台工具 ID 重复。')
      configs.set(config.id, config)
    }
    this.configs = configs
    this.revision = revision
  }

  select(ids: string[] = [], repoId: string, mode: RunMode): Selection {
    if (!Array.isArray(ids) || ids.length > 9 || new Set(ids).size !== ids.length) throw new Error('工具选择无效。')
    const tools = ids.map(id => {
      const tool = this.configs.get(id)
      if (!tool?.enabled || (tool.repoIds.length && !tool.repoIds.includes(repoId))) throw new Error('工具未授权或未同步。')
      if (mode !== 'edit' && tool.kind === 'http') throw new Error('只读规划不能使用远程 MCP。')
      return tool
    })
    // Bind follow-ups to the original tool destinations, not just reusable display names.
    const binding = tools.length ? createHash('sha256').update(JSON.stringify(tools)).digest('hex') : undefined
    return { tools, binding }
  }

  async connect(selection: Selection, signal: AbortSignal, browser?: ToolSession): Promise<ConnectedTool[]> {
    const connected: ConnectedTool[] = []
    try {
      for (const config of selection.tools) {
        signal.throwIfAborted()
        const session = config.kind === 'chrome' && browser ? browser : await this.open(config, signal)
        connected.push({ config, session })
      }
      signal.throwIfAborted()
      return connected
    } catch (error) {
      // A borrowed page still belongs to the task if another tool fails to connect.
      await closeTools(connected.filter(item => item.session !== browser))
      if (error instanceof DesktopRequired) throw error
      throw new Error('无法启动选中的工具，请在「工具管理」测试连接。')
    }
  }

  test(revision: string, id: string, report: (result: { names: string[] } | { error: string }) => void): void {
    const tool = this.configs.get(id)
    if (!tool || !this.revision || this.revision !== revision) return report({ error: '工具配置已变化，请稍后重试。' })
    if (this.probe) return report({ error: '此设备已有连接测试进行中。' })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(16_000)])
    const done = this.probeOpen(tool, signal).then(async session => {
      try {
        const names = session.tools.map(item => item.name)
        if (!signal.aborted && names.length) report({ names })
        else if (!controller.signal.aborted) report({ error: '未检测到可用工具。' })
      } finally { await session.close() }
    }, () => {
      if (!controller.signal.aborted) report({ error: tool.kind === 'chrome' ? '无法启动隔离浏览器，请检查 Runner 运行环境。' : '无法连接，请检查公网 HTTPS 地址和免认证 MCP 服务。' })
    }).catch(() => undefined).finally(() => { if (this.probe?.controller === controller) this.probe = undefined })
    this.probe = { controller, done }
  }

  disconnect(): Promise<void> | undefined {
    this.revision = undefined
    this.configs.clear()
    this.probe?.controller.abort()
    return this.probe?.done
  }
}

export async function closeTools(connected: ConnectedTool[]): Promise<void> {
  await Promise.allSettled(connected.map(({ session }) => session.close()))
}
