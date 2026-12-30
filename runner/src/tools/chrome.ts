import { z } from 'zod'
import type { ToolSession } from './types.js'

export type OpenChrome = (signal: AbortSignal) => Promise<ToolSession>

const uid = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const methods = {
  new_page: ['打开 HTTP 或 HTTPS 网页，会替换当前任务页面。追问时先用 take_snapshot 查看保留的页面，不必重新打开。', z.strictObject({ url: z.string().max(2048) })],
  take_snapshot: ['返回当前页面的无障碍文本快照。', z.strictObject({})],
  take_screenshot: ['返回当前视口的 PNG 截图，不会写入磁盘。', z.strictObject({})],
  click: ['点击最新页面快照中的元素。', z.strictObject({ uid })],
  fill: ['填写最新页面快照中的单个输入元素。', z.strictObject({ uid, value: z.string().max(10_000) })],
  list_console_messages: ['列出当前页面有限数量的控制台消息。', z.strictObject({
    pageSize: z.int().min(1).max(100).optional(), pageIdx: z.int().min(0).max(1000).optional(),
  })],
} as const

export const chromeTools = Object.entries(methods).map(([name, [description, schema]]) => ({
  name, description, inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
}))

export function validateInput(name: string, input: Record<string, unknown>) {
  if (!Object.hasOwn(methods, name)) throw new Error('未知工具。')
  const parsed = methods[name as keyof typeof methods][1].safeParse(input)
  if (!parsed.success) throw new Error('工具参数无效或包含未允许的字段。')
}

/** Defers browser startup until the first approved browser method is invoked. */
export function deferredChrome(signal: AbortSignal, opener: OpenChrome): ToolSession {
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  let started: Promise<ToolSession> | undefined
  let pageClosed: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const reset = () => { started = undefined; pageClosed = undefined }
  const launch = async () => {
    const session = await opener(combined)
    pageClosed = session.pageClosed
    void pageClosed?.then(reset)
    return session
  }
  const ensureOpen = () => {
    if (combined.aborted) throw new Error('Chrome 会话已关闭。')
  }
  return {
    tools: chromeTools,
    get pageClosed() { return pageClosed },
    call: async (name, input) => {
      ensureOpen()
      const opened = await (started ??= launch().catch(error => { reset(); throw error }))
      ensureOpen()
      return opened.call(name, input)
    },
    close: () => {
      if (closing) return closing
      const pending = started
      controller.abort()
      return closing = pending?.then(value => value.close(), () => undefined) ?? Promise.resolve()
    },
  }
}
