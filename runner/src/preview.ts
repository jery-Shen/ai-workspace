import type { BrowserWindow, WebContentsView } from 'electron'
import { createPreviewView, isWebUrl, openEmbeddedChrome } from './tools/embedded-chrome.js'
import { ToolRegistry } from './tools/registry.js'

type Tab = { view: WebContentsView; task: boolean }

export function previewTools(window: BrowserWindow) {
  const tabs = new Map<number, Tab>()
  let active = 0
  let last = 0
  const layout = () => {
    const [width, height] = window.getContentSize()
    const header = Math.round(84 * window.webContents.getZoomFactor()) // tab strip + toolbar
    for (const [id, { view }] of tabs) {
      view.setBounds({ x: 0, y: header, width, height: Math.max(1, height - header) })
      const url = view.webContents.getURL()
      view.setVisible(id === active && !!url && url !== 'about:blank')
    }
  }
  const update = () => {
    if (window.isDestroyed()) return
    layout()
    const previews = []
    for (const [id, { view, task }] of tabs) {
      const page = view.webContents
      const url = page.getURL() === 'about:blank' ? '' : page.getURL()
      const history = page.navigationHistory
      previews.push({
        id, task, url, title: page.getTitle() || URL.parse(url)?.host || (task ? '加载中…' : '新标签页'),
        back: history.canGoBack() && history.getEntryAtIndex(history.getActiveIndex() - 1).url !== 'about:blank',
        forward: history.canGoForward(),
      })
    }
    window.webContents.send('preview:state', { active, previews, count: tabs.size })
  }
  const select = (id: number) => {
    active = id
    if (id) last = id
    update()
  }
  const remove = (id: number) => {
    const remaining = [...tabs.keys()]
    const next = remaining.find(key => key > id) ?? remaining.at(-1) ?? 0
    if (last === id) last = next
    select(active === id ? next : active)
  }
  const add = (view: WebContentsView, task: boolean) => {
    const page = view.webContents
    const id = page.id
    if (tabs.has(id)) return
    const first = !tabs.size
    tabs.set(id, { view, task })
    window.contentView.addChildView(view)
    page.on('did-navigate', update)
    page.on('did-navigate-in-page', update)
    page.on('page-title-updated', update)
    page.on('did-stop-loading', update)
    page.once('destroyed', () => {
      tabs.delete(id)
      if (!window.isDestroyed()) window.contentView.removeChildView(view)
      remove(id)
    })
    select(first || !task ? id : active)
  }
  window.on('resize', layout)
  window.webContents.on('did-finish-load', update)
  window.once('closed', () => {
    for (const { view } of tabs.values()) if (!view.webContents.isDestroyed()) view.webContents.close()
  })
  window.webContents.ipc.on('preview:action', (event, action, id, value) => {
    if (event.senderFrame !== window.webContents.mainFrame) return
    if (action === 'settings') return select(0)
    if (action === 'open' && tabs.size) return select(last || tabs.keys().next().value!)
    if (action === 'new' || action === 'open') return add(createPreviewView().view, false)
    const tab = tabs.get(id)
    if (!tab) return
    const page = tab.view.webContents
    if (action === 'select') return select(id)
    if (action === 'close') return page.close({ waitForBeforeUnload: false })
    if (active !== id) return
    const history = page.navigationHistory
    if (action === 'back' && history.canGoBack()) history.goBack()
    if (action === 'forward' && history.canGoForward()) history.goForward()
    if (action === 'reload' && page.getURL()) page.reload()
    if (action === 'navigate' && typeof value === 'string' && isWebUrl(value)) {
      void page.loadURL(value).catch(update)
    }
  })
  return ToolRegistry.withBrowser(signal => openEmbeddedChrome(signal, view => add(view, true)))
}
