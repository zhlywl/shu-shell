'use strict';

const START_BASE = new URL('start.html', location.href).href;
const START_URL = START_BASE;

/** 起始页会被加上 ?logo=… 参数，判等会失效，只认前缀 */
function isStart(url) {
  return String(url || '').startsWith(START_BASE);
}

/** 起始页要显示自定义 Logo 和配色，靠查询参数带过去（起始页在独立 webview 里，读不到 shell 的变量） */
function startUrl() {
  const b = (state.cfg && state.cfg.branding) || {};
  const q = new URLSearchParams();
  if (b.logo) q.set('logo', b.logo);
  if (b.accent) q.set('accent', b.accent);
  if (b.bg) q.set('bg', b.bg);
  if (b.ink) q.set('ink', b.ink);
  const qs = q.toString();
  return qs ? START_BASE + '?' + qs : START_BASE;
}
const NS_START = '枢 · 起始页';

const state = {
  profiles: [],
  rules: [],
  tabs: [],
  activeId: null,
  view: null,
  snapCache: new Map(),
  visibleId: null,
  tabNodes: new Map(),
  snapEl: null,
  snapOwner: null,
  suggestion: null,
  /** 关掉的标签按顺序记着，Ctrl+Shift+T 与「←→」手势从这里取 */
  closed: [],
  preStat: { calls: 0, lastMs: 0, lastHost: '' },
  cfg: {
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
    preconnect: true,
    downloadDir: '',
    autoDetect: true,
    tabFreeze: true,
    freezeAfterSec: 20,
    hoverPreload: true,
    sniff: false,
    gestures: true,
    discard: true,
    maxLiveTabs: 10,
    migrateStorage: true,
    adblock: true,
    downloads: true,
    downloadGuard: true,
    bookmarks: [],
    startPages: [],
    branding: { preset: 'brass', logo: '枢', accent: '#9c6b2f', bg: '#edefea', ink: '#171a18' },
  },
};

const $ = (id) => document.getElementById(id);

function profileOf(id) {
  return state.profiles.find((p) => p.id === id) || state.profiles[0];
}

function activeTab() {
  return state.tabs.find((t) => t.id === state.activeId) || state.tabs[0];
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** 同一地址的不同写法（尾斜杠 / hash）不该触发重新加载 */
function sameUrl(a, b) {
  if (!a || !b) return a === b;
  if (a === b) return true;
  return snapKey(a) === snapKey(b);
}

/** 与主进程 snapKey 保持一致：去 hash、去根路径尾斜杠 */
function snapKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname === '/') u.pathname = '';
    return u.href;
  } catch {
    return String(url || '');
  }
}

/** 域名后缀匹配，与主进程 rules.js 同一套规则 */
function matchLocalRule(host) {
  if (!host) return null;
  return (
    state.rules.find(
      (r) => r.enabled && (host === r.domain || host.endsWith('.' + r.domain)),
    ) || null
  );
}

function normalize(input) {
  const raw = (input || '').trim();
  if (!raw) return '';
  if (/^[a-z]+:\/\//i.test(raw) || raw.startsWith('file:')) return raw;
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(raw)) return 'https://' + raw;
  return 'https://www.bing.com/search?q=' + encodeURIComponent(raw);
}

function displayUrl(url) {
  return isStart(url) ? NS_START : url;
}

/* ---------------- 标签页 ---------------- */

function addTab(url, mode, opts) {
  const tab = {
    id: 'tab-' + Date.now() + '-' + state.tabs.length,
    url: url || START_URL,
    mode: mode || 'speed',
    // 后台恢复的标签根本没有 view，永远等不到标题事件，
    // 所以占位名用域名（www. 去掉），别让一排标签全写「加载中」。
    title: isStart(url) ? NS_START : hostOf(url).replace(/^www\./, '') || '加载中',
    // 无痕标签：整个标签走内存分区，关掉即焚，不落 Cookie、不落缓存
    ghost: !!(opts && opts.ghost),
    back: [],
    forward: [],
  };
  state.tabs.push(tab);
  activate(tab.id);
  saveSessionSoon();
}

function activate(id) {
  dismissSuggestion();
  state.activeId = id;
  const hitTab = state.tabs.find((t) => t.id === id);
  if (hitTab) hitTab._lastActive = Date.now();
  scheduleDiscard();
  renderTabs();
  const tab = activeTab();
  if (!tab) return;
  // 纯切换不抢占：已经被打断过的页面再切回来还要重下，那是拿用户的时间换带宽。
  // 真正需要带宽时（本标签要开始加载了），由 loadTab 去抢占。
  if (!sameUrl(tab.loadedUrl, tab.url)) {
    // 建视图 + 发起导航是同步跨进程调用，放在这一帧之后做，
    // 先让骨架上屏，用户看到的是「已经切过去了」。
    showShellSkeleton(tab.url);
    const tid = tab.id;
    setTimeout(() => {
      if (state.activeId !== tid) return;
      const cur = state.tabs.find((t) => t.id === tid);
      if (cur && !sameUrl(cur.loadedUrl, cur.url)) loadTab(cur, cur.url);
    }, 0);
  } else {
    ensureView(tab);
  }
  showTab(tab);
  if ($('tools') && !$('tools').hidden) renderSniff();
  // 首页的「常去」是按使用记录现算的：每次切回来都重画一次，不然装完新记录也不出现
  if (isStart(tab.url) && tab.view) paintFreq(tab.view);
  if (document.activeElement !== $('addr')) $('addr').value = displayUrl(tab.url);
  // 状态条与算尺不参与可见性，放到下一帧，先让页面切过去
  requestAnimationFrame(() => {
    if (state.activeId !== tab.id) return;
    updateRuler();
    updateStatus(null);
    $('statusLoad').textContent = tab._loadMs != null ? '加载 ' + tab._loadMs + ' ms' : isStart(tab.url) ? '—' : '已就绪';
    $('statusSnap').textContent =
      tab._snapMs != null ? '快照 ' + tab._snapMs + ' ms' + (tab._snapCold ? '（冷读）' : '') : '快照 无';
  });
}

function closeTab(id) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const doomed = state.tabs[idx];
  // 关掉的标签留个记号：Ctrl+Shift+T 和「←→」手势要能找回来
  if (!isStart(doomed.url)) {
    state.closed.push({ url: doomed.url, mode: doomed.mode });
    if (state.closed.length > 20) state.closed.shift();
  }
  if (doomed.view) {
    try {
      doomed.view.remove();
    } catch {
      /* ignore */
    }
    doomed.view = null;
  }
  state.tabs.splice(idx, 1);
  hidePreview();
  saveSessionSoon();
  if (state.tabs.length === 0) {
    addTab(START_URL, 'speed');
    return;
  }
  activate(state.tabs[Math.max(0, idx - 1)].id);
}

function renderTabs() {
  const box = $('tabs');
  state.tabNodes = state.tabNodes || new Map();
  const alive = new Set();

  state.tabs.forEach((tab) => {
    alive.add(tab.id);
    let node = state.tabNodes.get(tab.id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'tab';
      node.innerHTML =
        '<span class="dot"></span><span class="label"></span><span class="close" title="关闭">×</span>';
      node.dataset.id = tab.id;
      node.addEventListener('mousedown', (e) => {
        // 用 mousedown 打开，省掉一次 click 判定等待
        if (e.button === 0 && !e.target.classList.contains('close')) activate(tab.id);
      });
      node.querySelector('.close').addEventListener('mousedown', (e) => {
        e.stopPropagation();
        closeTab(tab.id);
      });
      // 360 / 搜狗 的老习惯：双击标签关、中键点标签关
      node.addEventListener('dblclick', (e) => {
        if (!e.target.classList.contains('close')) closeTab(tab.id);
      });
      node.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeTab(tab.id);
        }
      });
      node.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openTabMenu(e.clientX, e.clientY, tab.id);
      });
      bindTabPreview(node, tab);
      box.appendChild(node);
      state.tabNodes.set(tab.id, node);
    }
    const label = node.querySelector('.label');
    const text = tab.title || '新标签页';
    if (label.textContent !== text) label.textContent = text;
    const on = tab.id === state.activeId;
    if (on !== node.classList.contains('active')) node.classList.toggle('active', on);
    const muted = !!tab.muted;
    if (muted !== node.classList.contains('muted')) node.classList.toggle('muted', muted);
    if (!!tab.ghost !== node.classList.contains('ghost')) node.classList.toggle('ghost', !!tab.ghost);
  });

  for (const [tid, node] of state.tabNodes) {
    if (!alive.has(tid)) {
      node.remove();
      state.tabNodes.delete(tid);
    }
  }

  const tab = activeTab();
  if (tab) {
    // 用户正在地址栏里打字时不许覆盖，后台的标题更新、跳转都会走到这里
    const addr = $('addr');
    if (document.activeElement !== addr) addr.value = displayUrl(tab.url);
    $('btnBack').disabled = tab.back.length === 0;
    $('btnForward').disabled = tab.forward.length === 0;
  }
}

/* ---------------- 标签右键菜单 ---------------- */

function closeTabMenu() {
  const m = $('tabMenu');
  if (m) {
    m.hidden = true;
    m.innerHTML = '';
  }
}

/** 菜单只对「当前标签」做增删，别的标签的视图一律不碰，避免误伤正在加载的页 */
function openTabMenu(x, y, id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  const idx = state.tabs.indexOf(tab);
  const m = $('tabMenu');
  const items = [
    { t: '关闭标签', k: 'Ctrl+W', act: () => closeTab(id) },
    { t: '关闭其他标签', k: '', act: () => closeOtherTabs(id) },
    { t: '关闭右侧标签', k: '', act: () => closeRightTabs(id), off: idx === state.tabs.length - 1 },
    { sep: true },
    { t: tab.muted ? '取消静音' : '标签静音', k: '', act: () => toggleMute(id) },
    { t: '刷新此标签', k: 'F5', act: () => reloadTabById(id) },
    { t: '复制网址', k: '', act: () => copyText(tab.url) },
    { t: '复制标题', k: '', act: () => copyText(tab.title || tab.url) },
  ];
  m.innerHTML = '';
  items.forEach((it) => {
    if (it.sep) {
      const hr = document.createElement('div');
      hr.className = 'sep';
      m.appendChild(hr);
      return;
    }
    const b = document.createElement('button');
    b.className = 'mi';
    b.disabled = !!it.off;
    b.innerHTML = '<span>' + escapeHtml(it.t) + '</span><em>' + escapeHtml(it.k || '') + '</em>';
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeTabMenu();
      it.act();
    });
    m.appendChild(b);
  });
  m.hidden = false;
  m.style.left = Math.min(x, window.innerWidth - 210) + 'px';
  m.style.top = Math.min(y, window.innerHeight - 280) + 'px';
}

function closeOtherTabs(id) {
  state.tabs.filter((t) => t.id !== id).forEach((t) => {
    if (t.view) {
      try {
        t.view.remove();
      } catch {
        /* ignore */
      }
      t.view = null;
    }
  });
  state.tabs = state.tabs.filter((t) => t.id === id);
  activate(id);
}

function closeRightTabs(id) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  state.tabs.slice(idx + 1).forEach((t) => {
    if (t.view) {
      try {
        t.view.remove();
      } catch {
        /* ignore */
      }
      t.view = null;
    }
  });
  state.tabs = state.tabs.slice(0, idx + 1);
  activate(id);
}

function toggleMute(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab || !tab.view) return;
  const next = !tab.muted;
  try {
    tab.view.setAudioMuted(next);
    tab.muted = next;
    renderTabs();
  } catch {
    /* ignore */
  }
}

function reloadTabById(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab || !tab.view) return;
  try {
    tab.view.reload();
  } catch {
    /* ignore */
  }
}

function copyText(t) {
  try {
    navigator.clipboard.writeText(String(t || ''));
  } catch {
    /* ignore */
  }
}

/* ---------------- 会话恢复 ---------------- */

let sessionTimer = null;
let lastSavedSession = '';

function sessionUrls() {
  return state.tabs
    .filter((t) => !t.ghost && /^https?:/i.test(t.url || ''))
    .map((t) => t.url)
    .slice(0, 24);
}

/**
 * 会话落盘做了两层保护：
 *   - 2 秒防抖：切标签、跳转很密，不写盘；
 *   - 内容比对：URL 序列没变就完全不写，避免「一开浏览器磁盘先响一下」。
 */
function saveSessionSoon() {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(async () => {
    const list = sessionUrls();
    const key = list.join('|');
    if (key === lastSavedSession) return;
    lastSavedSession = key;
    try {
      await window.shu.saveSettings({ lastSession: list });
    } catch {
      /* 存不下不影响当前使用 */
    }
  }, 2000);
}

// 关窗口时不等防抖：最后几秒里新开的页也要留下来
window.addEventListener('beforeunload', () => {
  try {
    window.shu.sessionFlush(sessionUrls());
  } catch {
    /* 退出路径上不抛 */
  }
});

/** 上一轮留下的页面：只认 http(s)，起始页与无痕不参与，最多 24 个 */function restoreSession() {
  const cfg = state.cfg || {};
  if (cfg.restoreSession === false) return 0;
  const list = (cfg.lastSession || []).filter((u) => /^https?:/i.test(u));
  if (!list.length) return 0;
  lastSavedSession = list.join('|');
  // 恢复时尊重规则库：上次被钉在兼容核/老标准核的站，接回来还是那个核，
  // 否则用户会看到「昨天好好的站，今天一开就白屏」。
  list.forEach((u) => {
    const rule = matchLocalRule(hostOf(u));
    addTab(u, (rule && rule.mode) || 'speed');
  });
  return list.length;
}

