'use strict';

/**
 * 设置：全部落在 userData/settings.json，改完立即生效，不用重启。
 *
 * 这里的每一项都对应一个「取舍」，而不是一个开关摆样子：
 *   docTtlMin      缓存多久算新鲜 —— 越长越省，但资讯站会看到旧内容
 *   docTtlByDomain 按域名分级 —— 新闻站 1 分钟、工具站 30 分钟这类差别
 *   concurrency    同时加载几个 —— 多了抢带宽，少了排队
 *   warmKeep       留几个后台页的合成层 —— 多了占内存，少了切回去要重建
 *   prerender      地址栏预载 —— 关掉能省流量，代价是回车后要真等一次
 *   autoDetect     新站自动判定 —— 关掉则只用规则库，判定耗时为 0 但不学习
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  docstore: true,
  subres: true,
  images: true,
  docTtlMin: 5,
  docTtlByDomain: [],
  snapshots: true,
  snapDays: 14,
  concurrency: 3,
  warmKeep: 8,
  prerender: true,
  autoDetect: true,
  tabFreeze: true,
  freezeAfterSec: 20,
  hoverPreload: true,
  gestures: true,
  discard: true,
  maxLiveTabs: 10,
  migrateStorage: true,
  adblock: true,
  adblockSubs: [],
  adblockSkip: [],
  cosmetic: true,
  preconnect: true,
  downloadDir: '',
  downloads: true,
  downloadGuard: true,
  bookmarks: [],
  startPages: [],
  restoreSession: true,
  lastSession: [],
  hoverPreview: true,
  // 资源嗅探默认关：它要额外读网络事件，且不是每个人都想要
  sniff: false,
  superDrag: true,
  dragSearch: 'https://www.bing.com/search?q=',
  gesturesMap: {},
  proxy: { mode: 'system', rules: '' },
  bossKey: 'Alt+`',
  branding: { preset: 'brass', logo: '枢', accent: '#9c6b2f', bg: '#edefea', ink: '#171a18' },
};

const PRESETS = {
  brass: { accent: '#9c6b2f', bg: '#edefea', ink: '#171a18' },
  ink: { accent: '#2f5d8a', bg: '#eef1f3', ink: '#14181c' },
  moss: { accent: '#4b6b4a', bg: '#eef1e9', ink: '#161a15' },
  wine: { accent: '#8a3b4a', bg: '#f2ecec', ink: '#1a1416' },
  night: { accent: '#c08a4a', bg: '#17191b', ink: '#e6e8e4' },
};

function normUrl(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  if (/^(https?|file):\/\//i.test(raw)) return raw;
  if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(raw)) return 'https://' + raw;
  return '';
}

let cache = null;

function file() {
  return path.join(require('electron').app.getPath('userData'), 'settings.json');
}

function clampInt(v, lo, hi, dft) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dft;
  return Math.min(hi, Math.max(lo, n));
}

function normDomain(d) {
  return String(d || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^\.+/, '');
}

/** 只接受白名单字段，越界值夹回区间——设置文件被手改坏也不至于让浏览器崩 */
function sanitize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(r.docTtlByDomain) ? r.docTtlByDomain : [];
  const seen = new Set();
  const byDomain = [];
  for (const item of list) {
    const domain = normDomain(item && item.domain);
    if (!domain || !domain.includes('.') || seen.has(domain)) continue;
    seen.add(domain);
    byDomain.push({ domain, ttlMin: clampInt(item.ttlMin, 0, 1440, DEFAULTS.docTtlMin) });
    if (byDomain.length >= 100) break;
  }
  return {
    docstore: r.docstore !== false,
    subres: r.subres !== false,
    images: r.images !== false,
    docTtlMin: clampInt(r.docTtlMin, 0, 1440, DEFAULTS.docTtlMin),
    docTtlByDomain: byDomain,
    snapshots: r.snapshots !== false,
    snapDays: clampInt(r.snapDays, 1, 90, DEFAULTS.snapDays),
    concurrency: clampInt(r.concurrency, 1, 6, DEFAULTS.concurrency),
    warmKeep: clampInt(r.warmKeep, 2, 16, DEFAULTS.warmKeep),
    prerender: r.prerender !== false,
    autoDetect: r.autoDetect !== false,
    tabFreeze: r.tabFreeze !== false,
    freezeAfterSec: clampInt(r.freezeAfterSec, 3, 600, DEFAULTS.freezeAfterSec),
    hoverPreload: r.hoverPreload !== false,
    gestures: r.gestures !== false,
    discard: r.discard !== false,
    maxLiveTabs: clampInt(r.maxLiveTabs, 4, 40, DEFAULTS.maxLiveTabs),
    migrateStorage: r.migrateStorage !== false,
    adblock: r.adblock !== false,
    adblockSkip: (Array.isArray(r.adblockSkip) ? r.adblockSkip : []).slice(0, 200),
    cosmetic: r.cosmetic !== false,
    preconnect: r.preconnect !== false,
    downloadDir: String(r.downloadDir || '').slice(0, 400),
    adblockSubs: Array.isArray(r.adblockSubs)
      ? r.adblockSubs
          .filter((x) => x && typeof x.url === 'string' && /^https?:\/\//.test(x.url))
          .slice(0, 30)
          .map((x) => ({
            id: String(x.id || '').slice(0, 24),
            name: String(x.name || x.url).slice(0, 40),
            url: String(x.url).slice(0, 500),
            enabled: x.enabled !== false,
            count: Number(x.count) || 0,
            updatedAt: Number(x.updatedAt) || 0,
            // 条件请求靠这两个头：没变就 304，不用重下几 MB 规则
            etag: String(x.etag || '').slice(0, 200),
            lastModified: String(x.lastModified || '').slice(0, 80),
            checkedAt: Number(x.checkedAt) || 0,
            builtin: !!x.builtin,
          }))
      : [],
    downloads: r.downloads !== false,
    downloadGuard: r.downloadGuard !== false,
    bookmarks: (Array.isArray(r.bookmarks) ? r.bookmarks : [])
      .map((b) => ({
        title: String((b && b.title) || '').slice(0, 60),
        url: normUrl(b && b.url),
      }))
      .filter((b) => b.url)
      .slice(0, 2000),
    startPages: (Array.isArray(r.startPages) ? r.startPages : []).map(normUrl).filter(Boolean).slice(0, 12),
    restoreSession: r.restoreSession !== false,
    lastSession: (Array.isArray(r.lastSession) ? r.lastSession : []).map(normUrl).filter(Boolean).slice(0, 24),
    hoverPreview: r.hoverPreview !== false,
    sniff: r.sniff === true,
    superDrag: r.superDrag !== false,
    dragSearch: normUrl(r.dragSearch) || DEFAULTS.dragSearch,
    gesturesMap: normGesturesMap(r.gesturesMap),
    proxy: normProxy(r.proxy),
    bossKey: normKey(r.bossKey),
    branding: normBranding(r.branding),
  };
}

