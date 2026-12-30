import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RunnerConfig } from './protocol.js'
import { startRunner, type RunnerStatus } from './runtime.js'
import { previewTools } from './preview.js'
import { projectIcon } from './project-icon.js'
import { loadConfig, pairedDevice, pairDevice, readSettings, saveSettings } from './setup.js'

app.setName('AI Workspace Runner')
const flag = process.argv.indexOf('--config')
const file = app.isPackaged
  ? path.join(app.getPath('userData'), 'runner.config.json')
  : path.resolve(flag < 0 ? 'runner.config.json' : process.argv[flag + 1])
const ui = fileURLToPath(new URL('../desktop/', import.meta.url))

function createTray(showWindow: () => void) {
  const pixels = Buffer.alloc(32 * 32 * 4)
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const prompt = Math.abs(x - 14 + Math.abs(y - 15)) < 2 && x >= 5
      const cursor = x >= 16 && x <= 25 && y >= 21 && y <= 23
      if (prompt || cursor) pixels.writeUInt32BE(0xffffffff, (y * 32 + x) * 4)
    }
  }
  const icon = nativeImage.createFromBitmap(pixels, { width: 32, height: 32 })
  const size = process.platform === 'darwin' ? 18 : 16
  const image = icon.resize({ width: size })
  image.addRepresentation({ scaleFactor: 2, buffer: icon.resize({ width: size * 2 }).toPNG() })
  if (process.platform === 'darwin') image.setTemplateImage(true)
  const tray = new Tray(image)
  const labels: Record<RunnerStatus, string> = {
    connecting: '连接中', connected: '已连接', reconnecting: '重新连接中', invalid: '配对失效',
    unsupported: '需要升级', failed: '启动异常', stopped: '已停止',
  }
  const update = (state?: RunnerStatus) => {
    const title = `${app.getName()} · ${state ? labels[state] : '未启动'}`
    tray.setToolTip(title)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: title, enabled: false },
      { type: 'separator' },
      { label: '显示主窗口', click: showWindow },
      { label: '退出AI Workspace Runner', click: () => app.quit() },
    ]))
  }
  update()
  if (process.platform === 'win32') tray.on('click', showWindow)
  app.once('will-quit', () => tray.destroy())
  return update
}

async function openSettings() {
  let config = await readSettings(file)
  let state: RunnerStatus | undefined
  let paired = false
  let startupError: string | undefined
  const window = new BrowserWindow({
    title: 'Runner 设置', width: 810, height: 810, minWidth: 640, minHeight: 600,
    backgroundColor: '#f5f7fa', autoHideMenuBar: true,
    webPreferences: { preload: path.join(ui, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  const tools = previewTools(window)
  let runtime: Awaited<ReturnType<typeof startRunner>> | undefined
  let selectedFolder: string | undefined
  let busy = false
  let closing = false
  const showWindow = () => {
    if (closing || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  app.on('activate', showWindow)
  app.on('second-instance', showWindow)
  const updateTray = createTray(showWindow)
  const handle = (name: string, action: (...args: any[]) => Promise<unknown>) => {
    ipcMain.handle(name, async (event, ...args) => {
      if (event.senderFrame !== window.webContents.mainFrame || closing || busy) return { error: '请等待当前操作完成。' }
      busy = true
      try { return { value: await action(...args) } } catch (error) {
        return { error: error instanceof Error ? error.message : '操作失败，请检查配置。' }
      } finally { busy = false }
    })
  }
  handle('settings:read', async () => ({ config, file, state, paired, startupError }))
  ipcMain.handle('settings:icon', (event, directory: string) => {
    if (closing || event.senderFrame !== window.webContents.mainFrame || !directory) return
    if (directory === selectedFolder || config.repos.some(repo => repo.path === directory)) {
      return projectIcon(path.resolve(path.dirname(file), directory))
    }
  })
  handle('settings:folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
    if (!canceled) selectedFolder = filePaths[0]
    return canceled ? null : { path: filePaths[0], name: path.basename(filePaths[0]) }
  })
  handle('settings:addRepository', async () => {
    const active = runtime
    if (!active || state !== 'connected') throw new Error('请等待 Runner 连接工作台后再添加仓库。')
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '选择 Git 仓库根目录', buttonLabel: '添加并同步', properties: ['openDirectory'],
    })
    if (canceled) return null
    return active.addRepository(file, filePaths[0])
  })
  const launch = async (nextConfig: RunnerConfig, nextDataDir: string) => {
    if (runtime) return
    runtime = await startRunner(nextConfig, nextDataDir, (status) => {
      state = status
      updateTray(status)
      if (status === 'invalid') paired = false
      if (['failed', 'invalid', 'unsupported', 'stopped'].includes(status)) runtime = undefined
      if (!window.isDestroyed()) window.webContents.send('runner:status', status)
    }, tools)
  }
  handle('settings:save', async (input: RunnerConfig, start: boolean, code: string, rebind = false) => {
    if (runtime) throw new Error('请先停止 Runner 再修改设置。')
    const saved = await saveSettings(file, input)
    config = saved.config
    startupError = undefined
    const { dataDir } = saved
    paired = state !== 'invalid' && Boolean(await pairedDevice(config, dataDir))
    if (!start || (!paired && !code)) return { config, paired }
    if (rebind || code) {
      if (!code) throw new Error('尚未配对，请使用网站生成的新配对码。')
      await pairDevice(config, dataDir, code)
      paired = true
    }
    await launch(config, dataDir)
    return { config, paired }
  })
  handle('runner:stop', async () => runtime?.stop())
  window.on('close', (event) => {
    if (closing) return
    event.preventDefault()
    window.hide()
  })
  // Only an explicit quit (tray, application menu or Cmd+Q) stops the Runner.
  app.on('before-quit', (event) => {
    if (busy || (closing && runtime)) return event.preventDefault()
    if (!runtime) {
      closing = true
      return
    }
    event.preventDefault()
    const choice = dialog.showMessageBoxSync({
      type: 'question', message: '退出会断开工作台并停止所有正在执行的任务。',
      buttons: ['保持运行', '停止并退出'], defaultId: 0, cancelId: 0,
    })
    if (choice === 1) {
      closing = true
      void runtime.stop().finally(() => app.quit())
    }
  })
  // Resolve pairing once before the renderer reads state. Reloading the page must
  // never start a second client or undo a manual stop.
  if (config.hubUrl) {
    busy = true
    try {
      const saved = await loadConfig(file)
      config = saved.config
      paired = Boolean(await pairedDevice(config, saved.dataDir))
      if (paired) await launch(config, saved.dataDir)
    } catch (error) {
      startupError = error instanceof Error ? error.message : '自动启动失败，请检查设置。'
    } finally { busy = false }
  }
  await window.loadFile(path.join(ui, 'settings.html'))
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('window-all-closed', () => app.quit())
  app.whenReady().then(openSettings).catch((error) => {
    dialog.showErrorBox('无法打开 Runner 设置', `${error.message}\n${file}`)
    app.exit(1)
  })
}