/* ---------------- 标签悬停预览 ---------------- */

const prevCache = new Map();
let prevTimer = null;
let prevNode = null;

function hidePreview() {
  clearTimeout(prevTimer);
  prevTimer = null;
  prevNode = null;
  const box = $('tabPrev');
  if (box) box.hidden = true;
}

async function showPreview(node, tab) {
  const box = $('tabPrev');
  if (!box) return;
  if (!tab.view || isStart(tab.url)) {
    hidePreview();
    return;
  }
  // 记下「这一次要预览的是谁」，await 回来发现已经换人就丢弃（避免慢截图盖到别的标签上）
  prevNode = node;
  const key = tab.id + '@' + (tab.url || '');
  const hit = prevCache.get(key);
  if (hit && Date.now() - hit.at < 30000) {
    paintPreview(box, node, hit.dataUrl, tab.title);
    return;
  }
  try {
    const img = await tab.view.capturePage();
    if (!img || img.isEmpty() || prevNode !== node) return;
    // 缩到 420 宽再编码：原图整屏转 base64 有几百 KB，悬停一次就吃一口内存
    const small = img.getSize().width > 420 ? img.resize({ width: 420 }) : img;
    const dataUrl = small.toDataURL();
    prevCache.set(key, { at: Date.now(), dataUrl });
    if (prevCache.size > 24) prevCache.delete(prevCache.keys().next().value);
    paintPreview(box, node, dataUrl, tab.title);
  } catch {
    hidePreview();
  }
}

function paintPreview(box, node, dataUrl, title) {
  box.innerHTML =
    '<img alt="" src="' + dataUrl + '" /><div class="cap">' + escapeHtml(String(title || '').slice(0, 60)) + '</div>';
  const r = node.getBoundingClientRect();
  box.hidden = false;
  box.style.left = Math.max(6, Math.min(r.left, window.innerWidth - 440)) + 'px';
  box.style.top = r.bottom + 6 + 'px';
}

function bindTabPreview(node, tab) {
  node.addEventListener('mouseenter', () => {
    if (!state.cfg || state.cfg.hoverPreview === false) return;
    prevNode = node;
    clearTimeout(prevTimer);
    prevTimer = setTimeout(() => showPreview(node, tab), 420);
  });
  node.addEventListener('mouseleave', hidePreview);
}

/* ---------------- 清除痕迹 ---------------- */

async function clearTraces() {
  const yes = window.confirm(
    '清除痕迹会把四套分区的 Cookie、缓存、本地存储，以及网页缓存、快照、使用记录全部删掉。\n' +
      '代价是：所有网站都要重新登录，回访加速的本地副本也会没有（下次访问回源一次）。\n\n继续？',
  );
  if (!yes) return;
  note('正在清除…');
  const r = await window.shu.privacyClear();
  if (!r) {
    note('清除失败');
    return;
  }
  lastSavedSession = '';
  note('已清：缓存 ' + r.cache + ' 套 · 存储 ' + r.storage + ' 套 · 网页 ' + r.docs + ' 份 · 快照 ' + r.snaps + ' 张');
  refreshDocStat();
  refreshAdStat();
}


/* ---------------- 页内查找 ---------------- */

const findState = { open: false, text: '', matches: 0, active: 0 };

function openFind() {
  const bar = $('findbar');
  if (!bar) return;
  findState.open = true;
  bar.hidden = false;
  const inp = $('findInput');
  inp.focus();
  inp.select();
  // 有选中文字就带进来，这是所有浏览器的默认行为
  const tab = activeTab();
  if (tab && tab.view) {
    try {
      const sel = window.getSelection && window.getSelection().toString();
      if (sel && !inp.value) inp.value = sel.slice(0, 80);
    } catch {
      /* ignore */
    }
  }
  if (inp.value) runFind(false);
}

function closeFind() {
  const bar = $('findbar');
  if (bar) bar.hidden = true;
  findState.open = false;
  const tab = activeTab();
  if (tab && tab.view) {
    try {
      tab.view.stopFindInPage('clearSelection');
    } catch {
      /* ignore */
    }
  }
}

function runFind(forward) {
  const tab = activeTab();
  const text = ($('findInput') && $('findInput').value) || '';
  if (!tab || !tab.view) return;
  if (!text) {
    closeFind();
    return;
  }
  try {
    tab.view.findInPage(text, {
      forward: forward !== false,
      findNext: findState.text === text,
      matchCase: !!($('findCase') && $('findCase').checked),
    });
  } catch {
    /* ignore */
  }
  findState.text = text;
}

function onFoundInPage(e) {
  const r = (e && e.result) || {};
  findState.matches = r.matches || 0;
  findState.active = r.activeMatchOrdinal || 0;
  const box = $('findCount');
  if (box) box.textContent = findState.matches ? findState.active + ' / ' + findState.matches : '没有找到';
}

/* ---------------- 截图 ---------------- */

async function shotViewport() {
  const tab = activeTab();
  if (!tab || !tab.view) return;
  try {
    const img = await tab.view.capturePage();
    if (!img || img.isEmpty()) {
      note('这一页还没画出来，稍等一下再截');
      return;
    }
    const r = await window.shu.shotSave(img.toPNG());
    note(r && r.ok ? '已保存截图' : '截图未保存：' + ((r && r.reason) || '未知'));
  } catch (err) {
    note('截图失败：' + String((err && err.message) || err));
  }
}

async function shotFull() {
  const tab = activeTab();
  if (!tab || !tab.view) return;
  const wcId = wcIdOf(tab);
  if (!wcId) {
    note('这个标签还没就绪');
    return;
  }
  const r = await window.shu.shotFull(wcId);
  note(r && r.ok ? '整页截图已保存' : '整页截图未保存：' + ((r && r.reason) || '未知'));
}

/* ---------------- 书签管理 ---------------- */

async function renderBmList() {
  const box = $('bmList');
  if (!box) return;
  const cfg = state.cfg || (await window.shu.getSettings());
  state.cfg = cfg;
  const list = cfg.bookmarks || [];
  box.innerHTML = list.length
    ? list
        .map(
          (b, i) =>
            '<div class="bmrow"><span class="t" title="' +
            escapeHtml(b.url) +
            '">' +
            escapeHtml(b.title || b.url) +
            '</span><button class="x" data-i="' +
            i +
            '">删</button></div>',
        )
        .join('')
    : '<p class="tip">还没有书签。导入别家的 HTML，或者在任何页面按 Ctrl+D。</p>';
  box.querySelectorAll('.x').forEach((btn) => {
    btn.addEventListener('mousedown', async (e) => {
      e.preventDefault();
      const i = Number(btn.dataset.i);
      const next = (state.cfg.bookmarks || []).slice();
      next.splice(i, 1);
      state.cfg = await window.shu.saveSettings({ bookmarks: next });
      renderBookmarks();
      renderBmList();
    });
  });
}

async function importBookmarks() {
  const r = await window.shu.bmImport();
  if (!r || !r.ok) {
    if (r && r.reason && r.reason !== 'cancel') note('导入失败：' + r.reason);
    return;
  }
  const items = r.items || [];
  if (!items.length) {
    note('这个文件里没有找到书签');
    return;
  }
  const cfg = state.cfg || (await window.shu.getSettings());
  const merged = (cfg.bookmarks || []).slice();
  const seen = new Set(merged.map((b) => b.url));
  let added = 0;
  items.forEach((it) => {
    if (seen.has(it.url)) return;
    seen.add(it.url);
    merged.push(it);
    added += 1;
  });
  state.cfg = await window.shu.saveSettings({ bookmarks: merged.slice(0, 2000) });
  renderBookmarks();
  renderBmList();
  note('导入 ' + added + ' 条，共 ' + (state.cfg.bookmarks || []).length + ' 条');
}

async function exportBookmarks() {
  const cfg = state.cfg || (await window.shu.getSettings());
  const r = await window.shu.bmExport(cfg.bookmarks || []);
  note(r && r.ok ? '已导出' : '未导出：' + ((r && r.reason) || '未知'));
}

/* ---------------- 手势映射设置 ---------------- */

let gestRows = [];

function renderGestRows() {
  const box = $('gestRows');
  if (!box) return;
  box.innerHTML = gestRows
    .map(
      (g, i) =>
        '<div class="gestrow"><input class="gp" data-i="' +
        i +
        '" maxlength="3" placeholder="lr" value="' +
        escapeHtml(g.pattern || '') +
        '" /><select class="ga" data-i="' +
        i +
        '">' +
        GESTURE_OPTS.map(
          (o) => '<option value="' + o[0] + '"' + (o[0] === g.action ? ' selected' : '') + '>' + o[1] + '</option>',
        ).join('') +
        '</select><button class="ghost gx" data-i="' +
        i +
        '">删</button></div>',
    )
    .join('');
  box.querySelectorAll('.gp').forEach((inp) => {
    inp.addEventListener('input', () => {
      gestRows[Number(inp.dataset.i)].pattern = inp.value.toLowerCase().replace(/[^lrud]/g, '').slice(0, 3);
      if (inp.value !== gestRows[Number(inp.dataset.i)].pattern) inp.value = gestRows[Number(inp.dataset.i)].pattern;
    });
  });
  box.querySelectorAll('.ga').forEach((sel) => {
    sel.addEventListener('change', () => {
      gestRows[Number(sel.dataset.i)].action = sel.value;
    });
  });
  box.querySelectorAll('.gx').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      gestRows.splice(Number(btn.dataset.i), 1);
      renderGestRows();
    });
  });
}

const GESTURE_OPTS = [
  ['back', '后退'],
  ['forward', '前进'],
  ['top', '到页顶'],
  ['bottom', '到页底'],
  ['closeTab', '关标签'],
  ['newTab', '新标签'],
  ['reload', '刷新'],
  ['reopen', '恢复关闭的标签'],
];

function gestRowsFromMap(map) {
  const rows = Object.keys(map || {}).map((k) => ({ pattern: k, action: map[k] }));
  if (!rows.length) {
    rows.push({ pattern: 'dr', action: 'closeTab' }, { pattern: 'ur', action: 'newTab' }, { pattern: 'ud', action: 'reload' });
  }
  return rows;
}

async function saveGestures() {
  const map = {};
  gestRows.forEach((g) => {
    if (g.pattern && g.action) map[g.pattern] = g.action;
  });
  state.cfg = await window.shu.saveSettings({ gesturesMap: map });
  await window.shu.gestureSet((state.cfg && state.cfg.gestures) !== false);
  const hint = $('gestHint');
  if (hint) hint.textContent = '已保存 ' + Object.keys(map).length + ' 条，现有页面立即生效';
}

/* ---------------- 视口 ---------------- */



/**
 * 每个标签页持有自己的 webview，切标签只切显示、不重建、不重载。
 * 早期版本每次切换都销毁重建，等于每切一次就重新加载一次站点——那是纯浪费。
 */

// 这两项由设置页决定，改完立即生效
let MAX_CONCURRENT_LOADS = 3;
// 保留多少个后台页的合成层：留得越多，切回去越不用重建 surface
let WARM_KEEP = 8;
let activeLoads = 0;
const loadQueue = [];

function pumpQueue() {
  while (activeLoads < MAX_CONCURRENT_LOADS && loadQueue.length) {
    const job = loadQueue.shift();
    activeLoads += 1;
    Promise.resolve()
      .then(job)
      .catch(() => {})
      .finally(() => {
        activeLoads -= 1;
        pumpQueue();
      });
  }
}

function enqueueLoad(fn) {
  return new Promise((resolve) => {
    loadQueue.push(() => fn().then(resolve, resolve));
    pumpQueue();
  });
}

function ensureView(tab, initialUrl) {
  const wantMode = tab.mode;
  if (tab.view && tab.view.isConnected && tab.viewMode === wantMode) return tab.view;

  if (tab.view) {
    try {
      tab.view.remove();
    } catch {
      /* 已脱离文档 */
    }
    tab.view = null;
  }

  const wv = document.createElement('webview');
  wv.setAttribute('src', initialUrl || 'about:blank');
  const profileForView = profileOf(wantMode);
  // 无痕标签：'ghost' 不带 persist 前缀，Electron 就按内存会话处理，退出即消失
  wv.setAttribute('partition', tab.ghost ? 'ghost' : profileForView.partition || 'persist:shu-core');
  wv.setAttribute('allowpopups', '');
  const profile = profileOf(wantMode);
  if (profile.ua) wv.setAttribute('useragent', profile.ua);
  wv.style.display = 'none';

  bindView(tab, wv);
  $('viewport').appendChild(wv);

  tab.view = wv;
  tab.viewMode = wantMode;
  tab.loadedUrl = '';
  // 新视图还没 dom-ready：这两个标记必须清掉。
  // 不清的话，_viewReady 会沿用上一个视图的 true，导致 loadURL 直接抛
  // 「WebView must be attached…」，表现就是点了剖面按钮页面不换、高亮也不动；
  // _docHooked 沿用 true 则新会话永远不挂文档缓存，缓存静默失效。
  tab._viewReady = false;
  tab._docHooked = false;
  return wv;
}

