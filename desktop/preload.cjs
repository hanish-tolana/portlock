// The only bridge between the page and the system: a few named calls, nothing else.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set(['status', 'connection', 'service-event', 'prompt-queue']);

contextBridge.exposeInMainWorld('drawgate', {
  call: (method, params) => ipcRenderer.invoke('drawgate:call', method, params),
  info: () => ipcRenderer.invoke('drawgate:info'),
  saveFile: (name, content) => ipcRenderer.invoke('drawgate:save-file', { name, content }),
  promptQueue: () => ipcRenderer.invoke('drawgate:prompt-queue'),
  promptDone: (id) => ipcRenderer.invoke('drawgate:prompt-done', id),
  openMain: () => ipcRenderer.invoke('drawgate:open-main'),
  macService: (action) => ipcRenderer.invoke('drawgate:mac-service', action),
  winRestartService: () => ipcRenderer.invoke('drawgate:win-restart-service'),
  uninstallResult: (ok) => ipcRenderer.invoke('drawgate:uninstall-result', ok),
  on: (channel, fn) => {
    if (!CHANNELS.has(channel)) return () => {};
    const handler = (_e, data) => fn(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
