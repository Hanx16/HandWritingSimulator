const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('hwApi', {
  about: () => ipcRenderer.invoke('updates:about'),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  probeUpdates: () => ipcRenderer.invoke('updates:probe'),
  installUpdate: line => ipcRenderer.invoke('updates:install',line),
  cancelUpdate: () => ipcRenderer.invoke('updates:cancel'),
  openReleases: () => ipcRenderer.invoke('updates:releases'),
  onUpdateProgress: cb => ipcRenderer.on('updates:progress',(_,data)=>cb(data)),
  winMinimize: () => ipcRenderer.invoke('win:minimize'),
  winToggleMaximize: () => ipcRenderer.invoke('win:toggleMaximize'),
  winIsMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  winClose: () => ipcRenderer.invoke('win:close'),
  onWinMaximized: cb => {
    const handler = (_, isMax) => cb(isMax);
    ipcRenderer.on('win:maximized', handler);
    return () => ipcRenderer.removeListener('win:maximized', handler);
  },

  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  importModelPack: () => ipcRenderer.invoke('profiles:import'),
  copyPrompt: () => ipcRenderer.invoke('md:copyPrompt'),
  pickSvg: () => ipcRenderer.invoke('md:pickSvg'),
  filePath: file => webUtils.getPathForFile(file),
  pickMarkdown: () => ipcRenderer.invoke('md:pick'),
  readMarkdown: filePath => ipcRenderer.invoke('md:read', filePath),
  startRender: opts => ipcRenderer.invoke('render:start', opts),
  cancelRender: () => ipcRenderer.invoke('render:cancel'),
  onRenderEvent: cb => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('render:event', handler);
    return () => ipcRenderer.removeListener('render:event', handler);
  },
  exportFile: opts => ipcRenderer.invoke('export:file', opts),
  openPath: targetPath => ipcRenderer.invoke('shell:openPath', targetPath),

  getCaptureInfo: () => ipcRenderer.invoke('capture:info'),
  startCapture: cfg => ipcRenderer.invoke('capture:start', cfg),
  stopCapture: () => ipcRenderer.invoke('capture:stop'),
  pollCapture: () => ipcRenderer.invoke('capture:poll'),
  rotateCaptureKey: session => ipcRenderer.invoke('capture:rotateKey', session),
  exportCapture: session => ipcRenderer.invoke('capture:export', session),
  onCaptureStopped: cb => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('capture:stopped', handler);
    return () => ipcRenderer.removeListener('capture:stopped', handler);
  },

  checkTrainEnv: () => ipcRenderer.invoke('train:envCheck'),
  setupTrainEnv: opts => ipcRenderer.invoke('train:envSetup', opts),
  pickTrainPython: () => ipcRenderer.invoke('train:pickPython'),
  startTraining: opts => ipcRenderer.invoke('train:start', opts),
  cancelTraining: () => ipcRenderer.invoke('train:cancel'),
  buildFixPrompt: extraError => ipcRenderer.invoke('train:buildFixPrompt', extraError),
  onTrainEvent: cb => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('train:event', handler);
    return () => ipcRenderer.removeListener('train:event', handler);
  },
});