function bindView(tab, wv) {
  const isActive = () => state.activeId === tab.id;

  wv.addEventListener('page-title-updated', (e) => {
    tab.title = e.title;
    renderTabs();
  });
  // 页内查找的计数只画在查找条上，不碰标签渲染
  wv.addEventListener('found-in-page', (e) => {
    if (isActive()) onFoundInPage(e);
  });
  wv.addEventListener('media-started-playing', () => {
    tab.playing = true;
  });
  wv.addEventListener('media-paused', () => {
    tab.playing = false;
  });
  wv.addEventListener('did-navigate', (e) => {
    tab.url = e.url;
    tab.loadedUrl = e.url;
    if (e.url && e.url !== 'about:blank') tab._committed = true;
    if (isActive() && document.activeElement !== $('addr')) $('addr').value = displayUrl(e.url);
    saveSessionSoon();
  });
  wv.addEventListener('did-navigate-in-page', (e) => {
    tab.url = e.url;
    // 站内 JS 跳转（登录重定向最常见）也要算「已加载」，否则每次切回来都被当成没载过
    tab.loadedUrl = e.url;
    if (e.url && e.url !== 'about:blank') tab._committed = true;
    if (isActive() && document.activeElement !== $('addr')) $('addr').value = displayUrl(e.url);
  });
  wv.addEventListener('dom-ready', () => {
    tab._viewReady = true;
    // page-title-updated 偶尔会早于 tab 对象接管（新开标签最常见）而丢事件，
    // 结果标签页一直挂着 t<时间戳> 的占位名。dom-ready 时补读一次。
    try {
      const ttl = wv.getTitle();
      if (ttl && ttl !== tab.title) {
        tab.title = ttl;
        renderTabs();
      }
    } catch {
      /* ignore */
    }
    // 文档缓存挂在这个 webContents 上：之后的主文档导航会先看本地有没有新鲜副本
    if (!tab._docHooked) {
      tab._docHooked = true;
      try {
        const wcId = wv.getWebContentsId();
        window.shu.docAttach(wcId);
      } catch {
        /* 拿不到 id 就算了，不影响加载 */
      }
    }
    if (isStart(tab.url)) paintFreq(wv);
    // 清理「高速下载 / 下载器」按钮，原位换普通下载
    if (state.guardScript) {
      wv.executeJavaScript(state.guardScript).catch(() => {});
    }
    // 把上一个剖面里的 localStorage 写回来，然后重载一次让页面按新值启动
    const mig = tab._lsMig;
    if (mig && !mig.done) {
      mig.done = true;
      const keys = Object.keys(mig.data || {});
      if (keys.length) {
        const json = JSON.stringify(mig.data);
        wv.executeJavaScript(
          '(()=>{try{const d=' +
            json +
            ';let n=0;for(const k in d){try{localStorage.setItem(k,d[k]);n+=1}catch(e){}}return n}catch(e){return 0}})()',
        )
          .then((n) => {
            if (n > 0) {
              tab._lsReload = true;
              try {
                wv.reload();
              } catch {
                /* 视图已换 */
              }
            }
          })
          .catch(() => {});
      }
    }
    if (tab._loadT0) tab._domMs = Math.round(performance.now() - tab._loadT0);
    // 骨架只负责「别白屏」，页面 DOM 就绪就撤掉
    setTimeout(() => {
      if (state.skelEl && state.activeId === tab.id) clearSnapshot();
    }, 90);
  });
  wv.addEventListener('did-start-loading', () => {
    tab._loading = true;
    if (isActive()) $('statusLoad').textContent = '加载中';
  });
  wv.addEventListener('did-stop-loading', () => {
    tab._loading = false;
    if (tab._loadT0) tab._loadMs = Math.round(performance.now() - tab._loadT0);
    if (isActive() && tab._loadMs != null) {
      $('statusLoad').textContent = '加载 ' + tab._loadMs + ' ms';
    }
    dropSnapshot(tab);
    scheduleSnapshot(tab, wv);
    recordVisit(tab);
    maybeAutoDetect(tab);
  });
  wv.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3) return;
    if (isActive()) $('statusLoad').textContent = '加载失败 ' + e.errorCode;
    dropSnapshot(tab);
  });
  // 页面内手势脚本只把动作名抛过来，这边只做「动作」，不碰网络
  // （页面里的绑定在 main.js 的 installGesture，经 shell:gesture 转发）
}

/** 只画骨架、不建视图：新标签切过来时先有东西看 */
function showShellSkeleton(url) {
  clearSnapshot();
  const box = $('viewport');
  const skel = document.createElement('div');
  skel.className = 'skel';
  skel.innerHTML = '<div class="skelbar"></div><div class="skelbody"></div>';
  skel.querySelector('.skelbar').textContent = hostOf(url) || '';
  box.appendChild(skel);
  state.skelEl = skel;
  setTimeout(() => {
    if (state.skelEl === skel) {
      skel.remove();
      state.skelEl = null;
    }
  }, 3000);
}

/** 快照层：只有当前标签显示，命中内存缓存时只做一次 DOM 插入 */
function showSnapshot(tab, url) {
  clearSnapshot();
  if (!url || isStart(url)) return;
  if (!state.cfg.snapshots) return;
  // 页面已经画出来过，就别用快照/骨架盖上去
  if (tab._committed && sameUrl(tab.loadedUrl, url)) return;

  const box = $('viewport');
  const t0 = tab._navT0 || performance.now();
  const key = snapKey(url);
  const cached = state.snapCache.get(key);

  if (cached) {
    cached.classList.remove('gone');
    box.appendChild(cached);
    state.snapEl = cached;
    state.snapOwner = tab.id;
    requestAnimationFrame(() => {
      tab._snapMs = (performance.now() - t0).toFixed(1);
      if (state.activeId === tab.id) $('statusSnap').textContent = '快照 ' + tab._snapMs + ' ms';
    });
    return;
  }

  const img = document.createElement('img');
  img.className = 'snapimg';
  box.appendChild(img);
  state.snapEl = img;
  state.snapOwner = tab.id;

  // 冷启动没有快照：先铺一层骨架，别给白屏
  const skel = document.createElement('div');
  skel.className = 'skel';
  skel.innerHTML = '<div class="skelbar"></div><div class="skelbody"></div>';
  skel.querySelector('.skelbar').textContent = hostOf(url) || '';
  box.insertBefore(skel, img);
  state.skelEl = skel;

  window.shu
    .snapGet(url)
    .then((r) => {
      if (state.snapEl !== img) return;
      if (!r || !r.ok) {
        img.remove();
        state.snapEl = null;
        if (state.activeId === tab.id) $('statusSnap').textContent = '快照 无';
        return;
      }
      if (state.skelEl) {
        state.skelEl.remove();
        state.skelEl = null;
      }
      img.src = r.dataUrl;
      img.onload = () => {
        const ms = Math.round(performance.now() - t0);
        tab._snapMs = ms;
        tab._snapCold = true;
        if (state.activeId === tab.id) $('statusSnap').textContent = '快照 ' + ms + ' ms（冷读）';
        state.snapCache.set(key, img);
      };
    })
    .catch(() => img.remove());
}

function clearSnapshot() {
  if (state.skelEl) {
    state.skelEl.remove();
    state.skelEl = null;
  }
  const el = state.snapEl;
  state.snapEl = null;
  state.snapOwner = null;
  if (el) {
    el.classList.add('gone');
    setTimeout(() => el.remove(), 320);
  }
  $('viewport')
    .querySelectorAll('.snapimg')
    .forEach((n) => {
      if (n !== el) n.remove();
    });
}

function dropSnapshot(tab) {
  if (state.snapOwner && state.snapOwner !== tab.id) return;
  clearSnapshot();
}

/** 当前页优先：其它还在加载的后台标签先停，让出带宽；它们被点开时再续 */
function preemptOthers(tab) {
  state.tabs.forEach((t) => {
    // 只暂停「还没画出内容」的后台加载：白页的暂停是零损失，
    // 已经显示出来的页面绝不打断（打断等于丢滚动位置、丢进度）。
    if (t === tab || !t._loading || t._committed) return;
    try {
      t.view.stop();
    } catch {
      /* ignore */
    }
    t._loading = false;
    t._preempted = t.url;
    t.loadedUrl = '';
  });
}

function showTab(tab) {
  const warm = (state.warm = state.warm || []);
  // 最近两个标签保留合成层：从后台切回来不用重建 surface（重一次几十毫秒）
  const keep = new Set([tab.id, ...warm.filter((x) => x !== tab.id).slice(0, WARM_KEEP)]);

  state.tabs.forEach((t) => {
    if (!t.view) return;
    if (t.id === tab.id) {
      if (t.view.style.display !== 'flex') t.view.style.display = 'flex';
      if (t.view.style.zIndex !== '3') t.view.style.zIndex = '3';
      if (t.view.style.pointerEvents !== 'auto') t.view.style.pointerEvents = 'auto';
    } else if (keep.has(t.id)) {
      if (t.view.style.display !== 'flex') t.view.style.display = 'flex';
      if (t.view.style.zIndex !== '1') t.view.style.zIndex = '1';
      if (t.view.style.pointerEvents !== 'none') t.view.style.pointerEvents = 'none';
    } else if (t.view.style.display !== 'none') {
      t.view.style.display = 'none';
    }
  });

  state.warm = [tab.id, ...warm.filter((x) => x !== tab.id)].slice(0, WARM_KEEP + 1);
  state.visibleId = tab.id;
  window.__shutest = state.warm;

  // 前台页立刻解冻；后台页过一个延迟再冻，避免刚切走又切回来来回折腾
  thawTab(tab);
  scheduleFreeze();
}

/* ---------------- 外观：配色和 Logo 直接改 CSS 变量 ---------------- */

function applyBranding(b) {
  const brand = b || {};
  const root = document.documentElement;
  if (brand.accent) root.style.setProperty('--brass', brand.accent);
  if (brand.bg) root.style.setProperty('--bg', brand.bg);
  if (brand.ink) root.style.setProperty('--ink', brand.ink);
  const logo = brand.logo || '枢';
  document.title = logo;
  const mark = document.querySelector('.tab-new');
  if (mark) mark.title = '新标签页 · ' + logo;
  state.brand = brand;
}

/* ---------------- 使用习惯（首页推荐） ---------------- */

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function paintFreq(wv) {
  window.shu
    .usageTop(12)
    .then((list) => {
      if (!wv || !wv.isConnected || !list || !list.length) return;
      const html = list
        .slice(0, 12)
        .map(
          (it) =>
            '<a href="' + escapeHtml(it.url) + '"><b>' + escapeHtml(it.title || it.host) + '</b><span>' +
            escapeHtml(it.host) + ' · ' + it.c + ' 次</span></a>',
        )
        .join('');
      wv.executeJavaScript(
        '(function(){var b=document.getElementById("freq");var box=document.getElementById("freqbox");' +
          'if(!b||!box)return;b.innerHTML=' + JSON.stringify(html) + ';box.hidden=false;})()',
      ).catch(() => {});
    })
    .catch(() => {});
}

function recordVisit(tab) {
  if (!tab || isStart(tab.url) || !/^https?:/i.test(tab.url)) return;
  if (tab._usageKey === tab.url) return;
  tab._usageKey = tab.url;
  window.shu.usageVisit(tab.url, tab.title || '').catch(() => {});
}

/* ---------------- 拦截台账 ---------------- */

async function renderAdHits() {
  const box = $('adHits');
  if (!box || !window.shu.adHits) return;
  let data;
  try {
    data = await window.shu.adHits();
  } catch {
    return;
  }
  const hits = (data && data.hits) || [];
  box.innerHTML = '';
  if (!hits.length) {
    const empty = document.createElement('div');
    empty.className = 'subtip';
    empty.textContent = '还没有拦截记录。打开一个带广告的页面，这里会逐条列出命中了什么。';
    box.appendChild(empty);
    return;
  }
  hits.slice(0, 20).forEach((h) => {
    const row = document.createElement('div');
    row.className = 'hitrow';
    let host = h.url;
    try {
      host = new URL(h.url).hostname;
    } catch {
      /* 保留原串 */
    }
    row.innerHTML =
      '<span class="h-time"></span><span class="h-host"></span><span class="h-why"></span>';
    const d = new Date(h.at);
    row.querySelector('.h-time').textContent =
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    row.querySelector('.h-host').textContent = host;
    row.querySelector('.h-host').title = h.url;
    row.querySelector('.h-why').textContent = h.reason + (h.name ? ' · ' + h.name : '') + ' · ' + h.type;
    box.appendChild(row);
  });
  if (hits.length > 20) {
    const more = document.createElement('div');
    more.className = 'subtip';
    more.textContent = '只显示最近 20 条，共 ' + hits.length + ' 条';
    box.appendChild(more);
  }
}

/* ---------------- 规则订阅 ---------------- */

