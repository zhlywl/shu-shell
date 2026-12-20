'use strict';

/**
 * 扩展管理：吃三个生态的包。
 *
 *   .crx   Chrome 商店的原包（Edge 商店的包也是这个东西，只是来源域名不同）
 *   .zip   解开的目录打包（开发者模式的"加载已解压的扩展程序"）
 *   .xpi   Firefox 的包（本质是 zip，但 manifest 与 API 面不一样）
 *
 * 关键前提：这三个生态里，Chrome 与 Edge 是同一个东西——都跑在 Chromium 上，
 * 包格式、manifest、API 全部一致，装进来就能跑。Firefox 是另一套：
 *   - 包结构一样（zip）
 *   - manifest 多出 browser_specific_settings / applications 这类字段
 *   - 代码里写的是 browser.*，且默认返回 Promise；Chromium 只有 chrome.*，且是回调
 * 所以要给 Firefox 的包做两步转换：剥掉 Gecko 专有字段 + 注入 browser → chrome 的
 * Promise 适配层。转换能覆盖绝大多数"跨浏览器发布"的扩展；纯 Firefox API
 * （主题、侧边栏、容器标签页）转不过去，这类会在装的时候直接标出来。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { shell } = require('electron');

const STORES = {
  chrome: 'https://chromewebstore.google.com/',
  edge: 'https://microsoftedge.microsoft.com/addons/Microsoft-Edge-Extensions-Home',
  firefox: 'https://addons.mozilla.org/zh-CN/firefox/extensions/',
};

let root = '';
let catalogPath = '';
let catalog = [];
const loadedByPartition = new Map();

function init(userData) {
  root = path.join(userData, 'extensions');
  catalogPath = path.join(userData, 'extensions.json');
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch {
    /* 建不出来后面会逐项失败，不影响启动 */
  }
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8').replace(/^\uFEFF/, '');
    const list = JSON.parse(raw);
    catalog = Array.isArray(list) ? list.filter((x) => x && x.dir && fs.existsSync(x.dir)) : [];
  } catch {
    catalog = [];
  }
  // 老版本重复装过同一份的，启动时收拢成一条：同名同版本只留第一项。
  const seen = new Set();
  catalog = catalog.filter((x) => {
    const k = x.name + '@' + x.version;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return catalog;
}

function saveCatalog() {
  try {
    fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), 'utf8');
  } catch {
    /* 写不进去只影响下次启动的记忆 */
  }
}

/* ---------------- 解包 ---------------- */

