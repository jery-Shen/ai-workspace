const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('runner', {
  trayLocation: process.platform === 'darwin' ? '菜单栏' : '系统托盘',
  read: () => ipcRenderer.invoke('settings:read'),
  folder: () => ipcRenderer.invoke('settings:folder'),
  projectIcon: directory => ipcRenderer.invoke('settings:icon', directory),
  addRepository: () => ipcRenderer.invoke('settings:addRepository'),
  save: (config, start, code, rebind) => ipcRenderer.invoke('settings:save', config, start, code, rebind),
  stop: () => ipcRenderer.invoke('runner:stop'),
  onStatus: (callback) => ipcRenderer.on('runner:status', (_, status) => callback(status)),
  onPreviews: (callback) => ipcRenderer.on('preview:state', (_, state) => callback(state)),
  preview: (action, id, value) => ipcRenderer.send('preview:action', action, id, value),
})