async function renderSubs() {
  const box = $('subsList');
  if (!box || !window.shu.subsList) return;
  let data;
  try {
    data = await window.shu.subsList();
  } catch {
    return;
  }
  const items = (data && data.items) || [];
  const builtin = (data && data.builtin) || [];
  box.innerHTML = '';

  if (!items.length) {
    const tip = document.createElement('div');
    tip.className = 'subtip';
    tip.textContent = '还没有订阅。下面三个是国内最常用的公开规则源，点一下即可加入：';
    box.appendChild(tip);
    builtin.forEach((b) => {
      const btn = document.createElement('button');
      btn.className = 'subchip';
      btn.textContent = '＋ ' + b.name;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '正在拉取…';
        const r = await window.shu.subsAdd(b.url);
        if (r && r.ok) {
          const list = await window.shu.subsList();
          const hit = ((list && list.items) || []).find((x) => x.url === b.url);
          if (hit) await window.shu.subsUpdate(hit.id);
        }
        await renderSubs();
      });
      box.appendChild(btn);
    });
  }

  items.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'subrow';
    const when = it.updatedAt ? new Date(it.updatedAt).toLocaleDateString('zh-CN') : '未下载';
    row.innerHTML =
      '<label class="sw"><input type="checkbox" ' + (it.enabled ? 'checked' : '') + ' /></label>' +
      '<span class="nm"></span>' +
      '<span class="meta">' + (it.count || 0) + ' 条 · ' + when + '</span>' +
      '<button class="ghost" data-act="up">更新</button>' +
      (it.builtin ? '' : '<button class="ghost" data-act="del">删除</button>');
    row.querySelector('.nm').textContent = it.name || it.url;
    row.querySelector('.nm').title = it.url;
    row.querySelector('input').addEventListener('change', async (e) => {
      await window.shu.subsToggle(it.id, e.target.checked);
      await renderSubs();
    });
    row.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', async () => {
        b.disabled = true;
        if (b.dataset.act === 'up') {
          b.textContent = '更新中…';
          const r = await window.shu.subsUpdate(it.id);
          if (!r || !r.ok) b.textContent = '失败：' + ((r && r.reason) || '网络');
          else if (r.notModified) b.textContent = '没变 ' + r.elapsed + 'ms';
        } else {
          await window.shu.subsRemove(it.id);
        }
        await renderSubs();
      });
    });
    box.appendChild(row);
  });

  const total = (data && data.total) || 0;
  $('subsTotal').textContent = items.length ? '生效规则 ' + total + ' 条（按域名后缀与路径片段匹配）' : '未启用订阅时只用内置域名表';
}

/* ---------------- 收藏栏 ---------------- */

function renderBookmarks() {
  const bar = $('bmbar');
  if (!bar) return;
  const list = (state.cfg && state.cfg.bookmarks) || [];
  bar.innerHTML = '';
  if (!list.length) {
    const empty = document.createElement('span');
    empty.className = 'bm-empty';
    empty.textContent = '还没有收藏';
    bar.appendChild(empty);
  } else {
    list.forEach((b) => {
      const chip = document.createElement('span');
      chip.className = 'bm';
      chip.title = b.url;
      chip.innerHTML = '<i class="dot"></i><span class="t"></span><span class="x">×</span>';
      chip.querySelector('.t').textContent = b.title || b.url;
      chip.addEventListener('click', (e) => {
        if (e.target.classList.contains('x')) {
          patchCfg({ bookmarks: list.filter((x) => x.url !== b.url) });
          return;
        }
        if (e.ctrlKey || e.metaKey || e.button === 1) {
          addTab(b.url, 'speed');
        } else {
          navigate(b.url);
        }
      });
      bar.appendChild(chip);
    });
  }
  const add = document.createElement('button');
  add.className = 'bm-add';
  add.textContent = '＋ 收藏当前页';
  add.addEventListener('click', addBookmark);
  bar.appendChild(add);
}

function addBookmark() {
  const tab = activeTab();
  if (!tab || isStart(tab.url) || !/^(https?|file):/i.test(tab.url)) {
    $('statusLoad').textContent = '这一页不能收藏';
    return;
  }
  const list = [...((state.cfg && state.cfg.bookmarks) || [])];
  if (list.some((b) => b.url === tab.url)) {
    $('statusLoad').textContent = '已经收藏过了';
    return;
  }
  list.push({ title: (tab.title || tab.url).slice(0, 60), url: tab.url });
  patchCfg({ bookmarks: list });
}

/* ---------------- 内置下载条 ---------------- */

const DLS = new Map();

function onDownload(p) {
  if (!p || !p.id) return;
  DLS.set(p.id, p);
  renderDownloads();
  if (p.state === 'completed' || p.state === 'cancelled' || p.state === 'interrupted') {
    setTimeout(() => {
      DLS.delete(p.id);
      renderDownloads();
    }, 9000);
  }
}

function fmtSize(n) {
  if (!n || n < 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function renderDownloads() {
  const bar = $('dlbar');
  if (!bar) return;
  const items = [...DLS.values()];
  if (!items.length) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const d = items[items.length - 1];
  const pct = d.total > 0 ? Math.min(100, Math.round((d.received / d.total) * 100)) : d.state === 'completed' ? 100 : 0;
  const label =
    d.state === 'completed'
      ? '已完成'
      : d.state === 'cancelled'
        ? '已取消'
        : d.state === 'interrupted'
          ? '中断'
          : pct + '%';
  bar.hidden = false;
  bar.innerHTML =
    '<span class="name"></span>' +
    '<div class="track"><div class="fill" style="width:' + pct + '%"></div></div>' +
    '<span class="meta">' + label + ' · ' + fmtSize(d.received) + (d.total > 0 ? ' / ' + fmtSize(d.total) : '') + '</span>' +
    '<span class="spacer"></span>' +
    (d.state === 'completed'
      ? '<button data-act="show">打开文件夹</button>'
      : '<button data-act="cancel">取消</button>') +
    '<button data-act="close">×</button>';
  bar.querySelector('.name').textContent = d.name || '下载';
  bar.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', async () => {
      if (b.dataset.act === 'close') {
        DLS.delete(d.id);
        renderDownloads();
        return;
      }
      await window.shu.downloadAction(d.id, b.dataset.act);
      if (b.dataset.act === 'cancel') {
        DLS.delete(d.id);
        renderDownloads();
      }
    });
  });
}

/* ---------------- 工具箱 ---------------- */

function openTools() {
  $('tools').hidden = false;
  updateToolStat();
  renderExt();
  renderBmList();
  renderSniff();
}

/* ---------------- 资源嗅探（1.10.0） ---------------- */

const sniffState = { wcId: 0, drm: '', pageUrl: '', items: [], prog: {} };

function sniffSize(n) {
  const v = Number(n) || 0;
  if (!v) return '大小未报';
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return Math.round(v / 1024) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
}

function sniffKindName(kind) {
  return { video: '视频', audio: '音频', hls: 'HLS', dash: 'DASH' }[kind] || kind;
}

function renderSniff() {
  const box = $('sniffList');
  const stat = $('sniffStat');
  if (!box) return;
  const tab = activeTab();
  const on = !!(state.cfg && state.cfg.sniff);
  if ($('sniffOn')) $('sniffOn').checked = on;
  if (!on) {
    if (stat) stat.textContent = '未开启';
    box.innerHTML = '<div class="sniffempty">打开上面的开关，再刷新页面，页面里的流会出现在这里。</div>';
    return;
  }
  if (!tab || !tab.view) {
    if (stat) stat.textContent = '当前标签没有页面';
    box.innerHTML = '';
    return;
  }
  const wcId = wcIdOf(tab);
  if (sniffState.wcId !== wcId) {
    sniffState.wcId = wcId;
    sniffState.items = [];
    sniffState.drm = '';
    window.shu.sniffList(wcId).then((r) => {
      if (!r) return;
      sniffState.items = r.items || [];
      sniffState.drm = r.drm || '';
      paintSniff();
    });
  }
  paintSniff();
}

function paintSniff() {
  const box = $('sniffList');
  const stat = $('sniffStat');
  if (!box) return;
  const items = sniffState.items || [];
  if (stat) {
    stat.textContent = items.length
      ? items.length + ' 条' + (sniffState.drm ? ' · 页面含 DRM' : '')
      : '还没嗅到东西';
  }
  if (!items.length) {
    box.innerHTML = '<div class="sniffempty">这个页面暂时没有可下的明文流。视频站请先点播放，让它真的开始加载。</div>';
    return;
  }
  box.innerHTML = items
    .map((it, i) => {
      const enc = it.encrypted;
      const prog = sniffState.prog[it.url];
      const stateText = prog ? prog.text : it.note || '';
      const badge = enc ? '<i class="enc">加密</i>' : '';
      return (
        '<div class="sniffrow" data-i="' + i + '">' +
        '<span class="k">' + escapeHtml(sniffKindName(it.kind)) + '</span>' +
        '<span class="n" title="' + escapeHtml(it.url) + '">' + escapeHtml(it.name) + '</span>' +
        badge +
        '<span class="sz">' + escapeHtml(sniffSize(it.size)) + '</span>' +
        (stateText ? '<span class="st">' + escapeHtml(stateText) + '</span>' : '') +
        '<button class="ghost sdl" data-i="' + i + '"' + (enc ? ' disabled title="加密流不提供下载"' : '') + '>下载</button>' +
        '<button class="ghost scp" data-i="' + i + '">复制直链</button>' +
        '</div>'
      );
    })
    .join('');
  box.querySelectorAll('.sdl').forEach((b) => {
    b.addEventListener('click', () => sniffDownload(Number(b.dataset.i)));
  });
  box.querySelectorAll('.scp').forEach((b) => {
    b.addEventListener('click', () => {
      const it = sniffState.items[Number(b.dataset.i)];
      if (!it) return;
      try {
        navigator.clipboard.writeText(it.url);
        note('直链已复制');
      } catch {
        note('复制失败');
      }
    });
  });
}

async function sniffDownload(i) {
  const it = sniffState.items[i];
  const tab = activeTab();
  if (!it || !tab) return;
  const r = await window.shu.sniffDownload({
    wcId: sniffState.wcId || wcIdOf(tab),
    url: it.url,
    mime: it.mime || '',
    pageUrl: tab.url,
  });
  if (!r) return;
  if (!r.ok) {
    note(r.reason || '下载失败');
    return;
  }
  if (r.direct) {
    note('已加到下载条：' + (r.name || '媒体文件'));
    const bar = $('dlbar');
    if (bar && bar.hidden) renderDownloads();
    if (bar) bar.hidden = false;
  } else if (r.async) {
    sniffState.prog[it.url] = { text: '准备中' };
    paintSniff();
  }
}

function onSniffProgress(p) {
  if (!p || !p.url) return;
  if (p.state === 'progress') {
    sniffState.prog[p.url] = { text: '下载 ' + p.done + '/' + p.total };
  } else if (p.state === 'start') {
    sniffState.prog[p.url] = { text: '开始下载 ' + (p.name || '') };
  } else if (p.state === 'done') {
    sniffState.prog[p.url] = { text: '已存 ' + sniffSize(p.bytes) };
    note('已保存 ' + p.segments + ' 片，' + sniffSize(p.bytes));
    renderSniff();
  } else if (p.state === 'error') {
    delete sniffState.prog[p.url];
    note('下载中断：' + (p.message || '未知原因'));
    renderSniff();
    return;
  }
  if ($('tools') && !$('tools').hidden) paintSniff();
}

/** 扩展列表：装了什么、跑在哪个分区、是哪个生态的包 */
async function renderExt() {
  const box = $('extList');
  if (!box) return;
  let r = null;
  try {
    r = await window.shu.extList();
  } catch {
    return;
  }
  if (!r || !r.items) return;
  if (!r.items.length) {
    box.innerHTML = '<div class="extempty">还没装扩展。点「装扩展包」选 .crx / .xpi / .zip。</div>';
    return;
  }
  box.innerHTML = r.items
    .map((it) => {
      const kind = it.kind === 'firefox' ? 'Firefox 包（已转换）' : 'Chromium 包';
      const state = it.enabled ? '已启用' : '已停用';
      const err = it.lastError
        ? '<div class="exterr">装载失败：' + escapeHtml(it.lastError).slice(0, 160) + '</div>'
        : '';
      const notes = (it.notes || []).length
        ? '<div class="extnote">' + escapeHtml(it.notes.join('；')).slice(0, 200) + '</div>'
        : '';
      return (
        '<div class="extrow" data-id="' + escapeHtml(it.id) + '" data-on="' + (it.enabled ? '1' : '0') + '">' +
        '<div class="extmeta">' +
        '<div class="extname">' + escapeHtml(it.name) + '<span class="extver">' + escapeHtml(it.version) + '</span></div>' +
        '<div class="extsub">MV' + it.mv + ' · ' + kind + ' · ' + state + '</div>' +
        notes +
        err +
        '</div>' +
        '<div class="extacts">' +
        '<button class="ghost" data-act="toggle">' + (it.enabled ? '停用' : '启用') + '</button>' +
        '<button class="ghost" data-act="reveal">目录</button>' +
        '<button class="ghost" data-act="remove">卸载</button>' +
        '</div></div>'
      );
    })
    .join('');

  box.querySelectorAll('.extrow').forEach((row) => {
    const id = row.dataset.id;
    row.querySelectorAll('button[data-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        btn.disabled = true;
        try {
          if (act === 'toggle') {
            await window.shu.extToggle(id, row.dataset.on !== '1');
          } else if (act === 'remove') {
            if (!confirm('卸载这个扩展？')) return;
            await window.shu.extRemove(id);
          } else if (act === 'reveal') {
            await window.shu.extReveal(id);
            return;
          }
        } finally {
          btn.disabled = false;
        }
        renderExt();
      });
    });
  });

  const parts = (r.partitions || []).filter((p) => p.live > 0);
  if (parts.length) {
    box.insertAdjacentHTML(
      'beforeend',
      '<div class="extfoot">已在 ' + parts.length + ' 个分区生效（' + escapeHtml(parts.map((p) => p.partition.replace('persist:', '')).join(' / ')) + '）</div>',
    );
  }
}

