// What the page may ask of the main process (main.js): files, runs, and the start.
// The channels of the plugins (a kind of IDE that has more than the core) are not named here: main.js opens them for
// a window by listing them in its command line (--sofia-plugin-ipc=a:b,c:d), and the page asks for them through
// sofia.plugin.invoke(channel, ...args), which lets only the listed ones through.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const PLUGIN_IPC_ARG = '--sofia-plugin-ipc=';
const pluginChannels = new Set(
  (process.argv.find((a) => a.startsWith(PLUGIN_IPC_ARG)) || '').slice(PLUGIN_IPC_ARG.length).split(',').filter(Boolean));

contextBridge.exposeInMainWorld('sofia', {
  start: () => ipcRenderer.invoke('ide:start'),
  ready: (timings) => ipcRenderer.send('ide:ready', timings || {}),
  pickFolder: (title) => ipcRenderer.invoke('folder:pick', title),
  folderOpened: (dir) => ipcRenderer.invoke('folder:opened', dir),
  recentFolders: (change) => ipcRenderer.invoke('folder:recent', change),
  saveLayout: (sizes) => ipcRenderer.invoke('layout:save', sizes),
  saveFontSize: (size) => ipcRenderer.invoke('editor:fontSize', size),
  saveMinimap: (on) => ipcRenderer.invoke('editor:minimap', on),
  saveToolbarOrder: (order) => ipcRenderer.invoke('toolbar:order', order),
  list: (dir) => ipcRenderer.invoke('fs:list', dir),
  read: (file) => ipcRenderer.invoke('fs:read', file),
  readImage: (file) => ipcRenderer.invoke('fs:readImage', file),
  write: (file, text, bom) => ipcRenderer.invoke('fs:write', file, text, bom),
  createFile: (dir, name) => ipcRenderer.invoke('fs:create', dir, name),
  movePath: (root, from, toDir) => ipcRenderer.invoke('fs:move', root, from, toDir),
  renamePath: (root, from, newName) => ipcRenderer.invoke('fs:rename', root, from, newName),
  createProject: (parentDir, name, template) => ipcRenderer.invoke('project:create', parentDir, name, template),
  listExamples: () => ipcRenderer.invoke('examples:list'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  aiSend: (req) => ipcRenderer.invoke('ai:send', req),
  aiStop: () => ipcRenderer.invoke('ai:stop'),
  aiOpen: (on) => ipcRenderer.invoke('ai:open', on),
  aiProvider: (provider) => ipcRenderer.invoke('ai:provider', provider),
  aiModel: (provider, model) => ipcRenderer.invoke('ai:model', { provider, model }),
  aiEffort: (effort) => ipcRenderer.invoke('ai:effort', effort),
  aiModels: (opts) => ipcRenderer.invoke('ai:models', opts || {}),
  onAiEvent: (f) => ipcRenderer.on('ai:event', (e, d) => f(d)),
  copyLib: (projectDir, name, overwrite) => ipcRenderer.invoke('lib:copy', projectDir, name, !!overwrite),
  listLibs: (projectDir) => ipcRenderer.invoke('lib:list', projectDir),
  // the plugin packages of the Host view: what there is, install and remove (they act at the next start), start again
  packages: {
    list: () => ipcRenderer.invoke('packages:list'),
    install: (id) => ipcRenderer.invoke('packages:install', id),
    uninstall: (id) => ipcRenderer.invoke('packages:uninstall', id),
    restart: () => ipcRenderer.invoke('packages:restart'),
    // the hosts of the repository of hosts (its catalog.json on GitHub), and downloading one of them (the IDE asks first)
    remote: (opts) => ipcRenderer.invoke('packages:remote', opts),
    download: (id) => ipcRenderer.invoke('packages:download', id),
  },
  toggleDevTools: () => ipcRenderer.invoke('win:devtools'),
  closeWindow: () => ipcRenderer.invoke('win:close'),
  run: (req) => ipcRenderer.invoke('run:start', req),
  stop: () => ipcRenderer.invoke('run:stop'),
  input: (line) => ipcRenderer.invoke('run:input', line),
  eof: () => ipcRenderer.invoke('run:eof'),
  onBegin: (f) => ipcRenderer.on('run:begin', (e, d) => f(d)),
  onOutput: (f) => ipcRenderer.on('run:output', (e, d) => f(d)),
  onEnd: (f) => ipcRenderer.on('run:end', (e, d) => f(d)),
  plugin: {
    channels: [...pluginChannels],
    invoke: (channel, ...args) => (pluginChannels.has(channel)
      ? ipcRenderer.invoke(channel, ...args)
      : Promise.reject(new Error(`the plugin channel is not open: ${channel}`))),
  },
});