/** 手势映射：pattern（大小写无关的 URL 缩写，如 lr / dr）→ 动作名 */
const GESTURE_ACTIONS = ['back', 'forward', 'top', 'bottom', 'closeTab', 'newTab', 'reload', 'reopen'];

function normGesturesMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  Object.keys(raw)
    .slice(0, 40)
    .forEach((k) => {
      const pat = String(k || '')
        .trim()
        .toLowerCase();
      const act = String(raw[k] || '').trim();
      if (!/^[lrud]{1,3}$/.test(pat)) return;
      if (!GESTURE_ACTIONS.includes(act)) return;
      out[pat] = act;
    });
  return out;
}

function normProxy(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const mode = ['system', 'direct', 'custom'].includes(r.mode) ? r.mode : 'system';
  return { mode, rules: String(r.rules || '').slice(0, 300) };
}

/** 老板键：只收 Electron accelerator 里安全的字符，避免注册时抛错 */
function normKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return DEFAULTS.bossKey;
  if (!/^(Alt|Control|CommandOrControl|Command|Shift|Super)(\+(Alt|Control|Shift|Super))*\+[A-Za-z0-9`~!@#$%^&*()_+\-=[\]{};':",.<>/?\\|]$/.test(s)) {
    return DEFAULTS.bossKey;
  }
  return s;
}

function normBranding(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const preset = PRESETS[r.preset] ? r.preset : 'brass';
  const base = PRESETS[preset];
  const color = (v, dft) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : dft);
  return {
    preset,
    logo: String(r.logo || DEFAULTS.branding.logo).slice(0, 4) || '枢',
    accent: color(r.accent, base.accent),
    bg: color(r.bg, base.bg),
    ink: color(r.ink, base.ink),
  };
}

/**
 * 读设置文件。
 *
 * 两个坑都在真机上撞过：
 *   1. 记事本 / PowerShell 5.1 存 UTF-8 会带 BOM，JSON.parse 直接抛，
 *      结果是「用户改了设置，重启后全变回默认」——静默丢配置，最难查。
 *   2. 手改出了语法错（少个逗号）同样抛，下一次保存还会把原文件覆盖掉，
 *      用户想回滚都没得回。
 * 所以：先剥 BOM；解析失败且文件非空，就把原文件改名留证，再走默认值。
 */
function load() {
  if (cache) return cache;
  let raw = '';
  try {
    raw = fs.readFileSync(file(), 'utf8');
  } catch {
    cache = sanitize({});
    return cache;
  }
  const text = raw.replace(/^\uFEFF/, '').trim();
  try {
    cache = sanitize(JSON.parse(text || '{}'));
  } catch {
    if (text) {
      try {
        fs.renameSync(file(), file().replace(/\.json$/, '.bad-' + Date.now() + '.json'));
      } catch {
        /* 留不了证也不能挡住启动 */
      }
    }
    cache = sanitize({});
  }
  return cache;
}

function save(patch) {
  const next = sanitize({ ...load(), ...(patch || {}) });
  cache = next;
  try {
    fs.writeFileSync(file(), JSON.stringify(next, null, 2));
  } catch {
    /* 写不进去也不影响本次会话使用 */
  }
  return next;
}

function hostOf(url) {
  const raw = String(url || '');
  if (!raw) return '';
  if (!raw.includes('/') && raw.includes('.')) return raw.toLowerCase();
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 域名分级：取最长匹配，`news.a.com` 优先于 `a.com` */
function ttlMinFor(url) {
  const s = load();
  if (!s.docstore) return 0;
  const host = hostOf(url);
  let best = s.docTtlMin;
  let bestLen = -1;
  for (const item of s.docTtlByDomain) {
    if (host === item.domain || host.endsWith('.' + item.domain)) {
      if (item.domain.length > bestLen) {
        bestLen = item.domain.length;
        best = item.ttlMin;
      }
    }
  }
  return best;
}

/** 返回毫秒；0 表示这个地址不缓存、也不交付旧副本 */
function ttlFor(url) {
  return ttlMinFor(url) * 60 * 1000;
}

function storeOn(url) {
  return ttlFor(url) > 0;
}

module.exports = { DEFAULTS, load, save, sanitize, ttlFor, ttlMinFor, storeOn, normDomain, hostOf };