function updateToolStat() {
  const tab = activeTab();
  if (!tab) return;
  const z = Math.round((tab._zoom || 1) * 100);
  const marks = [];
  if (tab._dark) marks.push('夜间');
  if (tab._noImg) marks.push('无图');
  $('toolStat').textContent = '缩放 ' + z + '%' + (marks.length ? ' · ' + marks.join(' · ') : '');
}

function setZoom(next) {
  const tab = activeTab();
  if (!tab || !tab.view) return;
  const z = Math.min(2.5, Math.max(0.5, next));
  try {
    tab.view.setZoomFactor(z);
  } catch {
    /* 视图还没就绪 */
  }
  tab._zoom = z;
  updateToolStat();
}

async function toggleCss(tab, which, css) {
  if (!tab || !tab.view) return;
  const keyName = '_' + which + 'Key';
  try {
    if (tab[keyName]) {
      await tab.view.removeInsertedCSS(tab[keyName]);
      tab[keyName] = null;
      tab['_' + which] = false;
    } else {
      tab[keyName] = await tab.view.insertCSS(css);
      tab['_' + which] = true;
    }
  } catch {
    /* 注入失败就当没点 */
  }
  updateToolStat();
}

function bindTools() {
  const extInstall = $('extInstall');
  if (extInstall) {
    const after = async (r) => {
      if (!r || !r.ok) {
        if (r && r.reason && r.reason !== 'cancel') alert('装不上：' + (r.error || r.reason));
        return;
      }
      const bad = (r.report || []).length;
      if (bad) alert('扩展已装好，但有 ' + bad + ' 个分区挂载失败，换个页面再看一次。');
      renderExt();
    };
    extInstall.addEventListener('click', async () => {
      extInstall.disabled = true;
      try {
        after(await window.shu.extInstall());
      } finally {
        extInstall.disabled = false;
      }
    });
    $('extInstallDir').addEventListener('click', async () => after(await window.shu.extInstallDir()));
    $('extStoreChrome').addEventListener('click', () => window.shu.extStore('chrome'));
    $('extStoreEdge').addEventListener('click', () => window.shu.extStore('edge'));
    $('extStoreFirefox').addEventListener('click', () => window.shu.extStore('firefox'));
  }
  $('tlZoomIn').addEventListener('click', () => {
    const tab = activeTab();
    setZoom((tab && tab._zoom ? tab._zoom : 1) + 0.1);
  });
  $('tlZoomOut').addEventListener('click', () => {
    const tab = activeTab();
    setZoom((tab && tab._zoom ? tab._zoom : 1) - 0.1);
  });
  $('tlZoomReset').addEventListener('click', () => setZoom(1));
  $('tlDark').addEventListener('click', () => {
    const tab = activeTab();
    toggleCss(
      tab,
      'dark',
      'html{filter:invert(1) hue-rotate(180deg) !important;background:#111 !important}' +
        'img,video,picture,canvas,svg,iframe{filter:invert(1) hue-rotate(180deg) !important}',
    );
  });
  $('tlNoImg').addEventListener('click', () => {
    const tab = activeTab();
    toggleCss(tab, 'noImg', 'img,picture,video,canvas{visibility:hidden !important}');
  });
  $('tlSource').addEventListener('click', async () => {
    const tab = activeTab();
    if (!tab || !/^https?:/i.test(tab.url)) {
      $('toolStat').textContent = '当前页没有可看的源码';
      return;
    }
    $('toolStat').textContent = '取源码…';
    const r = await window.shu.viewSource(tab.url);
    if (r && r.ok) addTab(r.file, 'speed');
    else $('toolStat').textContent = '取源码失败：' + ((r && r.reason) || '未知');
  });
  $('tlDevtools').addEventListener('click', () => {
    const tab = activeTab();
    if (tab && tab.view) tab.view.openDevTools();
  });
  $('tlFull').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  });
  $('tlClearDoc').addEventListener('click', async () => {
    await window.shu.docClear();
    $('toolStat').textContent = '网页缓存已清空';
  });
  if ($('sniffOn')) {
    $('sniffOn').addEventListener('change', async () => {
      const on = $('sniffOn').checked;
      state.cfg.sniff = on;
      state.cfg = await window.shu.saveSettings({ sniff: on });
      const tab = activeTab();
      sniffState.items = [];
      sniffState.drm = '';
      if (on && tab && tab.view) {
        // 已经开着调试的话，让主进程补一次 Network.enable；随后刷一次当前页
        note('嗅探已开，正在重载当前页以抓全量流');
        try {
          tab.view.reload();
        } catch {
          /* ignore */
        }
      } else {
        note(on ? '嗅探已开' : '嗅探已关');
      }
      renderSniff();
    });
  }
  if ($('sniffRefresh')) $('sniffRefresh').addEventListener('click', () => {
    const tab = activeTab();
    if (!tab || !tab.view) return;
    sniffState.wcId = wcIdOf(tab);
    window.shu.sniffList(sniffState.wcId).then((r) => {
      if (!r) return;
      sniffState.items = r.items || [];
      sniffState.drm = r.drm || '';
      paintSniff();
    });
  });
  if ($('sniffClear')) $('sniffClear').addEventListener('click', async () => {
    const tab = activeTab();
    const wcId = sniffState.wcId || (tab && tab.view ? wcIdOf(tab) : 0);
    if (!wcId) return;
    sniffState.items = [];
    sniffState.prog = {};
    await window.shu.sniffClear(wcId);
    paintSniff();
  });
  $('tlShotView').addEventListener('click', shotViewport);
  $('tlShotFull').addEventListener('click', shotFull);
  $('bmImport').addEventListener('click', importBookmarks);
  $('bmExport').addEventListener('click', exportBookmarks);
  $('tlResetAd').addEventListener('click', async () => {
    await window.shu.adReset();
    $('toolStat').textContent = '广告计数已归零';
  });
}

/**
 * 冻结只停 CPU，不还内存（实测 1419→1390MB，基本没动）。
 * 真要还内存只有一条路：把这个标签的渲染进程整个卸掉，切回来再按 URL 重载。
 * 因为 store 里有这一页的副本，重载通常是一次本地交付，不是重新上网。
 */
let discardTimer = null;

function scheduleDiscard() {
  clearTimeout(discardTimer);
  discardTimer = setTimeout(runDiscard, 1500);
}

function runDiscard() {
  const cfg = state.cfg;
  if (!cfg.discard) return;
  const limit = Math.max(3, Number(cfg.maxLiveTabs) || 10);
  const live = state.tabs.filter((t) => t.view && !t._prerender);
  if (live.length <= limit) return;

  // 最久没被看过、且不在前台的先走
  const victims = live
    .filter((t) => t.id !== state.activeId)
    .sort((a, b) => (a._lastActive || 0) - (b._lastActive || 0))
    .slice(0, live.length - limit);

  for (const t of victims) {
    if (t._loading) continue;
    try {
      t.view.remove();
    } catch {
      /* 已经脱离文档 */
    }
    t.view = null;
    t.viewMode = null;
    t.loadedUrl = '';
    t._committed = false;
    t._discarded = true;
    t._frozen = false;
    state.warm = (state.warm || []).filter((x) => x !== t.id);
  }
}

/* ---------------- 后台标签冻结 ---------------- */

/**
 * 我们是用 z-index 假装「隐藏」的，Chromium 眼里这些页面全都可见，
 * 于是计时器、动画、轮询一个都不省——开十个标签就是十份开销。
 * 这里用 Page.setWebLifecycleState 真正把它们冻上，切回来再解冻。
 */
let freezeTimer = null;

function wcIdOf(tab) {
  try {
    return tab && tab.view ? tab.view.getWebContentsId() : 0;
  } catch {
    return 0;
  }
}

/** 轻提示：借用状态栏一行字，不弹窗、不打断（截图/导入导出这类一次性动作都用它） */
let noteTimer = null;
function note(text) {
  const bar = $('statusEngine');
  if (!bar) return;
  bar.textContent = String(text || '').slice(0, 80);
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    if (bar.textContent === String(text || '').slice(0, 80)) bar.textContent = '—';
  }, 5000);
}

function thawTab(tab) {
  const id = wcIdOf(tab);
  if (!id) return;
  tab._frozen = false;
  try {
    window.shu.setTabFrozen(id, false);
  } catch {
    /* ignore */
  }
}

function scheduleFreeze() {
  clearTimeout(freezeTimer);
  const wait = Math.max(3, Number(state.cfg.freezeAfterSec) || 20) * 1000;
  freezeTimer = setTimeout(() => {
    if (!state.cfg.tabFreeze) return;
    state.tabs.forEach((t) => {
      if (!t.view || t.id === state.activeId) return;
      if (t._frozen || !t._committed) return;
      const id = wcIdOf(t);
      if (!id) return;
      t._frozen = true;
      try {
        window.shu.setTabFrozen(id, true);
      } catch {
        t._frozen = false;
      }
    });
    scheduleDiscard();
  }, wait);
}

/** 当前标签页的加载直通，后台标签排队，最多 3 个并发，避免互相抢带宽 */
function loadTab(tab, url) {
  const fresh = !tab.view || !tab.view.isConnected || tab.viewMode !== tab.mode;
  const wv = ensureView(tab, fresh ? url : null);
  tab._discarded = false;
  tab._wantUrl = url;
  tab.loadedUrl = url;
  // 计时从真正发出导航那一刻起算。后台标签要排队（并发 3），
  // 把排队时间算进「加载 xx ms」会读出四万多毫秒这种数字，纯属自己吓自己。
  tab._loadMs = null;
  tab._loadT0 = null;

  // webview 未 dom-ready 时 loadURL 会直接抛错，此时改 src 属性同样能导航
  const run = () => {
    tab._loadT0 = performance.now();
    if (tab._viewReady) {
      try {
        wv.loadURL(url).catch(() => {});
      } catch {
        wv.setAttribute('src', url);
      }
    } else {
      try {
        wv.setAttribute('src', url);
      } catch {
        /* ignore */
      }
    }
  };

  if (state.activeId === tab.id) {
    // 当前页要开始下载了，这时才让后台白页让出带宽
    preemptOthers(tab);
    showSnapshot(tab, url);
    // 视图可能是新造的（换模式、首次载入），必须显式抬到前台，否则加载了也看不见
    showTab(tab);
    return run();
  }
  return enqueueLoad(run);
}

/** 页面稳定后抓一张 JPEG 存本地，下次回访用它换首屏 */
function scheduleSnapshot(tab, wv) {
  if (isStart(tab.url) || !/^https?:/i.test(tab.url)) return;
  const targetUrl = tab.url;
  setTimeout(async () => {
    try {
      if (!wv || !wv.isConnected || tab.url !== targetUrl) return;
      const image = await wv.capturePage();
      if (!image || image.isEmpty()) return;
      const dataUrl = image.toDataURL('image/jpeg', 0.55);
      await window.shu.snapPut(targetUrl, dataUrl);
      // 有过跳转的站点（www.bing.com → cn.bing.com）再存一份到原始地址上
      if (tab._reqUrl && snapKey(tab._reqUrl) !== snapKey(targetUrl)) {
        await window.shu.snapPut(tab._reqUrl, dataUrl);
      }

      // 顺手把已解码的图留在内存里：下次回访只需一次 DOM 插入
      const warm = document.createElement('img');
      warm.className = 'snapimg';
      warm.src = dataUrl;
      try {
        await warm.decode();
      } catch {
        return;
      }
      state.snapCache.set(snapKey(targetUrl), warm);
      if (tab._reqUrl && snapKey(tab._reqUrl) !== snapKey(targetUrl)) {
        state.snapCache.set(snapKey(tab._reqUrl), warm);
      }
      if (state.snapCache.size > 20) {
        const oldest = state.snapCache.keys().next().value;
        state.snapCache.delete(oldest);
      }
    } catch {
      /* 抓不到就算了，不影响浏览 */
    }
  }, 2600);
}

/* ---------------- 意图预载：把活提前干 ---------------- */

/**
 * 地址栏里输入的域名一旦成型，就在后台先把它下下来。
 * 用户按回车时页面往往已经就绪，点击到可见之间只有一个激活动作。
 * 同一时间只保留一个预载；预载用的是隐藏视图，不进标签栏。
 */
const PRERENDER_DELAY = 260;
let prerenderTimer = null;
let preconnectTimer = null;
let lastPreconnect = '';
const PRECONNECT_DELAY = 140;
let preTab = null;

function looksLikeUrl(text) {
  const raw = (text || '').trim();
  if (!raw || /\s/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(raw)) return raw;
  return '';
}

function dropPrerender() {
  clearTimeout(prerenderTimer);
  prerenderTimer = null;
  if (!preTab) return;
  const t = preTab;
  preTab = null;
  if (t.view) {
    try {
      t.view.remove();
    } catch {
      /* ignore */
    }
    t.view = null;
  }
}

/** 刷新是用户的明确意图：绕过文档缓存，这一次必须回源 */
function reloadActive() {
  const tab = activeTab();
  if (!tab || !tab.view) return;
  try {
    window.shu.docBypass(tab.view.getWebContentsId());
  } catch {
    /* 拿不到 id 就照常刷新 */
  }
  tab._loadT0 = performance.now();
  tab.loadedUrl = '';
  tab.view.reload();
}

