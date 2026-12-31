'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('webdavLogViewer', {
  getInitData: () => ipcRenderer.invoke('webdav-sync:get-logs'),
  triggerSync: () => ipcRenderer.invoke('webdav-sync:trigger-sync'),
  clearLogs: () => ipcRenderer.invoke('webdav-sync:clear-logs'),
  revealLogFile: () => ipcRenderer.invoke('webdav-sync:reveal-log-file'),
  closeWindow: () => ipcRenderer.invoke('webdav-sync:close-log-window'),
  onLogAppend: (cb) => {
    const handler = (_evt, entry) => cb(entry)
    ipcRenderer.on('webdav-sync:log-append', handler)
    return () => ipcRenderer.removeListener('webdav-sync:log-append', handler)
  },
  onSyncState: (cb) => {
    const handler = (_evt, syncing) => cb(Boolean(syncing))
    ipcRenderer.on('webdav-sync:sync-state', handler)
    return () => ipcRenderer.removeListener('webdav-sync:sync-state', handler)
  }
})
