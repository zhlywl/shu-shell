'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shu', {
  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  getRules: () => ipcRenderer.invoke('rules:get'),
  saveRules: (list) => ipcRenderer.invoke('rules:save', list),
  rulesHit: (domain) => ipcRenderer.invoke('rules:hit', domain),
  detect: (url) => ipcRenderer.invoke('detect', url),
  migrateSession: (from, to, url) => ipcRenderer.invoke('session:migrate', { from, to, url }),
  snapGet: (url) => ipcRenderer.invoke('snap:get', url),
  snapPut: (url, dataUrl) => ipcRenderer.invoke('snap:put', { url, dataUrl }),
  openInIE: (url) => ipcRenderer.invoke('open:ie', url),
  // 注意：不能把 ipcRenderer.on 的返回值（EventEmitter）跨桥返回，
  // contextBridge 只能传可序列化的东西，返回对象会让整次调用失败。
  onReloadActive: (fn) => {
    ipcRenderer.on('shell:reload-active', () => fn());
  },
  onHover: (fn) => {
    ipcRenderer.on('shell:hover', (_e, url) => fn(url));
  },
  docAttach: (wcId) => ipcRenderer.invoke('doc:attach', wcId),
  docBypass: (wcId) => ipcRenderer.invoke('doc:bypass', wcId),
  docStat: () => ipcRenderer.invoke('doc:stat'),
  docClear: () => ipcRenderer.invoke('doc:clear'),
  setTabFrozen: (wcId, frozen) => ipcRenderer.invoke('tab:frozen', { wcId, frozen }),
  metrics: () => ipcRenderer.invoke('app:metrics'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  adStat: () => ipcRenderer.invoke('ad:stat'),
  onNewTab: (cb) => ipcRenderer.on('shell:newtab', (_e, payload) => cb(payload)),
  onShortcut: (cb) => ipcRenderer.on('shell:shortcut', (_e, cmd) => cb(cmd)),
  onGesture: (cb) => ipcRenderer.on('shell:gesture', (_e, act) => cb(act)),
  gestureSet: (on) => ipcRenderer.invoke('gesture:set', on),
  usageVisit: (url, title) => ipcRenderer.invoke('usage:visit', { url, title }),
  usageTop: (n) => ipcRenderer.invoke('usage:top', n),
  usageClear: () => ipcRenderer.invoke('usage:clear'),
  onDownload: (fn) => {
    ipcRenderer.on('shell:download', (_e, payload) => fn(payload));
  },
  downloadAction: (id, action) => ipcRenderer.invoke('download:action', { id, action }),
  guardScript: () => ipcRenderer.invoke('guard:script'),
  viewSource: (url) => ipcRenderer.invoke('tool:source', url),
  adTest: (url) => ipcRenderer.invoke('ad:test', url),
  adDetail: (url) => ipcRenderer.invoke('ad:detail', url),
  adReset: () => ipcRenderer.invoke('ad:reset'),
  adHits: () => ipcRenderer.invoke('ad:hits'),
  adHitsClear: () => ipcRenderer.invoke('ad:hitsClear'),
  subsList: () => ipcRenderer.invoke('subs:list'),
  subsAdd: (url, name) => ipcRenderer.invoke('subs:add', { url, name }),
  subsUpdate: (id) => ipcRenderer.invoke('subs:update', id),
  subsUpdateAll: () => ipcRenderer.invoke('subs:updateAll'),
  preconnect: (url) => ipcRenderer.invoke('net:preconnect', url),
  preStat: () => ipcRenderer.invoke('net:preStat'),
  resolveHost: (host) => ipcRenderer.invoke('net:resolveHost', host),
  pickFolder: () => ipcRenderer.invoke('sys:pickFolder'),
  subsToggle: (id, enabled) => ipcRenderer.invoke('subs:toggle', { id, enabled }),
  subsRemove: (id) => ipcRenderer.invoke('subs:remove', id),
  extList: () => ipcRenderer.invoke('ext:list'),
  extInstall: () => ipcRenderer.invoke('ext:install'),
  extInstallDir: () => ipcRenderer.invoke('ext:installDir'),
  extToggle: (id, enabled) => ipcRenderer.invoke('ext:toggle', { id, enabled }),
  extRemove: (id) => ipcRenderer.invoke('ext:remove', id),
  extStore: (which) => ipcRenderer.invoke('ext:store', which),
  extReveal: (id) => ipcRenderer.invoke('ext:reveal', id),
});