function dropPrerenderTimerOnly() {
  clearTimeout(prerenderTimer);
  prerenderTimer = null;
}

/**
 * 鼠标停在链接上就是「可能要去」的信号。
 * 这里不抢地址栏预载：两者共用同一个隐藏视图，谁最后发起算谁的。
 * 限速 700ms 一次，防止鼠标划过一列链接就把带宽打满。
 */
let hoverTimer = null;
let hoverLastAt = 0;

function maybeHoverPreload(url) {
  state.hoverLog = state.hoverLog || [];
  state.hoverLog.push({ url: String(url).slice(0, 60), at: Math.round(performance.now()) });
  if (state.hoverLog.length > 20) state.hoverLog.shift();
  if (!state.cfg.hoverPreload) return;
  if (!/^https?:/i.test(url || '')) return;
  const act = activeTab();
  if (act && sameUrl(act.url, url)) return;
  if (preTab && sameUrl(preTab.url, url)) return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    const now = performance.now();
    if (now - hoverLastAt < 700) return;
    hoverLastAt = now;
    startPrerender(url, 15000);
  }, 150);
}

function startPrerender(url, ttl) {
  const active = activeTab();
  if (active && sameUrl(active.url, url)) return;
  dropPrerender();
  const tab = {
    id: 'pre-' + Date.now(),
    url,
    mode: 'speed',
    title: '',
    back: [],
    forward: [],
    _prerender: true,
  };
  ensureView(tab, url);
  tab.loadedUrl = url;
  tab._loadT0 = performance.now();
  preTab = tab;
  // 预载视图没人认领就自己退场，别长期占着内存和连接
  setTimeout(() => {
    if (preTab === tab) dropPrerender();
  }, typeof ttl === 'number' ? ttl : 60000);
}

/** 回车时如果预载的正是它，直接把视图收编成标签，不再发请求 */
function consumePrerender(url) {
  if (!preTab || !sameUrl(preTab.url, url)) return null;
  const t = preTab;
  preTab = null;
  clearTimeout(prerenderTimer);
  t.id = 'tab-' + Date.now() + '-' + state.tabs.length;
  t._prerender = false;
  t._committed = true;
  state.tabs.push(t);
  return t;
}

function navigate(input) {
  const url = normalize(input);
  if (!url) return;
  const tab = activeTab();

  // 同一地址重新输入 = 明确要最新的，别拿本地副本顶
  if (tab && sameUrl(tab.url, url) && tab.view) {
    try {
      window.shu.docBypass(tab.view.getWebContentsId());
    } catch {
      /* ignore */
    }
  }

  // 预载命中：这个地址已经在后台下好了，直接切换，不发新请求
  if (tab && !sameUrl(tab.url, url)) {
    const promoted = consumePrerender(url);
    if (promoted && promoted.mode === 'speed') {
      promoted.back = tab.back.concat(tab.url && !isStart(tab.url) ? [tab.url] : []);
      promoted.forward = [];
      activate(promoted.id);
      return;
    }
  }

  // 没命中就把预载扔掉，别让它继续占带宽
  dropPrerender();
  const nextHost = hostOf(url);
  const sameHost = nextHost && nextHost === hostOf(tab.url);
  // 换域名就是新的一次访问，手动锁定只对上一个站点有效
  if (!sameHost) tab._manual = false;
  if (tab.url && !isStart(tab.url)) tab.back.push(tab.url);
  tab.forward = [];
  tab.url = url;
  tab.title = isStart(url) ? NS_START : '加载中';
  // 每次导航都重新判定：命中学习规则是 0 毫秒，成本可忽略
  tab.detectedFor = null;
  tab._reqUrl = url;

  // 命中规则就先进正确的核；换站回到极速核，同站沿用当前选择
  const rule = matchLocalRule(nextHost);
  if (rule) {
    tab.mode = rule.mode;
    rule.hits = (rule.hits || 0) + 1;
    window.shu.rulesHit(nextHost);
    renderRules();
  } else if (!sameHost) {
    tab.mode = 'speed';
  }

  renderTabs();
  tab._navT0 = performance.now();
  loadTab(tab, url);
  updateRuler();
  if (rule) {
    updateStatus({ source: rule.source === 'learned' ? 'learned' : 'rule', confidence: 0.96 });
  } else {
    updateStatus(null);
  }
}

/* ---------------- 后台自动判定 ---------------- */

async function maybeAutoDetect(tab) {
  if (!tab || isStart(tab.url)) return;
  // 用户刚手动点过剖面按钮：这一次访问不许规则/学习把他顶回去。
  // 否则表现就是「点了兼容核，页面自己又跳回极速核」，比不给按钮更糟。
  if (tab._manual) {
    updateStatus({ source: 'manual', confidence: 1, elapsed: 0 });
    return;
  }
  const host = hostOf(tab.url);
  if (!host) return;

  // 站点跳转后（www.→cn.）落在已学过的域名上，直接改状态，不再探测
  const rule = matchLocalRule(host);
  if (rule) {
    if (rule.mode !== tab.mode) {
      tab.mode = rule.mode;
      loadTab(tab, tab.url);
      updateRuler();
      return;
    }
    updateStatus({
      source: rule.source === 'learned' ? 'learned' : 'rule',
      confidence: 0.96,
      elapsed: 0,
    });
    return;
  }
  if (tab.detectedFor === host) return;
  tab.detectedFor = host;
  if (!state.cfg.autoDetect) {
    updateStatus({ source: 'rule-only', confidence: 0, elapsed: 0 });
    return;
  }

  // 判定要重新拉一遍页面，一次只跑一个：并发判定会跟正在加载的标签抢带宽
  if (state.detecting) {
    state.detectQueue = (state.detectQueue || []).filter((t) => t.id !== tab.id);
    state.detectQueue.push(tab);
    return;
  }
  state.detecting = true;

  let report = null;
  try {
    report = await window.shu.detect(tab.url);
  } finally {
    state.detecting = false;
    const next = (state.detectQueue || []).shift();
    if (next) setTimeout(() => maybeAutoDetect(next), 600);
  }
  if (!report || !report.ok) return;
  // 判定结果会写成学习规则，这里同步回来，别让渲染端拿着旧数组
  state.rules = await window.shu.getRules();
  renderRules();
  if (state.activeId !== tab.id) return;
  updateStatus(report);
  if (report.mode !== tab.mode && report.confidence >= 0.82) {
    state.suggestion = { tabId: tab.id, mode: report.mode, confidence: report.confidence };
    const target = profileOf(report.mode);
    const current = profileOf(tab.mode);
    $('noticeText').textContent =
      '该站在「' +
      target.name +
      '」下适配度 ' +
      Math.round(report.confidence * 100) +
      '%，当前是「' +
      current.name +
      '」';
    $('notice').hidden = false;
  }
}

function applySuggestion() {
  const s = state.suggestion;
  if (!s) return;
  const tab = state.tabs.find((t) => t.id === s.tabId);
  dismissSuggestion();
  if (tab && tab.id === state.activeId) {
    switchMode(s.mode);
    return;
  }
  if (tab) {
    tab.mode = s.mode;
    ensureView(tab);
  }
}

function dismissSuggestion() {
  state.suggestion = null;
  $('notice').hidden = true;
}

function goBack() {
  const tab = activeTab();
  if (tab.back.length === 0) return;
  tab.forward.push(tab.url);
  tab.url = tab.back.pop();
  renderTabs();
  tab._navT0 = performance.now();
  loadTab(tab, tab.url);
}

function goForward() {
  const tab = activeTab();
  if (tab.forward.length === 0) return;
  tab.back.push(tab.url);
  tab.url = tab.forward.pop();
  renderTabs();
  tab._navT0 = performance.now();
  loadTab(tab, tab.url);
}

/* ---------------- 手势与快捷键 ---------------- */

/** 页面里认出手势后抛过来的动作名，这里只做动作 */
function runGesture(act) {
  const tab = activeTab();
  if (!tab) return;
  if (act === 'back') goBack();
  else if (act === 'forward') goForward();
  else if (act === 'closeTab') closeTab(tab.id);
  else if (act === 'newTab') addTab(startUrl(), 'speed');
  else if (act === 'reload') reloadActive();
  else if (act === 'reopen') reopenClosed();
}

function reopenClosed() {
  const last = state.closed.pop();
  if (!last) return;
  addTab(last.url || startUrl(), last.mode || 'speed');
}

function cycleTab(step) {
  const list = state.tabs;
  if (list.length < 2) return;
  const i = list.findIndex((t) => t.id === state.activeId);
  const next = list[(i + step + list.length) % list.length];
  if (next) activate(next.id);
}

function nthTab(n) {
  const list = state.tabs;
  if (!list.length) return;
  const t = n >= 9 ? list[list.length - 1] : list[n - 1];
  if (t) activate(t.id);
}

/** 主进程翻译好的动作名（壳与网页共用同一张表） */
function runShortcut(cmd) {
  const tab = activeTab();
  if (!cmd) return;
  if (cmd === 'newTab') addTab(startUrl(), 'speed');
  else if (cmd === 'ghostTab') {
    addTab(startUrl(), 'speed', { ghost: true });
    note('无痕标签：Cookie 与缓存只在内存里，关掉就没了');
  } else if (cmd === 'clearData') clearTraces();
  else if (cmd === 'closeTab') tab && closeTab(tab.id);
  else if (cmd === 'reopen') reopenClosed();
  else if (cmd === 'nextTab') cycleTab(1);
  else if (cmd === 'prevTab') cycleTab(-1);
  else if (cmd.startsWith('tabN:')) nthTab(Number(cmd.slice(5)) || 1);
  else if (cmd === 'find') openFind();
  else if (cmd === 'focusAddr') {
    $('addr').focus();
    $('addr').select();
  } else if (cmd === 'bookmark') addBookmark();
  else if (cmd === 'toggleBar') {
    const bar = $('bmbar');
    bar.hidden = !bar.hidden;
  } else if (cmd === 'downloads') {
    const bar = $('dlbar');
    if (bar.hidden) renderDownloads();
    bar.hidden = false;
  } else if (cmd === 'reloadActive') reloadActive();
  else if (cmd === 'hardReload') hardReloadActive();
  else if (cmd === 'back') goBack();
  else if (cmd === 'forward') goForward();
  else if (cmd === 'home') {
    if (tab) {
      tab.back.push(tab.url);
      tab.url = startUrl();
      activate(tab.id);
    }
  } else if (cmd === 'fullscreen') {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  } else if (cmd === 'devtools') {
    if (tab && tab.view) tab.view.openDevTools();
  } else if (cmd === 'zoomIn') setZoom((tab && tab._zoom ? tab._zoom : 1) + 0.1);
  else if (cmd === 'zoomOut') setZoom((tab && tab._zoom ? tab._zoom : 1) - 0.1);
  else if (cmd === 'zoomReset') setZoom(1);
}

/** 硬刷新：绕过文档缓存与 HTTP 缓存重来一遍 */
function hardReloadActive() {
  const tab = activeTab();
  if (!tab || !tab.view) return;
  tab._loadT0 = performance.now();
  try {
    if (window.shu.docBypass) window.shu.docBypass(tab.view.getWebContentsId());
  } catch {
    /* 无所谓 */
  }
  try {
    tab.view.reloadIgnoringCache();
  } catch {
    reloadActive();
  }
}

/* ---------------- 内核切换：分段控件 ---------------- */

function renderRuler() {
  const ruler = $('ruler');
  const n = state.profiles.length || 1;
  const segs = state.profiles
    .map(
      (p, i) =>
        '<button class="seg" data-mode="' + p.id + '" data-index="' + i + '" title="' + p.engine + ' · ' + p.note + '">' +
        '<span class="name">' + p.name + '</span>' +
        '<span class="engine">' + p.engine + '</span>' +
        '</button>',
    )
    .join('');
  ruler.innerHTML =
    '<div class="segmented" id="segmented" role="tablist">' +
    '<span class="thumb" id="segThumb" aria-hidden="true"></span>' +
    segs +
    '</div>';

  // 列数随剖面数量走，滑块宽度不能写死成四分之一——以后加第五档不用再改样式
  const seg = ruler.querySelector('.segmented');
  if (seg) seg.style.gridTemplateColumns = 'repeat(' + n + ', 1fr)';
  const thumb = $('segThumb');
  if (thumb) thumb.style.width = 'calc((100% - 6px) / ' + n + ')';

  ruler.querySelectorAll('.seg').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });
}

