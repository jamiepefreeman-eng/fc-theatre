// Theatre Control — safe bridge between the app window and the system
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('fc', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  osUtcOffset: () => ipcRenderer.invoke('clock:os-offset'),

  // Files
  importAudioDialog: () => ipcRenderer.invoke('dialog:import-audio'),
  sfxBuiltins: () => ipcRenderer.invoke('sfx:builtins'),
  sfxImport: (paths) => ipcRenderer.invoke('sfx:import', paths),
  sfxMaterialize: (file, name) => ipcRenderer.invoke('sfx:materialize', { file, name }),
  sfxOpenFolder: () => ipcRenderer.invoke('sfx:open-folder'),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  exists: (p) => ipcRenderer.invoke('file:exists', p),
  locateFile: (name) => ipcRenderer.invoke('dialog:locate-file', name),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

  // Shows
  openShow: () => ipcRenderer.invoke('show:open'),
  openShowPath: (p) => ipcRenderer.invoke('show:open-path', p),
  saveShow: (args) => ipcRenderer.invoke('show:save', args),
  collectShow: (showPath, files) => ipcRenderer.invoke('show:collect', { showPath, files }),
  backupShow: (args) => ipcRenderer.invoke('show:backup', args),
  openBackups: (showPath) => ipcRenderer.invoke('show:open-backups', showPath),
  resolveRel: (showPath, rel) => ipcRenderer.invoke('path:resolve-rel', showPath, rel),
  confirmClose: () => ipcRenderer.invoke('app:confirm-close'),
  cancelClose: () => ipcRenderer.invoke('app:cancel-close'),

  // YouTube
  ytDownload: (id, url) => ipcRenderer.invoke('yt:download', { id, url }),
  ytCancel: (id) => ipcRenderer.invoke('yt:cancel', id),
  ytUpdate: () => ipcRenderer.invoke('yt:update'),
  ytOpenFolder: () => ipcRenderer.invoke('yt:open-folder'),

  // Remote control
  remoteStart: (port, pin) => ipcRenderer.invoke('remote:start', { port, pin }),
  remoteStop: () => ipcRenderer.invoke('remote:stop'),
  remoteInfo: () => ipcRenderer.invoke('remote:info'),
  remoteSetPin: (pin) => ipcRenderer.invoke('remote:set-pin', pin),
  remoteState: (state) => ipcRenderer.send('remote:state', state),

  // Sound console
  spotifyStatus: () => ipcRenderer.invoke('spotify:status'),
  spotifySetClient: (id) => ipcRenderer.invoke('spotify:set-client', id),
  spotifyConnect: () => ipcRenderer.invoke('spotify:connect'),
  spotifyDisconnect: () => ipcRenderer.invoke('spotify:disconnect'),
  spotifySetMode: (m) => ipcRenderer.invoke('spotify:set-mode', m),
  spotify: (a) => ipcRenderer.invoke('spotify:cmd', a),
  consoleConnect: (board, ip) => ipcRenderer.invoke('console:connect', { board, ip }),
  consoleDisconnect: () => ipcRenderer.invoke('console:disconnect'),
  consoleStatus: () => ipcRenderer.invoke('console:status'),
  consoleDiscover: () => ipcRenderer.invoke('console:discover'),
  consoleQuery: (channels) => ipcRenderer.invoke('console:query', channels),
  consoleApply: (states) => ipcRenderer.invoke('console:apply', states),
  consoleQueryColors: (chs) => ipcRenderer.invoke('console:query-colors', chs),
  consoleQueryFaders: (chs) => ipcRenderer.invoke('console:query-faders', chs),
  consoleCopyChannel: (from, to) => ipcRenderer.invoke('console:copy-channel', from, to),
  consoleMainEq: (band, p) => ipcRenderer.invoke('console:main-eq', band, p),
  consoleMainEqClear: (band) => ipcRenderer.invoke('console:main-eq-clear', band),
  consoleQueryDcas: (count) => ipcRenderer.invoke('console:query-dcas', count),
  consoleSetDcaName: (n, name) => ipcRenderer.invoke('console:set-dca-name', n, name),

  // Events from the main process
  on: (channel, fn) => {
    const allowed = [
      'yt:progress', 'show:open-path', 'app:request-close', 'remote:cmd', 'menu:reset-layout', 'console:event', 'spotify:event', 'menu:collect', 'menu:backups',
      'menu:new', 'menu:open', 'menu:save', 'menu:saveas', 'menu:import', 'menu:youtube',
    ];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, ...args) => fn(...args));
  },
});
