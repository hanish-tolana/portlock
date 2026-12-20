// The only bridge between the page and the system: a few named calls, nothing else.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set(['status', 'connection', 'service-event', 'prompt-queue']);

contextBridge.exposeInMainWorld('portlock', {
  call: (method, params) => ipcRenderer.invoke('portlock:call', method, params),
  info: () => ipcRenderer.invoke('portlock:info'),
  saveFile: (name, content) => ipcRenderer.invoke('portlock:save-file', { name, content }),
  promptQueue: () => ipcRenderer.invoke('portlock:prompt-queue'),
  promptDone: (id) => ipcRenderer.invoke('portlock:prompt-done', id),
  openMain: () => ipcRenderer.invoke('portlock:open-main'),
  macService: (action) => ipcRenderer.invoke('portlock:mac-service', action),
  winRestartService: () => ipcRenderer.invoke('portlock:win-restart-service'),
  uninstallResult: (ok) => ipcRenderer.invoke('portlock:uninstall-result', ok),
  on: (channel, fn) => {
    if (!CHANNELS.has(channel)) return () => {};
    const handler = (_e, data) => fn(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