/** 手动切核：先把这个站的 Cookie 搬到目标剖面，再重建页面 */
async function switchMode(mode) {
  const tab = activeTab();
  if (!tab || tab.mode === mode) return;
  const from = tab.mode;
  const url = tab.url;

  // 换剖面等于换会话：Cookie 由主进程迁，localStorage 里的 token 得自己搬。
  // 不搬的话，很多站切过去就是「已登录变未登录」，看起来像浏览器把用户踢了。
  let lsData = null;
  if (state.cfg.migrateStorage !== false && tab.view && tab._committed && /^https?:/i.test(url)) {
    try {
      const raw = await tab.view.executeJavaScript(
        "(()=>{try{return JSON.stringify(Object.fromEntries(Object.entries(localStorage)))}catch(e){return null}})()",
      );
      if (raw) lsData = JSON.parse(raw);
    } catch {
      lsData = null;
    }
  }

  let count = 0;
  let migrated = false;
  if (!isStart(url) && /^https?:/i.test(url)) {
    try {
      const r = await window.shu.migrateSession(from, mode, url);
      migrated = !!(r && r.ok);
      count = r && r.count ? r.count : 0;
    } catch {
      migrated = false;
    }
  }

  tab.mode = mode;
  tab._manual = true;
  tab.loadedUrl = '';
  tab._lsMig = { url, data: lsData || {}, done: false };
  loadTab(tab, tab.url);
  updateRuler();
  if (migrated || lsData) {
    const lsN = lsData ? Object.keys(lsData).length : 0;
    const parts = [];
    if (count) parts.push(count + ' 项 Cookie');
    if (lsN) parts.push(lsN + ' 项本地存储');
    $('statusLoad').textContent = parts.length ? '已迁移 ' + parts.join(' + ') : '该站无登录态可迁移';
  }
}

function updateRuler() {
  const tab = activeTab();
  if (!tab) return;
  const n = state.profiles.length || 1;
  const index = Math.max(0, state.profiles.findIndex((p) => p.id === tab.mode));
  const thumb = $('segThumb');
  if (thumb) thumb.style.transform = 'translateX(' + index * 100 + '%)';
  document.querySelectorAll('.seg').forEach((btn) => {
    const on = btn.dataset.mode === tab.mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function updateStatus(report) {
  const tab = activeTab();
  if (!tab) return;
  const p = profileOf(tab.mode);
  $('statusMode').textContent = p.name;
  $('statusEngine').textContent = p.engine;
  $('statusSource').textContent = report
    ? '来源 ' +
      (report.source === 'rule'
        ? '规则库'
        : report.source === 'learned'
          ? '学习规则'
          : report.source === 'probe'
            ? '自动探测'
            : report.source === 'gain'
              ? '相对增益'
              : '兜底取值') +
      ' · ' +
      Math.round(report.confidence * 100) +
      '%' +
      (typeof report.elapsed === 'number' ? ' · ' + report.elapsed + ' ms' : '')
    : '来源 手动';
}

/* ---------------- 规则库 ---------------- */

function renderRules() {
  const box = $('ruleList');
  box.innerHTML = '';
  state.rules.forEach((rule) => {
    const node = document.createElement('div');
    node.className = 'rule' + (rule.enabled ? '' : ' off');
    node.innerHTML =
      '<input type="checkbox" class="on" title="启用/停用" />' +
      '<span class="dom" title="' + rule.domain + '">' + rule.domain + '</span>' +
      '<select class="mode"></select>' +
      '<span class="hits">' + (rule.hits || 0) + '</span>' +
      '<button class="del" title="删除">×</button>';

    const check = node.querySelector('.on');
    check.checked = rule.enabled;
    check.addEventListener('change', () => {
      rule.enabled = check.checked;
      persistRules();
      renderRules();
    });

    const select = node.querySelector('.mode');
    state.profiles.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === rule.mode) opt.selected = true;
      select.appendChild(opt);
    });
    select.addEventListener('change', () => {
      rule.mode = select.value;
      persistRules();
    });

    node.querySelector('.del').addEventListener('click', () => {
      state.rules = state.rules.filter((r) => r.id !== rule.id);
      persistRules();
      renderRules();
    });

    box.appendChild(node);
  });
}

function persistRules() {
  window.shu.saveRules(state.rules);
}

function bind() {
  $('btnBack').addEventListener('click', goBack);
  $('btnForward').addEventListener('click', goForward);
  $('btnReload').addEventListener('click', () => reloadActive());
  $('tabNew').addEventListener('click', () => addTab(startUrl(), 'speed'));
  if (window.shu.onReloadActive) {
    window.shu.onReloadActive(() => reloadActive());
  }
  if (window.shu.onHover) {
    window.shu.onHover((url) => maybeHoverPreload(url));
  }
  window.shu.onShortcut((cmd) => runShortcut(cmd));
  window.shu.onGesture((act) => runGesture(act));
  if (window.shu.onDrag) {
    window.shu.onDrag((d) => {
      if (!d || !d.value) return;
      if (d.kind === 'link' && /^https?:/i.test(d.value)) addTab(d.value, 'speed');
      else if (d.kind === 'text') {
        const base = (state.cfg && state.cfg.dragSearch) || 'https://www.bing.com/search?q=';
        addTab(base + encodeURIComponent(d.value), 'speed');
      }
    });
  }
  if (window.shu.onFound) {
    window.shu.onFound((p) => {
      if (!p || !p.result) return;
      const tab = activeTab();
      if (!tab || wcIdOf(tab) !== p.wcId) return;
      onFoundInPage({ result: p.result });
    });
  }

  $('addr').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      dropPrerenderTimerOnly();
      navigate(e.target.value);
    }
  });

  $('addr').addEventListener('input', (e) => {
    const hit = looksLikeUrl(e.target.value);
    // 预连接比预渲染便宜得多：不建页面、不下内容，只是把 DNS 与 TLS 握手提前做掉。
    // 所以它对每一次输入都发，不等用户停手太久。
    if (hit && state.cfg.preconnect && window.shu.preconnect) {
      const target = normalize(hit);
      if (target !== lastPreconnect) {
        clearTimeout(preconnectTimer);
        preconnectTimer = setTimeout(() => {
          lastPreconnect = target;
          window.shu.preconnect(target).then((r) => {
            if (r && r.ok) {
              state.preStat.calls += 1;
              state.preStat.lastMs = r.ms;
              state.preStat.lastHost = r.host;
            }
          }).catch(() => {});
        }, PRECONNECT_DELAY);
      }
    }
    if (!state.cfg.prerender) return;
    if (!hit) return;
    clearTimeout(prerenderTimer);
    prerenderTimer = setTimeout(() => startPrerender(normalize(hit)), PRERENDER_DELAY);
  });

  $('btnDetect').addEventListener('click', async () => {
    const tab = activeTab();
    const url = isStart(tab.url) ? '' : tab.url;
    if (!url) {
      $('statusLoad').textContent = '起始页无需判定';
      return;
    }
    const btn = $('btnDetect');
    btn.disabled = true;
    btn.textContent = '判定中';
    try {
      const report = await window.shu.detect(url);
      if (!report.ok) {
        $('statusLoad').textContent = '判定失败：' + report.reason;
        return;
      }
      tab.mode = report.mode;
      tab.loadedUrl = '';
      loadTab(tab, tab.url);
      updateRuler();
      updateStatus(report);
    } finally {
      btn.disabled = false;
      btn.textContent = '自动判定';
    }
  });

  if (window.shu.onDownload) window.shu.onDownload(onDownload);
  if (window.shu.onSniff) {
    window.shu.onSniff((p) => {
      if (!p || !state.tabs.length) return;
      const tab = activeTab();
      if (!tab || !tab.view || wcIdOf(tab) !== p.wcId) return;
      sniffState.wcId = p.wcId;
      sniffState.items = p.items || [];
      sniffState.drm = p.drm || '';
      if ($('tools') && !$('tools').hidden) paintSniff();
    });
  }
  if (window.shu.onSniffProgress) window.shu.onSniffProgress(onSniffProgress);
  if (window.shu.onNewTab) {
    window.shu.onNewTab((p) => {
      if (p && p.url) addTab(p.url, 'speed');
    });
  }
  $('subAdd').addEventListener('click', async () => {
    const url = $('subUrl').value.trim();
    if (!url) return;
    const r = await window.shu.subsAdd(url);
    if (!r || !r.ok) {
      $('subsTotal').textContent = '添加失败：' + ((r && r.reason) || '地址不对');
      return;
    }
    const list = await window.shu.subsList();
    const hit = ((list && list.items) || []).find((x) => x.url === url);
    if (hit) await window.shu.subsUpdate(hit.id);
    $('subUrl').value = '';
    await renderSubs();
  });
  $('subUpdateAll').addEventListener('click', async () => {
    const list = await window.shu.subsList();
    const items = (list && list.items) || [];
    $('subsTotal').textContent = '正在更新 ' + items.length + ' 条订阅…';
    const r = await window.shu.subsUpdateAll();
    await renderSubs();
    if (r && r.ok) {
      const same = (r.out || []).filter((x) => x.notModified).length;
      const moved = (r.out || []).filter((x) => x && !x.notModified && !x.error).length;
      const failed = (r.out || []).filter((x) => x.error).length;
      const ms = (r.out || []).reduce((a, x) => a + (x.elapsed || 0), 0);
      $('subsTotal').textContent =
        '规则 ' + (r.total || 0) + ' 条 · 未变 ' + same + ' 条（304，没下文件）· 更新 ' + moved + ' 条' +
        (failed ? ' · 失败 ' + failed + ' 条' : '') + ' · 共 ' + ms + ' ms';
    }
  });
  $('setDownloads').addEventListener('change', (e) => patchCfg({ downloads: e.target.checked }));
  $('setDlGuard').addEventListener('change', async (e) => {
    await patchCfg({ downloadGuard: e.target.checked });
    try {
      state.guardScript = await window.shu.guardScript();
    } catch {
      state.guardScript = '';
    }
  });

  $('btnTools').addEventListener('click', openTools);
  $('toolsClose').addEventListener('click', () => {
    $('tools').hidden = true;
  });
  bindTools();

  $('setAdblock').addEventListener('change', async (e) => {
    await patchCfg({ adblock: e.target.checked });
    refreshAdStat();
  });
  $('setCosmetic').addEventListener('change', async (e) => {
    await patchCfg({ cosmetic: e.target.checked });
  });
  $('setAdSkip').addEventListener('change', async (e) => {
    const list = e.target.value
      .split(/[\n,，\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 200);
    await patchCfg({ adblockSkip: list });
    e.target.value = list.join('\n');
    $('adSkipHint') && ($('adSkipHint').textContent = '已保存 ' + list.length + ' 条');
  });
  $('adProbe').addEventListener('click', async () => {
    const url = String($('adProbeUrl').value || '').trim();
    const out = $('adProbeOut');
    if (!url) {
      out.textContent = '先粘一条地址';
      return;
    }
    const d = await window.shu.adDetail(url);
    if (!d) {
      out.textContent = '没拿到结果';
      return;
    }
    if (d.hit) out.textContent = '会被拦 · ' + d.reason + (d.name ? ' · ' + d.name : '');
    else out.textContent = d.reason === '例外' ? '放行（命中例外规则 · ' + d.name + '）' : '不会拦';
  });
  $('adHitsRefresh').addEventListener('click', renderAdHits);
  $('adHitsClear').addEventListener('click', async () => {
    await window.shu.adHitsClear();
    await renderAdHits();
  });
  $('adReset2').addEventListener('click', async () => {
    await window.shu.adReset();
    refreshAdStat();
  });
  $('startSave').addEventListener('click', async () => {
    const list = $('setStartPages')
      .value.split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
    await patchCfg({ startPages: list });
    $('startHint').textContent = list.length ? '已设 ' + list.length + ' 个启动页' : '留空 = 只开起始页';
  });
  for (const id of ['setPreset', 'setLogo', 'setAccent', 'setBg', 'setInk']) {
    $(id).addEventListener('input', () => {
      const b = {
        preset: $('setPreset').value,
        logo: $('setLogo').value || '枢',
        accent: $('setAccent').value,
        bg: $('setBg').value,
        ink: $('setInk').value,
      };
      patchCfg({ branding: b });
      applyBranding(b);
    });
  }

  $('btnSettings').addEventListener('click', openSettings);
  $('settingsClose').addEventListener('click', () => {
    $('settings').hidden = true;
  });

  $('setDocstore').addEventListener('change', (e) => patchCfg({ docstore: e.target.checked }));
  $('setSubres').addEventListener('change', (e) => patchCfg({ subres: e.target.checked }));
  $('setImages').addEventListener('change', (e) => patchCfg({ images: e.target.checked }));
  $('setTtl').addEventListener('change', (e) => patchCfg({ docTtlMin: Number(e.target.value) }));
  $('setSnap').addEventListener('change', (e) => patchCfg({ snapshots: e.target.checked }));
  $('setSnapDays').addEventListener('change', (e) => patchCfg({ snapDays: Number(e.target.value) }));
  $('setConc').addEventListener('change', (e) => patchCfg({ concurrency: Number(e.target.value) }));
  $('setWarm').addEventListener('change', (e) => patchCfg({ warmKeep: Number(e.target.value) }));
  $('setPre').addEventListener('change', (e) => patchCfg({ prerender: e.target.checked }));
  $('setPreconnect').addEventListener('change', (e) => patchCfg({ preconnect: e.target.checked }));
  $('dlDirPick').addEventListener('click', async () => {
    const r = await window.shu.pickFolder();
    if (!r || !r.ok) return;
    $('setDlDir').value = r.path;
    await patchCfg({ downloadDir: r.path });
    refreshDlHint();
  });
  $('setDlDir').addEventListener('change', async (e) => {
    const v = String(e.target.value || '').trim();
    await patchCfg({ downloadDir: v });
    refreshDlHint();
  });
  $('setHover').addEventListener('change', (e) => patchCfg({ hoverPreload: e.target.checked }));
  if ($('setRestoreSession')) $('setRestoreSession').addEventListener('change', (e) => patchCfg({ restoreSession: e.target.checked }));
  if ($('setHoverPreview')) {
    $('setHoverPreview').addEventListener('change', (e) => {
      patchCfg({ hoverPreview: e.target.checked });
      if (!e.target.checked) hidePreview();
    });
  }
  if ($('ghostOpen')) $('ghostOpen').addEventListener('click', () => runShortcut('ghostTab'));
  if ($('privacyClear')) $('privacyClear').addEventListener('click', clearTraces);
  $('setGestures').addEventListener('change', async (e) => {
    await patchCfg({ gestures: e.target.checked });
    // 现改现生效：主进程把页面里的开关翻过来，不用重载页面
    try {
      await window.shu.gestureSet(e.target.checked);
    } catch {
      /* 老页面可能还没注入，下一个 dom-ready 会带上新值 */
    }
  });
  $('setMigrate').addEventListener('change', (e) => patchCfg({ migrateStorage: e.target.checked }));

  /* ---- 1.8.0 易用性：查找 / 手势映射 / 拖拽 / 代理 / 老板键 ---- */
  $('findInput').addEventListener('input', () => runFind(false));
  $('findInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runFind(!e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFind();
    }
  });
  $('findNext').addEventListener('click', () => runFind(true));
  $('findPrev').addEventListener('click', () => runFind(false));
  $('findClose').addEventListener('click', closeFind);
  $('findCase').addEventListener('change', () => runFind(false));

  // 点别处就收菜单，这是所有人对右键菜单的预期
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest || !e.target.closest('#tabMenu')) closeTabMenu();
  });

  if ($('setSuperDrag')) $('setSuperDrag').addEventListener('change', (e) => patchCfg({ superDrag: e.target.checked }));
  if ($('gestAdd')) {
    $('gestAdd').addEventListener('click', () => {
      gestRows.push({ pattern: '', action: 'top' });
      renderGestRows();
    });
    $('gestSave').addEventListener('click', saveGestures);
  }
  if ($('proxyApplyBtn')) {
    $('proxyApplyBtn').addEventListener('click', async () => {
      const proxy = {
        mode: $('setProxyMode').value,
        rules: $('setProxyRules').value.trim(),
      };
      await patchCfg({ proxy });
      const r = await window.shu.proxyApply();
      $('proxyHint').textContent = r && r.ok ? '已应用：' + proxy.mode + '，下一次导航生效' : '应用失败：' + JSON.stringify(r && r.detail);
    });
  }
  if ($('bossApplyBtn')) {
    $('bossApplyBtn').addEventListener('click', async () => {
      await patchCfg({ bossKey: $('setBossKey').value.trim() });
      const r = await window.shu.bossApply();
      $('bossHint').textContent = r && r.ok ? '已注册 ' + (r.key || '（空）') : '没注册上：' + ((r && r.reason) || '未知');
    });
  }
  $('setDiscard').addEventListener('change', (e) => patchCfg({ discard: e.target.checked }));
  $('setMaxLive').addEventListener('change', (e) => patchCfg({ maxLiveTabs: Number(e.target.value) }));
  $('setFreeze').addEventListener('change', (e) => patchCfg({ tabFreeze: e.target.checked }));
  $('setFreezeSec').addEventListener('change', (e) => patchCfg({ freezeAfterSec: Number(e.target.value) }));
  $('setAuto').addEventListener('change', (e) => patchCfg({ autoDetect: e.target.checked }));

  $('ttlForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const domain = $('ttlDomain').value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!domain || !domain.includes('.')) {
      $('statusLoad').textContent = '请填一个合法域名';
      return;
    }
    const list = (state.cfg.docTtlByDomain || []).filter((x) => x.domain !== domain);
    list.push({ domain, ttlMin: Number($('ttlMin').value) });
    list.sort((a, b) => a.domain.localeCompare(b.domain));
    $('ttlDomain').value = '';
    patchCfg({ docTtlByDomain: list });
  });

  $('memReload').addEventListener('click', refreshMem);

  $('docClear').addEventListener('click', async () => {
    await window.shu.docClear();
    refreshDocStat();
    $('statusLoad').textContent = '文档缓存已清空';
  });

  $('btnRules').addEventListener('click', async () => {
    state.rules = await window.shu.getRules();
    $('drawer').hidden = false;
    renderRules();
  });
  $('drawerClose').addEventListener('click', () => {
    $('drawer').hidden = true;
  });

  $('noticeApply').addEventListener('click', applySuggestion);
  $('noticeDismiss').addEventListener('click', dismissSuggestion);

  $('addForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const domain = $('newDomain').value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!domain || !domain.includes('.')) {
      $('statusLoad').textContent = '请填一个合法域名';
      return;
    }
    if (state.rules.some((r) => r.domain === domain)) {
      $('statusLoad').textContent = '该域名已存在';
      return;
    }
    state.rules.unshift({
      id: 'r-' + domain,
      domain,
      mode: $('newMode').value,
      source: 'manual',
      enabled: true,
      hits: 0,
      updatedAt: new Date().toISOString().slice(0, 10),
    });
    persistRules();
    renderRules();
    $('newDomain').value = '';
  });
}

