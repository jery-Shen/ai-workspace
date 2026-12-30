import { randomUUID } from 'node:crypto'
import { session, WebContentsView } from 'electron'
import { chromeTools, validateInput } from './chrome.js'
import type { ToolContent, ToolSession } from './types.js'

const MAX_TEXT_BYTES = 60_000
const MAX_IMAGE_BYTES = 2_000_000

type AxNode = {
  ignored: boolean; backendDOMNodeId?: number; role: { value: string }
  name?: { value: string }; value?: { value: unknown }
  properties?: Array<{ name: string; value: { value: unknown } }>
}

function text(value: string): ToolContent[] {
  return [{ type: 'text', text: value.slice(0, MAX_TEXT_BYTES) }]
}

export function isWebUrl(value: string) {
  const url = URL.parse(value)
  return !!url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
}

export function createPreviewView() {
  const partition = session.fromPartition(`preview-${randomUUID()}`, { cache: false })
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  partition.setPermissionCheckHandler(() => false)
  partition.setDevicePermissionHandler(() => false)
  partition.on('will-download', event => event.preventDefault())
  const view = new WebContentsView({ webPreferences: {
    session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
    disableDialogs: true, navigateOnDragDrop: false, backgroundThrottling: false,
  } })
  const page = view.webContents
  page.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.on('will-navigate', event => { if (!isWebUrl(event.url)) event.preventDefault() })
  page.on('will-redirect', event => { if (event.isMainFrame && !isWebUrl(event.url)) event.preventDefault() })
  const pageClosed = new Promise<void>(resolve => page.once('destroyed', () => resolve()))
  const closed = pageClosed.then(async () => {
    await Promise.allSettled([partition.closeAllConnections(), partition.clearData()])
  })
  return { view, pageClosed, closed }
}