/** tar.exe 是 Windows 10 起自带的 bsdtar，能直接解 zip，不必再引一个库 */
function unzip(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  try {
    execFileSync('tar', ['-xf', src, '-C', dest], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    /* 落到 PowerShell 兜底 */
  }
  try {
    execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        'Expand-Archive -LiteralPath ' + quote(src) + ' -DestinationPath ' + quote(dest) + ' -Force'],
      { stdio: 'ignore', windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

function quote(p) {
  return "'" + String(p).replace(/'/g, "''") + "'";
}

/**
 * CRX 前面有一段自定义头（CRX2 是签名块，CRX3 是 protobuf），Zip 从 "PK\x03\x04" 开始。
 * 不解析头，直接找第一处 PK 标记——比按长度字段算更耐各种版本。
 */
function stripCrx(buf) {
  if (buf.length > 16 && buf.toString('ascii', 0, 4) === 'Cr24') {
    const at = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    if (at > 0) return buf.subarray(at);
  }
  return buf;
}

function findManifest(dir) {
  const direct = path.join(dir, 'manifest.json');
  if (fs.existsSync(direct)) return dir;
  // 有的包会多套一层目录
  for (const name of fs.readdirSync(dir)) {
    const sub = path.join(dir, name);
    try {
      if (fs.statSync(sub).isDirectory() && fs.existsSync(path.join(sub, 'manifest.json'))) return sub;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/* ---------------- Firefox 包转换 ---------------- */

/**
 * browser.* → chrome.* 的 Promise 适配层。
 *
 * 不能简单写 `browser = chrome`：Firefox 那边 `browser.tabs.query({})` 返回 Promise，
 * Chromium 这边最后一个参数不给回调时返回值是 undefined，直接 `.then` 就炸。
 * 所以这里逐个方法包一层：给了回调就原样透传，没给回调就自己造一个。
 *
 * 事件对象（有 addListener 的）不能包——包了 addListener 就不是同步注册了，
 * 监听会失效。这类原样透传。
 */
const POLYFILL = `(function () {
  if (globalThis.browser && globalThis.browser.runtime) return;
  var chrome = globalThis.chrome;
  if (!chrome) return;

  var SKIP = { addListener: 1, removeListener: 1, hasListener: 1, hasListeners: 1,
               getManifest: 1, getURL: 1, connect: 1, dispatch: 1 };

  function promisify(fn, self) {
    return function () {
      var args = Array.prototype.slice.call(arguments);
      if (typeof args[args.length - 1] === 'function') return fn.apply(self, args);
      return new Promise(function (resolve, reject) {
        args.push(function (res) {
          var err = chrome.runtime && chrome.runtime.lastError;
          if (err) reject(new Error(err.message || String(err)));
          else resolve(res);
        });
        try { fn.apply(self, args); } catch (e) { reject(e); }
      });
    };
  }

  function wrapNs(ns) {
    if (!ns || typeof ns !== 'object') return ns;
    if (typeof ns.addListener === 'function') return ns;
    var out = {};
    Object.keys(ns).forEach(function (k) {
      var v;
      try { v = ns[k]; } catch (e) { return; }
      if (typeof v === 'function') out[k] = SKIP[k] ? v.bind(ns) : promisify(v, ns);
      else if (v && typeof v === 'object') out[k] = wrapNs(v);
      else out[k] = v;
    });
    return out;
  }

  globalThis.browser = wrapNs(chrome);
})();
`;

const GECKO_KEYS = [
  'browser_specific_settings',
  'applications',
  'sidebar_action',
  'chrome_url_overrides.bookmarks' /* 占位，下面用 delete 具体处理 */,
];

/** 返回 { notes, converted } */
function convertFirefox(dir, manifest) {
  const notes = [];
  let converted = false;

  for (const k of ['browser_specific_settings', 'applications']) {
    if (k in manifest) {
      delete manifest[k];
      converted = true;
      notes.push('移除 Gecko 专有字段 ' + k);
    }
  }

  if (manifest.sidebar_action) {
    notes.push('该扩展使用 Firefox 侧边栏（sidebar_action），Chromium 无对应能力，侧边栏会被忽略');
  }
  if (manifest.theme) {
    notes.push('这是纯主题扩展（theme），Chromium 的主题体系不同，装上也不会有视觉变化');
  }

  // background：MV2 是 scripts 数组，MV3 是 service_worker，两种都要把垫片塞到最前面
  const bg = manifest.background;
  const shimName = 'shu-browser-polyfill.js';
  const shimPath = path.join(dir, shimName);
  fs.writeFileSync(shimPath, POLYFILL, 'utf8');

  if (bg && Array.isArray(bg.scripts)) {
    if (bg.scripts[0] !== shimName) bg.scripts.unshift(shimName);
    converted = true;
    notes.push('后台脚本注入 browser.* Promise 垫片');
  } else if (bg && typeof bg.service_worker === 'string') {
    const orig = bg.service_worker;
    const isModule = bg.type === 'module';
    const wrapper = isModule
      ? "import './" + shimName + "';\nimport './" + orig + "';\n"
      : "importScripts('./" + shimName + "');\nimportScripts('./" + orig + "');\n";
    fs.writeFileSync(path.join(dir, 'shu-sw-wrapper.js'), wrapper, 'utf8');
    bg.service_worker = 'shu-sw-wrapper.js';
    converted = true;
    notes.push('Service worker 包了一层垫片入口');
  }

  // content script 里也常写 browser.*，同样垫一层（放在每个脚本数组最前）
  const cs = manifest.content_scripts;
  if (Array.isArray(cs)) {
    for (const group of cs) {
      if (group && Array.isArray(group.js) && group.js.length) {
        if (group.js[0] !== shimName) group.js.unshift(shimName);
        converted = true;
      }
    }
  }

  // Firefox 允许 permissions 里写 gecko 专有的项，Chromium 遇到未知权限会直接拒装
  const GECKO_PERMS = new Set([
    'contextualIdentities', 'menus.overrideContext', 'theme', 'browserSettings',
    'privacy.websites', 'tabHide', 'sessions', 'captivePortal', 'dns',
  ]);
  for (const key of ['permissions', 'optional_permissions']) {
    if (Array.isArray(manifest[key])) {
      const kept = manifest[key].filter((p) => {
        const ok = !GECKO_PERMS.has(p);
        if (!ok) notes.push('剔除 Firefox 专有权限 ' + p);
        return ok;
      });
      if (kept.length !== manifest[key].length) converted = true;
      manifest[key] = kept;
    }
  }

  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { notes, converted };
}

/* ---------------- 安装 ---------------- */

function slug(name) {
  return String(name || 'ext')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'ext';
}

/**
 * 从文件装：crx / xpi / zip 都走这里。
 * 不做签名校验——这个壳不是商店，装什么由用户决定；但每装一个都会记下来源与转换过程。
 */
/**
 * 同名同版本再装一次 = 覆盖重装，不该在列表里堆两行。
 * 返回旧条目的启用状态，让重装保持用户原来的开关。
 */
function dropSame(name, version) {
  const old = catalog.find((x) => x.name === name && x.version === version);
  if (!old) return null;
  catalog = catalog.filter((x) => x !== old);
  try {
    if (old.dir && old.dir !== root && fs.existsSync(old.dir)) {
      fs.rmSync(old.dir, { recursive: true, force: true });
    }
  } catch {
    /* 删不掉旧目录不影响新装的 */
  }
  return old;
}

function installFromFile(file, opts) {
  const src = path.resolve(String(file));
  if (!fs.existsSync(src)) return { ok: false, reason: '文件不存在' };
  const ext = path.extname(src).toLowerCase();
  const tmp = path.join(root, '.tmp-' + Date.now());
  let zipPath = src;

  try {
    fs.mkdirSync(tmp, { recursive: true });
    if (ext === '.crx') {
      zipPath = path.join(root, '.tmp-' + Date.now() + '.zip');
      fs.writeFileSync(zipPath, stripCrx(fs.readFileSync(src)));
    }
    if (!unzip(zipPath, tmp)) return { ok: false, reason: '解包失败（不是有效的 zip/crx/xpi）' };

    const dir = findManifest(tmp);
    if (!dir) return { ok: false, reason: '包里没有 manifest.json' };

    const manifest = readJson(path.join(dir, 'manifest.json'));
    if (!manifest.manifest_version) return { ok: false, reason: 'manifest 缺少 manifest_version' };

    const notes = [];
    let kind = 'chrome';
    if (ext === '.xpi' || manifest.browser_specific_settings || manifest.applications) {
      kind = 'firefox';
      const r = convertFirefox(dir, manifest);
      notes.push(...r.notes);
    }

    const id = 'ext-' + crypto.createHash('sha1').update(path.basename(src) + Date.now()).digest('hex').slice(0, 10);
    const finalDir = path.join(root, slug(manifest.name) + '-' + id.slice(-6));
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    // 内容目录可能比 tmp 深一层
    fs.renameSync(dir, finalDir);
    fs.rmSync(tmp, { recursive: true, force: true });
    if (zipPath !== src) fs.rmSync(zipPath, { force: true });

    const item = {
      id,
      dir: finalDir,
      name: String(manifest.name || path.basename(src)).slice(0, 80),
      version: String(manifest.version || ''),
      mv: Number(manifest.manifest_version) || 2,
      kind,
      source: ext === '.crx' ? 'crx' : ext === '.xpi' ? 'xpi' : 'dir',
      enabled: opts && opts.enabled === false ? false : true,
      notes,
      addedAt: Date.now(),
      lastError: '',
    };
    dropSame(item.name, item.version);
    catalog.unshift(item);
    saveCatalog();
    return { ok: true, item, notes };  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 已经解开的目录也能装（等价于"加载已解压的扩展程序"） */
function installFromDir(dirPath) {
  const src = path.resolve(String(dirPath));
  const dir = findManifest(src);
  if (!dir) return { ok: false, reason: '目录里没有 manifest.json' };
  const manifest = readJson(path.join(dir, 'manifest.json'));
  const notes = [];
  let kind = 'chrome';
  if (manifest.browser_specific_settings || manifest.applications) {
    kind = 'firefox';
    notes.push(...convertFirefox(dir, manifest).notes);
  }
  const id = 'ext-' + crypto.createHash('sha1').update(src + Date.now()).digest('hex').slice(0, 10);
  const finalDir = path.join(root, slug(manifest.name) + '-' + id.slice(-6));
  fs.cpSync(dir, finalDir, { recursive: true });
  const item = {
    id,
    dir: finalDir,
    name: String(manifest.name || path.basename(src)).slice(0, 80),
    version: String(manifest.version || ''),
    mv: Number(manifest.manifest_version) || 2,
    kind,
    source: 'dir',
    enabled: true,
    notes,
    addedAt: Date.now(),
    lastError: '',
  };
  dropSame(item.name, item.version);
  catalog.unshift(item);
  saveCatalog();
  return { ok: true, item, notes };
}

function list() {
  return catalog.map((x) => ({
    id: x.id,
    name: x.name,
    version: x.version,
    mv: x.mv,
    kind: x.kind,
    source: x.source,
    enabled: x.enabled !== false,
    notes: x.notes || [],
    lastError: x.lastError || '',
    dir: x.dir,
  }));
}

function setEnabled(id, on) {
  const it = catalog.find((x) => x.id === id);
  if (!it) return { ok: false, reason: '没有这个扩展' };
  it.enabled = !!on;
  saveCatalog();
  return { ok: true, items: list() };
}

function remove(id) {
  const idx = catalog.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, reason: '没有这个扩展' };
  const [it] = catalog.splice(idx, 1);
  saveCatalog();
  try {
    fs.rmSync(it.dir, { recursive: true, force: true });
  } catch {
    /* 删不掉目录不影响列表里已经移除 */
  }
  return { ok: true, items: list() };
}

/* ---------------- 挂到会话 ---------------- */

/**
 * 一个分区一套会话，扩展必须逐个分区挂。
 * 挂的时候最容易踩的坑是「扩展本身有错」——loadExtension 会抛，
 * 但绝不能因为一个坏扩展让整个浏览器起不来，所以这里逐个记错、继续。
 */
async function attachAll(session, partition) {
  const report = [];
  if (!session) return report;
  const done = loadedByPartition.get(partition) || new Set();
  for (const it of catalog) {
    if (it.enabled === false) continue;
    if (done.has(it.id)) continue;
    try {
      const ext = await session.loadExtension(it.dir, { allowFileAccess: true });
      done.add(it.id);
      report.push({ id: it.id, ok: true, name: ext && ext.name, mv: it.mv, kind: it.kind });
      it.lastError = '';
    } catch (err) {
      const msg = String((err && err.message) || err);
      it.lastError = msg;
      report.push({ id: it.id, ok: false, name: it.name, error: msg });
    }
  }
  loadedByPartition.set(partition, done);
  saveCatalog();
  return report;
}

function forget(partition) {
  loadedByPartition.delete(partition);
}

/** 当前所有分区里真正在跑的扩展（拿会话自己报的，不是拿目录猜的） */
function live(session) {
  try {
    return (session.getAllExtensions() || []).map((e) => ({
      id: e.id,
      name: e.name,
      version: e.version,
      path: e.path,
    }));
  } catch {
    return [];
  }
}

function openStore(which) {
  const url = STORES[String(which || 'chrome')] || STORES.chrome;
  shell.openExternal(url).catch(() => {});
  return { ok: true, url };
}

module.exports = {
  STORES,
  init,
  list,
  installFromFile,
  installFromDir,
  setEnabled,
  remove,
  attachAll,
  forget,
  live,
  openStore,
  POLYFILL,
};