/* ---------------- 设置 ---------------- */

const TTL_CHOICES = [
  { v: 0, t: '关闭（每次回源）' },
  { v: 1, t: '1 分钟' },
  { v: 5, t: '5 分钟' },
  { v: 15, t: '15 分钟' },
  { v: 30, t: '30 分钟' },
  { v: 60, t: '1 小时' },
  { v: 240, t: '4 小时' },
];

function ttlLabel(min) {
  const hit = TTL_CHOICES.find((x) => x.v === Number(min));
  if (hit) return hit.t;
  return Number(min) >= 60 ? Number(min) / 60 + ' 小时' : Number(min) + ' 分钟';
}

function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function fillTtlSelects() {
  [$('setTtl'), $('ttlMin')].forEach((sel) => {
    if (!sel || sel.options.length) return;
    TTL_CHOICES.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = String(c.v);
      opt.textContent = c.t;
      sel.appendChild(opt);
    });
  });
}

/** 把设置里跟运行时有关的几项推到活着的结构上，不用重启 */
function applyCfg() {
  const c = state.cfg;
  MAX_CONCURRENT_LOADS = Math.min(6, Math.max(1, Number(c.concurrency) || 3));
  const warm = Math.min(16, Math.max(2, Number(c.warmKeep) || 8));
  const shrunk = warm < WARM_KEEP;
  WARM_KEEP = warm;
  pumpQueue();
  if (shrunk && state.activeId && activeTab()) showTab(activeTab());
}

function renderTtlList() {
  const box = $('ttlList');
  if (!box) return;
  box.innerHTML = '';
  const list = state.cfg.docTtlByDomain || [];
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '还没有分级规则，全部用默认有效期';
    box.appendChild(empty);
    return;
  }
  list.forEach((item) => {
    const node = document.createElement('div');
    node.className = 'rule ttl';
    node.innerHTML =
      '<span class="dom" title="' + item.domain + '">' + item.domain + '</span>' +
      '<select class="ttlsel2"></select>' +
      '<button class="del" title="删除">×</button>';
    const sel = node.querySelector('.ttlsel2');
    TTL_CHOICES.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = String(c.v);
      opt.textContent = c.t;
      if (Number(c.v) === Number(item.ttlMin)) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => {
      item.ttlMin = Number(sel.value);
      patchCfg({ docTtlByDomain: list });
    });
    node.querySelector('.del').addEventListener('click', () => {
      patchCfg({ docTtlByDomain: list.filter((x) => x.domain !== item.domain) });
    });
    box.appendChild(node);
  });
}

async function refreshMem() {
  try {
    const m = await window.shu.metrics();
    $('memStat').textContent = m.renderers + ' 个渲染进程 · ' + m.memMB + ' MB';
  } catch {
    $('memStat').textContent = '内存 —';
  }
}

async function refreshDocStat() {
  try {
    const st = await window.shu.docStat();
    $('docStat').textContent = st.on
      ? st.files + ' 份 · ' + fmtBytes(st.bytes) + ' · 默认 ' + ttlLabel(st.ttlMin)
      : '文档缓存已关闭';
  } catch {
    $('docStat').textContent = '—';
  }
}

function fillSettingsForm() {
  const c = state.cfg;
  $('setDocstore').checked = !!c.docstore;
  $('setSubres').checked = !!c.subres;
  $('setSubres').disabled = !c.docstore;
  $('setImages').checked = !!c.images;
  $('setImages').disabled = !c.docstore;
  $('setTtl').value = String(c.docTtlMin);
  $('setTtl').disabled = !c.docstore;
  $('setSnap').checked = !!c.snapshots;
  $('setSnapDays').value = String(c.snapDays);
  $('setSnapDays').disabled = !c.snapshots;
  $('setConc').value = String(c.concurrency);
  $('setWarm').value = String(c.warmKeep);
  $('setPre').checked = !!c.prerender;
  $('setPreconnect').checked = c.preconnect !== false;
  $('setDlDir').value = c.downloadDir || '';
  refreshDlHint();
  $('setHover').checked = !!c.hoverPreload;
  if ($('setRestoreSession')) $('setRestoreSession').checked = c.restoreSession !== false;
  if ($('setHoverPreview')) $('setHoverPreview').checked = c.hoverPreview !== false;
  if ($('setGestures')) $('setGestures').checked = c.gestures !== false;
  $('setMigrate').checked = c.migrateStorage !== false;
  $('setDiscard').checked = !!c.discard;
  $('setMaxLive').value = String(c.maxLiveTabs);
  $('setMaxLive').disabled = !c.discard;
  $('setFreeze').checked = !!c.tabFreeze;
  $('setFreezeSec').value = String(c.freezeAfterSec);
  $('setFreezeSec').disabled = !c.tabFreeze;
  $('setAuto').checked = !!c.autoDetect;
  $('setDownloads').checked = c.downloads !== false;
  $('setDlGuard').checked = c.downloadGuard !== false;
  $('setAdblock').checked = c.adblock !== false;
  $('setCosmetic').checked = c.cosmetic !== false;
  $('setAdSkip').value = (c.adblockSkip || []).join('\n');
  const b = c.branding || {};
  $('setPreset').value = b.preset || 'brass';
  $('setLogo').value = b.logo || '枢';
  $('setAccent').value = b.accent || '#9c6b2f';
  $('setBg').value = b.bg || '#edefea';
  $('setInk').value = b.ink || '#171a18';
  $('setStartPages').value = (c.startPages || []).join('\n');
  $('startHint').textContent = (c.startPages || []).length
    ? '已设 ' + c.startPages.length + ' 个启动页'
    : '留空 = 只开起始页';
  if ($('setSuperDrag')) $('setSuperDrag').checked = c.superDrag !== false;
  const px = c.proxy || { mode: 'system', rules: '' };
  if ($('setProxyMode')) $('setProxyMode').value = px.mode || 'system';
  if ($('setProxyRules')) $('setProxyRules').value = px.rules || '';
  if ($('setBossKey')) $('setBossKey').value = c.bossKey || '';
  gestRows = gestRowsFromMap(c.gesturesMap);
  renderGestRows();
  refreshAdStat();
}

async function refreshAdStat() {
  try {
    const st = await window.shu.adStat();
    $('adStat').textContent = st.on ? '已拦 ' + st.blocked + ' 次' : '已关闭（' + st.blocked + ' 次历史）';
  } catch {
    $('adStat').textContent = '已拦 —';
  }
}

async function patchCfg(patch) {
  state.cfg = await window.shu.saveSettings(patch);
  applyCfg();
  fillSettingsForm();
  renderTtlList();
  refreshDocStat();
  scheduleDiscard();
  renderBookmarks();
  renderSubs();
  renderAdHits();
}

function openSettings() {
  fillSettingsForm();
  renderTtlList();
  refreshDocStat();
  refreshMem();
  $('settings').hidden = false;
}

async function init() {
  state.profiles = await window.shu.listProfiles();
  state.rules = await window.shu.getRules();
  try {
    state.cfg = await window.shu.getSettings();
  } catch {
    /* 读不到就用默认值 */
  }
  fillTtlSelects();
  applyCfg();

  const modeSelect = $('newMode');
  state.profiles.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    modeSelect.appendChild(opt);
  });

  renderRuler();
  bind();
  renderRules();
  applyBranding(state.cfg.branding);
  try {
    state.guardScript = await window.shu.guardScript();
  } catch {
    state.guardScript = '';
  }
  renderBookmarks();

  // 启动页可配置成多个：一次全开，最后把第一个抬到前台
  const pages = (state.cfg.startPages || []).filter(Boolean);
  let restored = 0;
  if (pages.length) {
    const first = pages[0];
    pages.forEach((u) => addTab(u, 'speed'));
    const t = state.tabs.find((x) => x.url === first);
    if (t) activate(t.id);
  } else {
    // 没配启动页时，先把上一轮的工作现场接回来；接不回来才落到起始页
    restored = restoreSession();
    if (!restored) addTab(startUrl(), 'speed');
  }
  if (restored) note('已恢复上次 ' + restored + ' 个页面');
}

init();
/** 下载目录提示：让人一眼看出文件会落到哪里 */
function refreshDlHint() {
  const el = $('dlHint');
  if (!el) return;
  const v = String(($('setDlDir') && $('setDlDir').value) || '').trim();
  el.textContent = v ? '保存位置：' + v : '保存位置：系统「下载」文件夹';
}