/** The debugger belongs to this view only. Never expose the Runner's other targets over a debugging port. */
export async function openEmbeddedChrome(signal: AbortSignal, show: (view: WebContentsView) => void): Promise<ToolSession> {
  signal.throwIfAborted()
  const { view, pageClosed, closed } = createPreviewView()
  const page = view.webContents
  const cdp = page.debugger
  const messages: string[] = []
  const elements = new Map<string, number>()
  let snapshotId = 0
  let closing = false
  const close = () => {
    if (closing) return closed
    closing = true
    signal.removeEventListener('abort', onAbort)
    page.removeListener('destroyed', onAbort)
    if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false })
    return closed
  }
  const onAbort = () => { void close() }
  signal.addEventListener('abort', onAbort, { once: true })
  page.once('destroyed', onAbort)
  page.once('render-process-gone', onAbort)
  page.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) { elements.clear(); messages.length = 0 }
  })
  page.on('did-navigate', (_event, url) => { if (url !== 'about:blank' && !isWebUrl(url)) onAbort() })
  page.on('console-message', event => {
    if (messages.length === 500) messages.shift()
    messages.push(`[${event.level}] ${event.message.slice(0, 4096)}`)
  })
  const ensureOpen = () => {
    if (closing || signal.aborted || page.isDestroyed() || !cdp.isAttached()) throw new Error('Chrome 会话已关闭。')
    if (page.getURL() !== 'about:blank' && !isWebUrl(page.getURL())) throw new Error('当前页面不是 HTTP 或 HTTPS 网页。')
  }
  const startup = setTimeout(onAbort, 10_000)
  try {
    // A new WebContentsView has no renderer for CDP commands until its first navigation.
    await page.loadURL('about:blank')
    cdp.attach('1.3')
    await cdp.sendCommand('Page.enable')
    await cdp.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true })
    ensureOpen()
    await cdp.sendCommand('Accessibility.getFullAXTree')
  } catch (error) {
    await close()
    throw error
  } finally { clearTimeout(startup) }

  const snapshot = async () => {
    const { nodes }: { nodes: AxNode[] } = await cdp.sendCommand('Accessibility.getFullAXTree')
    elements.clear()
    snapshotId++
    let result = ''
    for (const node of nodes) {
      if (node.ignored || node.role.value === 'InlineTextBox') continue
      const uid = `${page.id}_${snapshotId}_${elements.size}`
      if (node.backendDOMNodeId) elements.set(uid, node.backendDOMNodeId)
      const fields = [node.backendDOMNodeId ? `uid=${uid}` : '', node.role.value, JSON.stringify(node.name?.value ?? '')]
      if (node.value) fields.push(`value=${JSON.stringify(node.value.value)}`)
      for (const property of node.properties ?? []) {
        if (['checked', 'disabled', 'expanded', 'selected', 'required', 'level', 'url'].includes(property.name)) {
          fields.push(`${property.name}=${JSON.stringify(property.value.value)}`)
        }
      }
      result += fields.join(' ') + '\n'
      if (result.length >= MAX_TEXT_BYTES) break
    }
    return text(result)
  }
  const invoke: ToolSession['call'] = async (name, args) => {
    ensureOpen()
    validateInput(name, args)
    switch (name) {
      case 'new_page':
        if (!isWebUrl(args.url as string)) throw new Error('请使用不含账号密码的 HTTP 或 HTTPS 网页地址。')
        show(view)
        await page.loadURL(args.url as string).catch(() => { throw new Error('页面加载失败。') })
        return text(`已打开 ${page.getURL()}`)
      case 'take_snapshot': return snapshot()
      case 'take_screenshot': {
        const { data } = await cdp.sendCommand('Page.captureScreenshot', { format: 'png' })
        if (Buffer.byteLength(data, 'base64') > MAX_IMAGE_BYTES) throw new Error('截图过大。')
        return [{ type: 'image', mimeType: 'image/png', data }]
      }
      case 'list_console_messages': {
        const size = Number(args.pageSize ?? 100)
        const start = ((args.pageIdx as number | undefined) ?? 0) * size
        return text(messages.slice(start, start + size).join('\n') || '没有控制台消息。')
      }
      case 'click':
      case 'fill': {
        const backendNodeId = elements.get(args.uid as string)
        if (!backendNodeId) throw new Error('元素已失效，请重新获取快照。')
        await cdp.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId })
        // Only a fixed element operation is available. The value is data, never script source.
        const { object } = await cdp.sendCommand('DOM.resolveNode', { backendNodeId })
        try {
          const { result, exceptionDetails } = await cdp.sendCommand('Runtime.callFunctionOn', {
            objectId: object.objectId, arguments: [{ value: name }, { value: args.value }],
            functionDeclaration: `function(action, value) {
              if (this.disabled || !this.checkVisibility({ visibilityProperty: true })) return false
              if (action === 'click') {
                this.focus()
                this.click()
                return true
              }
              if (this.readOnly) return false
              if (this instanceof HTMLSelectElement) {
                const option = Array.from(this.options).find(o => o.value === value || o.label === value)
                if (!option || option.disabled) return false
                this.value = option.value
                this.dispatchEvent(new Event('input', { bubbles: true }))
                this.dispatchEvent(new Event('change', { bubbles: true }))
                return true
              }
              if (this instanceof HTMLTextAreaElement || (this instanceof HTMLInputElement &&
                  ['text','email','url','tel','search','password','number'].includes(this.type))) {
                this.focus()
                this.select()
              } else if (this.isContentEditable) {
                this.focus()
                getSelection().selectAllChildren(this)
              } else return false
              return document.activeElement === this && document.execCommand('insertText', false, value)
            }`,
          })
          if (exceptionDetails || result.value !== true) throw new Error('元素不可操作。')
        } finally { await cdp.sendCommand('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}) }
        return text(name === 'click' ? '已点击。' : '已填写。')
      }
      default: throw new Error('未知工具。')
    }
  }
  // Calls in one session share a current page and snapshot. Do not interleave navigations and actions.
  let pending = Promise.resolve()
  const call: ToolSession['call'] = (name, args) => {
    const result = pending.then(async () => {
      const timer = setTimeout(onAbort, 30_000)
      try {
        const content = await invoke(name, args)
        ensureOpen()
        return content
      } finally { clearTimeout(timer) }
    })
    pending = result.then(() => {}, () => {})
    return result
  }
  return { tools: chromeTools, call, close, pageClosed }
}
