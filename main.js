'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, ipcMain, session, Menu, webContents, shell, dialog, globalShortcut } = require('electron');
const { loadRules, saveRules, matchRule, bumpHit, learnRule } = require('./engine/rules');
const { PASS_LINE, GAIN_LINE, probeUrl } = require('./engine/probe');
const docStore = require('./engine/docstore');
const settings = require('./engine/settings');
const adblock = require('./engine/adblock');
const guard = require('./engine/guard');
const adsubs = require('./engine/adbsub');
const usage = require('./engine/usage');
const extensions = require('./engine/extensions');
const bookmarkFile = require('./engine/bookmarks');
const sniff = require('./engine/sniff');

/**
 * 要挂扩展的分区。扩展是「每个 session 一份」的：
 * 三个分区各挂一遍，否则会出现「极速核里插件生效、切到兼容核就没了」这种玄学。
 */
const PARTITIONS = ['persist:shu-core', 'persist:shu-compat', 'persist:shu-legacy'];

async function attachExtensions() {
  const report = [];
  for (const part of PARTITIONS) {
    try {
      const r = await extensions.attachAll(session.fromPartition(part), part);
      report.push(...r.map((x) => ({ ...x, partition: part })));
    } catch (err) {
      report.push({ partition: part, ok: false, error: String((err && err.message) || err) });
    }
  }
  return report;
}

/** 把某个扩展从所有分区里摘掉（停用/卸载时用）。只能按路径找回内核生成的 id。 */
function detachByPath(dir) {
  let n = 0;
  for (const part of PARTITIONS) {
    try {
      const sess = session.fromPartition(part);
      for (const e of sess.getAllExtensions() || []) {
        if (e.path && path.resolve(e.path) === path.resolve(dir)) {
          sess.removeExtension(e.id);
          n += 1;
        }
      }
      extensions.forget(part);
    } catch {
      /* 单个分区失败不影响别的 */
    }
  }
  return n;
}


const IE11_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko';
const IE8_UA = 'Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 6.1; Trident/4.0)';

/**
 * 分区策略：能用一套的绝不拆两套。
 * speed 与 read 共用 `shu-core`——它们 UA 相同、互不冲突，
 * 拆开会得到两套 DNS 缓存、两套 TLS 会话票据、两套连接池、两套磁盘缓存，
 * 等于让第二个标签把第一个标签已经付过的握手再付一遍。
 * compat/legacy 必须独立：它们的 Cookie 常常是站点按 UA 签发的，混用会串号。
 */
const PARTITION = {
  speed: 'persist:shu-core',
  read: 'persist:shu-core',
  compat: 'persist:shu-compat',
  legacy: 'persist:shu-legacy',
};

const PROFILES = [
  { id: 'speed', name: '极速核', engine: 'Blink', note: '现代标准全开，脚本全量执行', ua: null, partition: PARTITION.speed },
  { id: 'compat', name: '兼容核', engine: 'IE11 UA · 独立会话', note: '骗过 UA 嗅探的站点，会话隔离', ua: IE11_UA, partition: PARTITION.compat },
  { id: 'legacy', name: '老标准核', engine: 'IE8 UA · 独立会话', note: '更老的嗅探分支，怪异模式站点', ua: IE8_UA, partition: PARTITION.legacy },
  { id: 'read', name: '阅读核', engine: 'Blink · 正文提取', note: '剥离脚本与广告，只留正文', ua: null, partition: PARTITION.read },
];

function partitionOf(mode) {
  return PARTITION[mode] || PARTITION.speed;
}

function profileOf(id) {
  return PROFILES.find((p) => p.id === id) || PROFILES[0];
}

let win = null;

/* ---------------- 首屏快照 ---------------- */

function snapDir() {
  const dir = path.join(app.getPath('userData'), 'snapshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 快照键归一化：去掉 hash、去掉根路径的尾斜杠。
 * 否则 https://a.com 与 https://a.com/ 会算成两条，回访永远命不中。
 */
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

function snapFile(url) {
  return path.join(snapDir(), crypto.createHash('sha1').update(snapKey(url)).digest('hex') + '.jpg');
}

function pruneSnapshots() {
  try {
    const dir = snapDir();
    const files = fs.readdirSync(dir);
    const now = Date.now();
    let kept = 0;
    const stats = files
      .map((f) => {
        const p = path.join(dir, f);
        try {
          return { p, t: fs.statSync(p).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.t - a.t);

    for (const s of stats) {
      const tooOld = now - s.t > 30 * 24 * 3600 * 1000;
      if (tooOld || kept >= 300) {
        try {
          fs.unlinkSync(s.p);
        } catch {
          /* ignore */
        }
      } else {
        kept += 1;
      }
    }
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/* ---------------- 判定 ---------------- */

/**
 * 判定策略（v2）：
 *   1. 规则库命中 → 0 毫秒返回（含上次学习到的结果）
 *   2. 极速剖面达标 → 直接用它，不浪费另外两次探测
 *   3. 其余剖面逐个试，谁达标用谁
 *   4. 全都不达标 → 看相对增益，领先 12 分以上才偏离极速核
 * 每次有结论都写回一条「学习规则」，下次同域直接命中，判定耗时为 0。
 */
async function detect(url) {
  let domain = '';
  try {
    domain = new URL(url).hostname;
  } catch {
    return { ok: false, reason: '地址无法解析' };
  }

  const t0 = Date.now();
  const rule = matchRule(domain);
  if (rule) {
    bumpHit(rule.id);
    return {
      ok: true,
      domain,
      mode: rule.mode,
      source: rule.source === 'learned' ? 'learned' : 'rule',
      confidence: 0.96,
      elapsed: Date.now() - t0,
      probes: [],
    };
  }

  // 先只探极速核：绝大多数站点在这一步就结束，一次加载解决
  const speed = await probeUrl(url, profileOf('speed'));
  if (speed.score >= PASS_LINE) {
    learnRule(domain, 'speed', speed.score);
    return {
      ok: true,
      domain,
      mode: 'speed',
      source: 'probe',
      confidence: Math.min(0.99, speed.score / 100),
      elapsed: Date.now() - t0,
      probes: [speed],
    };
  }

  // 不达标才并发探另外两个：并行两个 ≈ 一次的时间，串行是三次
  const [compat, legacy] = await Promise.all([
    probeUrl(url, profileOf('compat')),
    probeUrl(url, profileOf('legacy')),
  ]);
  const probes = [speed, compat, legacy];
  const hit = probes.find((p, i) => i > 0 && p.score >= PASS_LINE);
  if (hit) {
    learnRule(domain, hit.profile, hit.score);
    return {
      ok: true,
      domain,
      mode: hit.profile,
      source: 'probe',
      confidence: Math.min(0.99, hit.score / 100),
      elapsed: Date.now() - t0,
      probes,
    };
  }

  const speedScore = speed.score;
  const best = probes.reduce((a, b) => (b.score > a.score ? b : a), probes[0]);
  const gain = best.score - speedScore;

  if (best.profile !== 'speed' && gain >= GAIN_LINE) {
    learnRule(domain, best.profile, best.score);
    return {
      ok: true,
      domain,
      mode: best.profile,
      source: 'gain',
      confidence: Math.min(0.95, 0.5 + gain / 100),
      elapsed: Date.now() - t0,
      probes,
    };
  }

  learnRule(domain, 'speed', speedScore);
  return {
    ok: true,
    domain,
    mode: 'speed',
    source: 'fallback',
    confidence: Math.max(0.3, speedScore / 100),
    elapsed: Date.now() - t0,
    probes,
  };
}

/* ---------------- 文档缓存：回访出真页面 ---------------- */

/**
 * 为什么不用 webRequest 改 Cache-Control：那条路试过了，改的是交给渲染进程的头，
 * 缓存是否命中在 Chromium 网络栈里判定，改不到缓存里存的那一份（实测 /weak 每次仍回源 433ms）。
 *
 * 这里换了条路：用 CDP 的 Fetch 域在文档这一层做拦截。
 *   - 请求阶段：本地有新鲜副本就直接 fulfillRequest，字节直接给渲染进程，零网络；
 *   - 响应阶段：把服务器真正的响应体存下来，供下次用。
 * 因为 URL 没变、源没变，Cookie、相对路径、脚本、CORS 全部照常。
 */
const DOCSTORE_ON = process.env.SHU_DOCSTORE !== '0';
const docAttached = new Set();
// webContents.debugger 一个 target 只能挂一次，所以这里留一份句柄复用：
// 文档缓存要用它，后台冻结也要用它。
const guestDbg = new Map();
// 用户明确按了刷新 / F5 / 重输同一地址：这一次必须回源。
// 用「时间窗」而不是「一次性标记」，因为一次刷新会带出一串子资源请求，
// 只放行第一个等于还是拿旧 CSS/JS 拼新 HTML。
const docBypassUntil = new Map();
const BYPASS_MS = 2500;

function docBypass(wcId) {
  if (wcId) docBypassUntil.set(wcId, Date.now() + BYPASS_MS);
}

function bypassing(wcId) {
  return (docBypassUntil.get(wcId) || 0) > Date.now();
}

// 收哪几类：文档、样式、脚本、字体、图片。
// 视频音频不收：体积和时长都不适合放进内存式缓存。
const CACHE_TYPES = new Set(['Document', 'Stylesheet', 'Script', 'Font', 'Image']);

function msgHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const hit = headers.find((h) => String(h.name).toLowerCase() === name);
  return hit ? String(hit.value) : '';
}

function headersFor(hit) {
  const out = [
    { name: 'Content-Type', value: hit.type },
    { name: 'Cache-Control', value: 'no-store' },
    { name: 'X-Shu-Doc', value: 'hit' },
  ];
  if (hit.acao) out.push({ name: 'Access-Control-Allow-Origin', value: hit.acao });
  return out;
}

async function attachDocStore(wcId) {
  if (!DOCSTORE_ON) return { ok: false, reason: 'disabled' };
  const wc = webContents.fromId(wcId);
  if (!wc) return { ok: false, reason: 'no-webcontents' };
  if (docAttached.has(wcId)) return { ok: true, cached: true };

  // 可能已经被 installOpen/installHover 挂上了同一个 webContents 的调试句柄，
  // 再 attach 会抛「Another debugger is already attached」，缓存就静默失效了。
  let dbg = guestDbg.get(wcId);
  if (!dbg) {
    dbg = wc.debugger;
    try {
      dbg.attach('1.3');
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  }
  docAttached.add(wcId);
  guestDbg.set(wcId, dbg);
  // 无痕标签的分区是内存会话，getStoragePath() 为空字符串。
  // 这类页面既不读本地副本、也绝不写进去——否则「无痕」会在磁盘上留痕。
  let noDisk = false;
  try {
    noDisk = !wc.session || !wc.session.getStoragePath();
  } catch {
    noDisk = false;
  }
  wc.once('destroyed', () => {
    docAttached.delete(wcId);
    guestDbg.delete(wcId);
    docBypassUntil.delete(wcId);
  });

  dbg.on('message', async (_event, method, params) => {
    if (method === 'Runtime.bindingCalled' && params && params.name === '__shuHover') {
      // payload 有时是 JSON 字符串带引号，有时就是裸字符串，两种都得吃得下
      let url = '';
      try {
        const v = JSON.parse(params.payload || '""');
        url = typeof v === 'string' ? v : String(v || '');
      } catch {
        url = String(params.payload || '');
      }
      if (url && win && !win.isDestroyed()) {
        win.webContents.send('shell:hover', url);
      }
      return;
    }
    if (method !== 'Fetch.requestPaused') return;
    const { requestId, request, resourceType, responseStatusCode, responseHeaders } = params || {};

    if (!CACHE_TYPES.has(resourceType)) {
      dbg.sendCommand('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }

    // 只缓存 http(s)。曾经把 file:// 的内置页（起始页/壳界面）也存了进去，
    // 结果是升级后内置页永远显示旧版本——用户看到的是缓存里的那份 HTML，
    // 而且它不受「清 Cookie / 换分区」影响，极难自查。
    if (!/^https?:/i.test((request && request.url) || '')) {
      dbg.sendCommand('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }

    try {
      // 请求阶段：本地有新鲜副本就直接交货，零网络
      if (!responseStatusCode) {
        const cfg = settings.load();
        if (!cfg.docstore || noDisk || bypassing(wcId)) {
          await dbg.sendCommand('Fetch.continueRequest', { requestId });
          return;
        }
        const isDoc = resourceType === 'Document';
        const isImg = resourceType === 'Image';
        if (isImg ? !cfg.images : !isDoc && !cfg.subres) {
          await dbg.sendCommand('Fetch.continueRequest', { requestId });
          return;
        }
        const hit = docStore.get(request.url);
        if (hit.ok) {
          await dbg.sendCommand('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: headersFor(hit),
            body: hit.body.toString('base64'),
          });
          return;
        }
        await dbg.sendCommand('Fetch.continueRequest', { requestId });
        return;
      }

      // 响应阶段：把真实响应体留下来，下次用
      const isDoc = resourceType === 'Document';
      if (
        responseStatusCode === 200 &&
        settings.load().docstore &&
        !noDisk &&
        !bypassing(wcId) &&
        (isDoc || (resourceType === 'Image' ? settings.load().images : settings.load().subres))
      ) {
        const ctype = msgHeader(responseHeaders, 'content-type');
        const keep =
          (isDoc && /text\/html/i.test(ctype)) ||
          (resourceType === 'Image' && /^image\//i.test(ctype)) ||
          (!isDoc && resourceType !== 'Image' && /(text\/css|javascript|ecmascript|font|application\/x-font)/i.test(ctype));
        if (keep) {
          try {
            const res = await dbg.sendCommand('Fetch.getResponseBody', { requestId });
            const buf = res.base64Encoded ? Buffer.from(res.body, 'base64') : Buffer.from(res.body, 'utf8');
            docStore.put(request.url, {
              body: buf,
              headers: responseHeaders,
              method: request.method,
              kind: resourceType,
            });
          } catch {
            /* 取不到体就跳过，不影响加载 */
          }
        }
      }
      await dbg.sendCommand('Fetch.continueResponse', { requestId });
    } catch {
      try {
        await dbg.sendCommand('Fetch.continueRequest', { requestId });
      } catch {
        /* ignore */
      }
    }
  });

  const patterns = [];
  for (const t of CACHE_TYPES) {
    patterns.push({ urlPattern: '*', resourceType: t, requestStage: 'Request' });
    patterns.push({ urlPattern: '*', resourceType: t, requestStage: 'Response' });
  }
  try {
    await dbg.sendCommand('Fetch.enable', { patterns });
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
  // 被外部拽掉（DevTools 打开等）就忘掉这个 id，下次还能重新挂
  dbg.on('detach', () => docAttached.delete(wcId));

  return { ok: true };
}

/**
 * 悬停采集：页面里把链接报给主进程。
 *
 * 为什么不用 Page.addScriptToEvaluateOnNewDocument：guest 从 about:blank 跳到
 * http 页会换渲染进程，挂在新文档上的脚本随旧进程一起丢了（实测 bound=false）。
 * 所以每次 dom-ready 重新注入一次，直接 evaluate 到已加载的文档里。
 */
const HOVER_SRC = [
  '(() => {',
  '  if (window.__shuHoverBound) return 0;',
  '  window.__shuHoverBound = true;',
  "  window.addEventListener('mouseover', (e) => {",
  '    let n = e.target;',
  '    for (let i = 0; i < 4 && n; i += 1) {',
  "      if (n.tagName === 'A' && n.href) {",
  '        if (n.href !== window.__shuHoverLast) {',
  '          window.__shuHoverLast = n.href;',
  '          try { window.__shuHover(n.href); } catch (err) {}',
  '        }',
  '        return;',
  '      }',
  '      n = n.parentElement;',
  '    }',
  '  }, true);',
  '  return 1;',
  '})();',
].join('\n');

/**
 * 二级页面收进同一窗口新标签。
 *
 * setWindowOpenHandler 对 webview guest 不生效（实测 window.open 照样弹出独立窗口），
 * 所以这里走页内注入：接管 window.open，拦 target=_blank 的点击，
 * 通过 CDP binding 把地址抛回主进程，再由渲染端 addTab。
 */
const OPEN_SRC = [
  '(() => {',
  '  if (window.__shuOpenBound) return 0;',
  '  window.__shuOpenBound = true;',
  '  const send = (u) => { try { window.__shuOpen(new URL(String(u), location.href).href); } catch (e) {} };',
  '  const orig = window.open;',
  '  window.open = function (u, n, f) {',
  '    if (!u) return orig ? orig.call(window, u, n, f) : null;',
  '    send(u);',
  '    return null;',
  '  };',
  '  document.addEventListener("click", function (e) {',
  '    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;',
  '    if (!a) return;',
  '    const t = (a.getAttribute("target") || "").toLowerCase();',
  '    if (t === "_blank") { e.preventDefault(); send(a.href); }',
  '  }, true);',
  '  document.addEventListener("auxclick", function (e) {',
  '    if (e.button !== 1) return;',
  '    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;',
  '    if (!a) return;',
  '    e.preventDefault(); send(a.href);',
  '  }, true);',
  '  return 1;',
  '})();',
].join('\n');

async function installOpen(wcId) {
  let dbg = dbgFor(wcId);
  if (!dbg) {
    // guest 刚 attach 时偶尔还挂不上，等一下再试一次
    await new Promise((r) => setTimeout(r, 300));
    dbg = dbgFor(wcId);
  }
  if (!dbg) {
    if (process.env.SHU_DEBUG) console.log('[open-hook] no-debugger', wcId);
    return { ok: false, reason: 'no-debugger' };
  }
  try {
    await dbg.sendCommand('Runtime.enable', {});
  } catch {
    /* 继续 */
  }
  try {
    await dbg.sendCommand('Runtime.addBinding', { name: '__shuOpen' });
  } catch {
    /* 绑过就算 */
  }
  if (!installOpen.wired) installOpen.wired = new Set();
  if (!installOpen.wired.has(wcId)) {
    installOpen.wired.add(wcId);
    dbg.on('message', (_e, method, params) => {
      if (method !== 'Runtime.bindingCalled' || !params || params.name !== '__shuOpen') return;
    let url = '';
    try {
      const v = JSON.parse(params.payload || '""');
      url = typeof v === 'string' ? v : String(v || '');
    } catch {
      url = String(params.payload || '');
    }
    if (!url) return;
    if (!/^https?:/i.test(url) && !/^file:/i.test(url)) return;
      if (!win || win.isDestroyed()) return;
      win.webContents.send('shell:newtab', { url, foreground: true });
    });
  }
  try {
    const r = await dbg.sendCommand('Runtime.evaluate', { expression: OPEN_SRC, returnByValue: true });
    if (process.env.SHU_DEBUG) console.log('[open-hook]', wcId, r && r.result && r.result.value);
  } catch (err) {
    if (process.env.SHU_DEBUG) console.log('[open-hook] fail', wcId, String(err && err.message));
  }
  return { ok: true };
}

const GESTURE_FILE = path.join(__dirname, 'renderer', 'gesture-inpage.js');
let GESTURE_SRC = '';

/**
 * 页面内鼠标手势。
 *
 * 注入点跟「接管 window.open」相同：dom-ready 时 Runtime.addBinding + evaluate。
 * 不用 webview 的 preload 属性——实测那边根本没执行（页面里连标记都没落下）。
 * 每次 dom-ready 都要重注入：换文档等于换渲染环境，上一份监听器已经没了。
 */
async function installGesture(wcId) {
  let dbg = dbgFor(wcId);
  if (!dbg) {
    await new Promise((r) => setTimeout(r, 200));
    dbg = dbgFor(wcId);
  }
  if (!dbg) return { ok: false, reason: 'no-debugger' };

  const cfg = settings.load();
  try {
    await dbg.sendCommand('Runtime.enable', {});
  } catch {
    /* 已经开过 */
  }
  try {
    await dbg.sendCommand('Runtime.addBinding', { name: '__shuGesture' });
  } catch {
    /* 绑过就算 */
  }
  try {
    await dbg.sendCommand('Runtime.addBinding', { name: '__shuDrag' });
  } catch {
    /* 绑过就算 */
  }
  if (!installGesture.wired) installGesture.wired = new Set();
  if (!installGesture.wired.has(wcId)) {
    installGesture.wired.add(wcId);
    dbg.on('message', (_e, method, params) => {
      if (method !== 'Runtime.bindingCalled' || !params) return;
      if (params.name === '__shuDrag') {
        let d = null;
        try {
          d = JSON.parse(params.payload || 'null');
        } catch {
          d = null;
        }
        if (d && d.kind && d.value && win && !win.isDestroyed()) {
          win.webContents.send('shell:drag', { kind: d.kind, value: String(d.value).slice(0, 2000) });
        }
        return;
      }
      if (params.name !== '__shuGesture') return;
      let act = '';
      try {
        const v = JSON.parse(params.payload || '""');
        act = typeof v === 'string' ? v : String(v || '');
      } catch {
        act = String(params.payload || '');
      }
      if (!act) return;
      if (!win || win.isDestroyed()) return;
      win.webContents.send('shell:gesture', act);
    });
  }

  if (!GESTURE_SRC) {
    try {
      GESTURE_SRC = fs.readFileSync(GESTURE_FILE, 'utf8');
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  }
  try {
    // 开关与颜色挂在 window 上：改设置时只要再 evaluate 这一句，不用重新注入整段脚本
    await dbg.sendCommand('Runtime.evaluate', {
      expression:
        'window.__shuGestureOn=' +
        (cfg.gestures !== false) +
        ';window.__shuGestureColor=' +
        JSON.stringify((cfg.branding && cfg.branding.accent) || '#9c6b2f') +
        ';window.__shuDragOn=' +
        (cfg.superDrag !== false) +
        ';window.__shuGestureMap=' +
        JSON.stringify(cfg.gesturesMap || {}) +
        ';',
      returnByValue: true,
    });
    await dbg.sendCommand('Runtime.evaluate', { expression: GESTURE_SRC, returnByValue: true });
  } catch (err) {
    if (process.env.SHU_DEBUG) console.log('[gesture] fail', String((err && err.message) || err));
  }
  return { ok: true };
}

async function installHover(wcId) {  const dbg = dbgFor(wcId);
  if (!dbg) return { ok: false, reason: 'no-debugger' };
  try {
    await dbg.sendCommand('Runtime.enable', {});
  } catch {
    /* enable 失败也继续试 binding */
  }
  try {
    await dbg.sendCommand('Runtime.addBinding', { name: '__shuHover' });
  } catch {
    /* 已经绑过就会抛，忽略 */
  }
  try {
    const r = await dbg.sendCommand('Runtime.evaluate', { expression: HOVER_SRC, returnByValue: true });
    return { ok: true, bound: r && r.result && r.result.value === 1 };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

/** 拿一个可用调试句柄：文档缓存已经挂过就复用，没挂过就现挂 */
function dbgFor(wcId) {
  if (guestDbg.has(wcId)) return guestDbg.get(wcId);
  const wc = webContents.fromId(wcId);
  if (!wc) return null;
  try {
    wc.debugger.attach('1.3');
  } catch {
    return null;
  }
  guestDbg.set(wcId, wc.debugger);
  wc.once('destroyed', () => guestDbg.delete(wcId));
  return wc.debugger;
}

/* ---------------- 资源嗅探（1.10.0） ---------------- */
const sniffed = new Set();
const sniffWired = new Set();
const sniffPushAt = new Map();

/**
 * 点「下载」之后：直链交给已有的下载接管；m3u8 先读清单再决定。
 * 加密（#EXT-X-KEY）/ DASH 在这里就返回明确原因，不会偷偷下个没用的文件。
 */
async function sniffDownload({ wcId, url, mime, pageUrl }) {
  const kind = sniff.kindOf(url || '', mime || '');
  if (!kind) return { ok: false, reason: '这条不是媒体资源' };
  if (kind === 'dash') return { ok: false, reason: 'DASH（.mpd）通常与 DRM 绑定，不提供下载' };
  const wc = webContents.fromId(wcId);
  if (!wc) return { ok: false, reason: '标签已关闭' };

  if (kind === 'hls') {
    const dest = uniquePath(dlDir(), 'stream-' + stamp() + '.ts');
    const key = wcId + ':' + url;
    const send = (patch) => {
      if (win && !win.isDestroyed()) win.webContents.send('shell:sniffProgress', { key, url, ...patch });
    };
    send({ state: 'start', name: path.basename(dest) });
    sniff
      .downloadHls(url, pageUrl, dest, (p) => send({ state: 'progress', ...p }))
      .then((r) => {
        send({ state: 'done', bytes: r.bytes, segments: r.segments, file: dest });
        sniff.setNote(wcId, url, '已存 ' + path.basename(dest));
        pushSniff(wcId);
      })
      .catch((err) => {
        const msg = String((err && err.message) || err);
        send({ state: 'error', message: msg });
        sniff.setNote(wcId, url, err && err.code === 'DRM' ? '加密流 · 不提供下载' : msg.slice(0, 40));
        pushSniff(wcId);
      });
    return { ok: true, async: true, file: dest };
  }

  // mp4 / webm / mp3 / m4a：直接交给下载接管，进度进下载条
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    name = '';
  }
  wc.downloadURL(url);
  return { ok: true, direct: true, name };
}


/** 有变化就推给界面，但 400ms 内只推一次：分片会密集到达，逐条推会把壳拖死 */
function pushSniff(wcId) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  if (now - (sniffPushAt.get(wcId) || 0) < 400) {
    if (sniffPushAt.get(wcId + ':p')) return;
    sniffPushAt.set(wcId + ':p', 1);
    setTimeout(() => {
      sniffPushAt.delete(wcId + ':p');
      pushSniff(wcId);
    }, 400);
    return;
  }
  sniffPushAt.set(wcId, now);
  try {
    win.webContents.send('shell:sniff', { wcId, ...sniff.list(wcId) });
  } catch {
    /* 窗口在关 */
  }
}

/**
 * 网络侧：走同一条调试通道开 Network 域。
 * 为什么不用 session.webRequest：那玩意儿是「按会话」广播的，拿不到 tab 身份，
 * 多标签同时播就分不清哪个流属于哪一页；CDP 是每 guest 一条连接，天然带归属。
 */
async function installSniff(wcId) {
  if (sniffed.has(wcId)) return { ok: true, cached: true };
  const dbg = dbgFor(wcId);
  if (!dbg) return { ok: false, reason: 'no-debugger' };

  // 监听必须先挂上、再发 enable：本机百毫秒内首屏就加载完了，
  // 命令队列走完一轮再去注册，第一波响应就全漏了。这里只挂一次。
  if (!sniffWired.has(wcId)) {
    sniffWired.add(wcId);
    // DRM 信号：页面里的探针只能告诉我们「这是加密页」，不告诉我们加了什么密
    dbg.on('message', (_e, method, params) => {
      if (method !== 'Runtime.bindingCalled' || !params || params.name !== '__shuDrm') return;
      if (process.env.SHU_DEBUG) console.error('[drm-binding]', wcId, params.payload);
      let why = '';
      try {
        why = JSON.parse(params.payload || '""');
      } catch {
        why = String(params.payload || '');
      }
      sniff.markDrm(wcId, why || 'EME');
      pushSniff(wcId);
    });
    dbg.on('message', (_e, method, params) => {
      if (method !== 'Network.responseReceived' || !params || !params.response) return;
      if (!settings.load().sniff) return;
      const res = params.response;
      const item = sniff.add(wcId, { url: res.url, mime: res.mimeType, size: res.encodedDataLength || 0 });
      if (item) pushSniff(wcId);
    });
  }

  // 先塞「页面首个脚本之前」的那段探针：这条命令排在队列最前面，
  // 才可能赶在页面脚本之前落地；Network.enable 反而可以稍后一点。
  const boot = (async () => {
    try {
      await dbg.sendCommand('Page.enable', {});
      await dbg.sendCommand('Runtime.enable', {});
      await dbg.sendCommand('Runtime.addBinding', { name: '__shuDrm' });
      await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: DRM_SRC });
    } catch (err) {
      /* 老内核不支持就退回 dom-ready 那次注入 */
      if (process.env.SHU_DEBUG) console.error('[sniff-boot]', String((err && err.message) || err));
    }
  })();
  try {
    await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
  } catch (err) {
    await boot.catch(() => {});
    return { ok: false, reason: String((err && err.message) || err) };
  }
  await boot.catch(() => {});
  sniffed.add(wcId);
  const wc0 = webContents.fromId(wcId);
  if (wc0) {
    wc0.once('destroyed', () => {
      sniffed.delete(wcId);
      sniffWired.delete(wcId);
      sniff.dropTab(wcId);
    });
  }
  return { ok: true };
}

/** DRM 探针：EME 事件 / requestMediaKeySystemAccess 调用 → 这个标签就是加密页 */
const DRM_SRC = `(() => {
  if (window.__shuDrmOn) return 1;
  window.__shuDrmOn = true;
  const say = (why) => {
    // 双保险：页面里留个记号（主进程读得到），再往主进程推一次（推不到也不影响判定）
    try { window.__shuDrmFlag = String(why || 'EME'); } catch (e) {}
    try { window.__shuDrm(String(why || 'EME')); } catch (e) {}
  };
  try {
    document.addEventListener('encrypted', (e) => {
      const t = e && e.target;
      say('encrypted:' + ((t && (t.currentSrc || t.src)) || 'media'));
    }, true);
  } catch (e) {}
  try {
    const orig = navigator.requestMediaKeySystemAccess;
    if (orig) {
      navigator.requestMediaKeySystemAccess = function (ks, cfgs) {
        say('key-system:' + String(ks || ''));
        return orig.apply(this, arguments);
      };
    }
  } catch (e) {}
  return 1;
})()`;

/** 读页面里的加密记号：绑定事件在部分内核对 guest 不回声，读变量最稳 */
async function readDrmFlag(wcId) {
  const dbg = guestDbg.get(wcId) || dbgFor(wcId);
  if (!dbg) return '';
  try {
    const r = await dbg.sendCommand('Runtime.evaluate', {
      expression: 'window.__shuDrmFlag||""',
      returnByValue: true,
    });
    return String((r && r.result && r.result.value) || '');
  } catch {
    return '';
  }
}

async function installDrmProbe(wcId) {
  const dbg = dbgFor(wcId);
  if (!dbg) return { ok: false };
  try {
    await dbg.sendCommand('Runtime.enable', {});
  } catch {
    /* ignore */
  }
  try {
    await dbg.sendCommand('Runtime.addBinding', { name: '__shuDrm' });
  } catch {
    /* 已绑过 */
  }
  try {
    await dbg.sendCommand('Runtime.evaluate', { expression: DRM_SRC, returnByValue: true });
  } catch {
    /* 页面 CSP 挡住也认，Network 侧仍能嗅到明文流 */
  }
  return { ok: true };
}


/* ---------------- 代理 · 老板键 · 截图 · 书签 ---------------- */

/** 代理：三个分区 + 默认会话一起改，只在下一次导航生效（不会打断正在加载的页面） */
async function applyProxy() {
  const cfg = settings.load();
  const p = cfg.proxy || { mode: 'system', rules: '' };
  let config = { mode: 'system' };
  if (p.mode === 'direct') config = { mode: 'direct' };
  else if (p.mode === 'custom' && p.rules) config = { mode: 'fixed_servers', proxyRules: p.rules };
  const sessions = [session.defaultSession, ...PARTITIONS.map((x) => session.fromPartition(x))];
  const out = [];
  for (const s of sessions) {
    try {
      await s.setProxy(config);
      out.push(true);
    } catch (err) {
      out.push(String((err && err.message) || err));
    }
  }
  return { ok: out.every((x) => x === true), mode: config.mode, detail: out };
}

/** 老板键：再按一次切回来。注册失败（被别的软件占了）就返回原因，不静默 */
function applyBossKey() {
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* ignore */
  }
  const key = settings.load().bossKey;
  if (!key) return { ok: true, key: '' };
  try {
    const got = globalShortcut.register(key, () => {
      if (!win || win.isDestroyed()) return;
      if (win.isVisible() && !win.isMinimized()) {
        win.hide();
      } else {
        win.show();
        win.focus();
      }
    });
    return got ? { ok: true, key } : { ok: false, key, reason: '这个组合被别的程序占了' };
  } catch (err) {
    return { ok: false, key, reason: String((err && err.message) || err) };
  }
}

function savePng(buf, suggested) {
  const r0 = dialog.showSaveDialogSync(win, {
    title: '保存截图',
    defaultPath: path.join(app.getPath('pictures'), suggested),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  });
  if (!r0) return { ok: false, reason: 'cancel' };
  try {
    fs.writeFileSync(r0, buf);
    return { ok: true, file: r0 };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/**
 * 清除痕迹：一次把「能证明你上网了」的东西全擦掉。
 * 分四层，逐层报数，用户能看见到底清了什么，而不是一个「已完成」。
 */
async function clearTraces() {
  const out = { cache: 0, storage: 0, docs: 0, snaps: 0, usage: 0, failed: [] };
  const sessions = [session.defaultSession, ...PARTITIONS.map((p) => session.fromPartition(p)), session.fromPartition('ghost')];
  // 五套会话并行清：串行时会等 5 次「缓存 → 存储」，体感明显；Promise.all 后 ≈ 一套的时间
  await Promise.all(
    sessions.map(async (s) => {
      try {
        await s.clearCache();
        out.cache += 1;
      } catch (err) {
        out.failed.push('cache:' + String((err && err.message) || err));
      }
      try {
        await s.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'websql', 'serviceworkers', 'cachestorage'] });
        out.storage += 1;
      } catch (err) {
        out.failed.push('storage:' + String((err && err.message) || err));
      }
    }),
  );
  try {
    out.docs = docStore.clear() ? 1 : 1;
  } catch {
    /* 目录不存在也算清干净 */
  }
  try {
    const dir = snapDir();
    const files = fs.readdirSync(dir);
    files.forEach((f) => {
      try {
        fs.unlinkSync(path.join(dir, f));
        out.snaps += 1;
      } catch {
        /* 单个删不掉不阻断 */
      }
    });
  } catch {
    /* 没有目录 */
  }
  try {
    usage.clear();
    out.usage = 1;
  } catch {
    /* ignore */
  }
  // 会话记录也要抹掉，否则下次启动又把页面开回来
  try {
    settings.save({ lastSession: [] });
  } catch {
    /* ignore */
  }
  return { ok: out.failed.length === 0, ...out };
}

function wireDesktopIpc() {
  // 可视区截图：渲染端拿 NativeImage 转 PNG 递过来
  ipcMain.handle('shot:save', (_e, payload) => {
    const bytes = payload && payload.png;
    if (!bytes) return { ok: false, reason: '没有图' };
    return savePng(Buffer.from(bytes), '枢截图-' + stamp() + '.png');
  });

  // 整页截图：走 CDP，能拿到视口外的部分
  ipcMain.handle('shot:full', async (_e, wcId) => {
    const dbg = dbgFor(Number(wcId) || 0);
    if (!dbg) return { ok: false, reason: '这个标签还没就绪' };
    try {
      const r = await dbg.sendCommand('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        fromSurface: true,
      });
      return savePng(Buffer.from(r.data, 'base64'), '枢整页-' + stamp() + '.png');
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('bm:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入书签（Chrome / Edge / Firefox / 搜狗 / 360 导出的 HTML 都吃）',
      properties: ['openFile'],
      filters: [{ name: '书签 HTML', extensions: ['html', 'htm'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, reason: 'cancel' };
    try {
      const text = fs.readFileSync(r.filePaths[0], 'utf8');
      const items = bookmarkFile.parseHtml(text);
      return { ok: true, items };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('bm:export', async (_e, list) => {
    const r0 = dialog.showSaveDialogSync(win, {
      title: '导出书签',
      defaultPath: path.join(app.getPath('documents'), '枢浏览器-书签.html'),
      filters: [{ name: '书签 HTML', extensions: ['html'] }],
    });
    if (!r0) return { ok: false, reason: 'cancel' };
    try {
      fs.writeFileSync(r0, bookmarkFile.toHtml(list || []), 'utf8');
      return { ok: true, file: r0 };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('proxy:apply', () => applyProxy());
  ipcMain.handle('boss:apply', () => applyBossKey());
  ipcMain.handle('privacy:clear', () => clearTraces());

  /* ---- 1.10.0 资源嗅探 ---- */
  ipcMain.handle('sniff:list', async (_e, wcId) => {
    // 刚打开开关的标签还没挂上 Network 域，这里补一次（幂等）
    if (settings.load().sniff) await installSniff(wcId).catch(() => {});
    const why = await readDrmFlag(wcId);
    if (why) sniff.markDrm(wcId, why);
    return sniff.list(wcId);
  });
  ipcMain.handle('sniff:clear', (_e, wcId) => {
    sniff.clear(wcId);
    return sniff.list(wcId);
  });
  ipcMain.handle('sniff:download', (_e, payload) => sniffDownload(payload || {}));
  // 关窗口前最后两秒里跳过的页面，靠这条同步落盘：invoke 还没回来进程就退了
  ipcMain.on('session:flush', (_e, list) => {
    try {
      settings.save({ lastSession: Array.isArray(list) ? list.slice(0, 24) : [] });
    } catch {
      /* 退出路径上不抛 */
    }
  });
}

/**
 * 键盘：照 360 / 搜狗 的习惯做一张表，壳与网页两边共用。
 * 返回动作名（渲染端执行），返回空串表示不拦、交给网页。
 */
function shortcutOf(input) {
  if (!input || input.type !== 'keyDown') return '';
  const k = String(input.key || '').toLowerCase();
  const ctrl = !!input.control || !!input.meta;
  const shift = !!input.shift;
  const alt = !!input.alt;

  if (ctrl && shift && k === 't') return 'reopen';
  if (ctrl && !shift && k === 't') return 'newTab';
  if (ctrl && !shift && k === 'w') return 'closeTab';
  if (ctrl && k === 'tab') return shift ? 'prevTab' : 'nextTab';
  if (ctrl && !alt && /^[1-9]$/.test(k)) return 'tabN:' + k;
  if (ctrl && !shift && k === 'f') return 'find';
  // 无痕标签：内存分区，关掉窗口什么都不留
  if (ctrl && shift && k === 'n') return 'ghostTab';
  if (ctrl && shift && k === 'delete') return 'clearData';
  if (ctrl && !shift && k === 'l') return 'focusAddr';
  if (alt && k === 'd') return 'focusAddr';
  if (!ctrl && !alt && k === 'f6') return 'focusAddr';
  if (ctrl && !shift && k === 'd') return 'bookmark';
  if (ctrl && !shift && k === 'b') return 'toggleBar';
  if (ctrl && !shift && k === 'j') return 'downloads';
  if (ctrl && !shift && k === 'r') return 'reloadActive';
  if (ctrl && shift && k === 'r') return 'hardReload';
  if (!ctrl && k === 'f5') return shift ? 'hardReload' : 'reloadActive';
  if (alt && k === 'left') return 'back';
  if (alt && k === 'right') return 'forward';
  if (alt && k === 'home') return 'home';
  if (!ctrl && !alt && k === 'f11') return 'fullscreen';
  if (!ctrl && !alt && k === 'f12') return 'devtools';
  if (ctrl && (k === '=' || k === '+')) return 'zoomIn';
  if (ctrl && k === '-') return 'zoomOut';
  if (ctrl && k === '0') return 'zoomReset';
  return '';
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#EDEFEA',
    title: '枢',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  // 壳自身禁止 Reload：重载会把还活着的 webview 全部撕掉（Chromium guest view 会直接崩）
  // 快捷键同时在这里翻译一遍：焦点在网页里时，渲染端 document 收不到按键。
  win.webContents.on('before-input-event', (event, input) => {
    const cmd = shortcutOf(input);
    if (!cmd) return;
    event.preventDefault();
    win.webContents.send('shell:shortcut', cmd);
  });

  /**
   * 二级页面收进本窗口的新标签：window.open / target=_blank 全部拦下，
   * 交给渲染端 addTab。注意必须挂 did-attach-webview——
   * app 级的 web-contents-created 对 webview guest 不触发，挂了等于没挂。
   */
  win.webContents.on('did-attach-webview', (_e, guest) => {
    if (process.env.SHU_DEBUG) console.log('[attach-webview]', guest.getType(), guest.id);
    installOpen(guest.id);
    // 嗅探要赶在第一次导航前开 Network 域，否则首屏的流就漏了；关着就不挂，零开销
    if (settings.load().sniff) installSniff(guest.id).catch(() => {});
    if (process.env.SHU_DEBUG) console.log('[sniff-gate]', guest.id, settings.load().sniff);    // 页面里的按键也要过一遍同一张表：网页自己吃掉 Ctrl+T 是常事，浏览器不能失守
    guest.on('before-input-event', (event, input) => {
      const cmd = shortcutOf(input);
      if (!cmd) return;
      event.preventDefault();
      win.webContents.send('shell:shortcut', cmd);
    });
    // 每次导航都要重注入：页面一换文档，上一份 window.open 的补丁就没了
    guest.on('dom-ready', () => {
      installOpen(guest.id);
      applyCosmetic(guest);
      if (settings.load().hoverPreload) installHover(guest.id);
      installGesture(guest.id);
      installDrmProbe(guest.id).catch(() => {});
    });
    // 换页在导航「开始」时就清账：DRM 探针在解析阶段就会上报，
    // 若等到 dom-ready 再清，会把刚记下的加密标记一起清掉。
    guest.on('did-start-navigation', (ev, url, isInPlace, isMainFrame) => {
      if (isMainFrame === false) return;
      sniff.setPage(guest.id, url, true);
      if (settings.load().sniff) pushSniff(guest.id);
    });
    // 页内查找的计数从 guest 转回界面：
    // <webview> 自身的 found-in-page 在实测里不触发（findInPage 返回了 requestId，事件却不来），
    // 只有主进程这一侧的 webContents 事件是可靠的。
    guest.on('found-in-page', (_ev, result) => {
      if (win && !win.isDestroyed()) win.webContents.send('shell:found', { wcId: guest.id, result });
    });
    guest.setWindowOpenHandler(({ url }) => {      if (process.env.SHU_DEBUG) console.log('[newtab]', url);
      try {
        if (/^https?:/i.test(url) || /^file:/i.test(url)) {
          win.webContents.send('shell:newtab', { url, foreground: true });
        }
      } catch {
        /* ignore */
      }
      return { action: 'deny' };
    });
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

/**
 * 兜底：万一还有弹窗漏出来（比如跨域 iframe 里调用），立刻收成标签并关窗，
 * 用户看到的只会是「新标签」。只处理有父窗口的子窗口，探测窗口不受影响。
 */
app.on('browser-window-created', (_e, w) => {
  if (!win || w === win || !w.getParentWindow()) return;
  try {
    w.hide();
  } catch {
    /* ignore */
  }
  let done = false;
  const grab = () => {
    if (done) return;
    done = true;
    try {
      const u = w.webContents.getURL();
      if (/^https?:/i.test(u) && win && !win.isDestroyed()) win.webContents.send('shell:newtab', { url: u });
    } catch {
      /* ignore */
    }
    try {
      w.destroy();
    } catch {
      /* ignore */
    }
  };
  try {
    w.webContents.once('did-finish-load', grab);
  } catch {
    /* ignore */
  }
  setTimeout(grab, 1500);
});

/**
 * 必须在 webview 一创建就挂拦截，不能等渲染端 dom-ready——
 * 那时第一份文档已经下载完毕，拦不到就等于没挂。
 * 只挂本产品的三个会话分区，探测窗口用的是普通 BrowserWindow，不受影响。
 */

/**
 * 元素隐藏：把订阅里的 ## 规则拼成一张 CSS，交给内核的样式引擎吃。
 * 为什么不逐条 querySelectorAll：上万条规则在 JS 里跑，每帧几十毫秒，
 * 页面上滚动一下就能看见掉帧；拼成 CSS 后匹配由 Blink C++ 侧完成，
 * 成本随页面上元素数量线性增长，而且不占主线程。
 * 每次 dom-ready 都要重插——换文档等于换了一张样式表。
 */
const cosStat = { pages: 0, rules: 0, bytes: 0 };

function applyCosmetic(wc) {
  try {
    if (!settings.load().adblock || !settings.load().cosmetic) return;
    const subs = adsubs.get();
    if (!subs) return;
    const u = wc.getURL();
    if (!/^https?:/i.test(u)) return;
    const host = new URL(u).hostname;
    const css = subs.cosmeticFor(host);
    if (process.env.SHU_DEBUG) console.log('[cos]', host, css.length, JSON.stringify(css.slice(0, 120)));
    if (!css) return;
    wc.insertCSS(css, { cssOrigin: 'user' }).catch(() => {});
    cosStat.pages += 1;
    cosStat.bytes += css.length;
    cosStat.rules = subs.totalRules();
  } catch {
    /* 注入失败就当没有这层，绝不因为隐藏广告位把页面搞崩 */
  }
}

app.on('web-contents-created', (_event, wc) => {
  try {
    // 只挂 webview（标签页）。探测窗口是普通 BrowserWindow，不在此列。
    // 不按分区过滤：guest 刚创建时 session 还没换成目标分区，筛了会全漏。
    if (wc.getType() !== 'webview') return;
    attachDocStore(wc.id);
    // 每次文档就绪都补一次：换进程后脚本会丢，这一层不能只挂一次
    wc.on('dom-ready', () => {
      applyCosmetic(wc);
      if (!settings.load().hoverPreload) return;
      installHover(wc.id);
    });
  } catch {
    /* 挂不上不影响加载 */
  }
});

/**
 * 下载目录：设置里指定的优先，其次环境变量，最后系统「下载」。
 * 设成不存在或没写权限的目录会让每次下载都失败，所以这里先兜一层。
 */
function dlDir() {
  const want = String(settings.load().downloadDir || '').trim();
  if (want) {
    try {
      fs.mkdirSync(want, { recursive: true });
      return want;
    } catch {
      /* 目录建不出来就回退，不能让下载直接报废 */
    }
  }
  return process.env.SHU_DL_DIR || app.getPath('downloads');
}

/** 下载统一收进自己的管理器：页面点什么都走这里，不再弹系统另存为 */
const downloads = new Map();

/** 预连接统计：只用来验证「预热真的发生了」，不参与任何逻辑 */
const preStat = { calls: 0, fails: 0, lastMs: 0, lastHost: '' };

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let p = path.join(dir, name);
  let i = 1;
  while (fs.existsSync(p)) {
    p = path.join(dir, base + ' (' + i + ')' + ext);
    i += 1;
    if (i > 999) break;
  }
  return p;
}

function attachDownloads(sess) {
  if (sess.__shuDl) return;
  sess.__shuDl = true;
  sess.on('will-download', (event, item) => {
    if (!settings.load().downloads) return; // 关掉就回到 Electron 默认（弹系统另存为）
    const id = crypto.randomUUID();
    const name = item.getFilename() || 'download';
    try {
      item.setSavePath(uniquePath(dlDir(), name));
    } catch {
      /* 保存路径设不进去就让它走默认 */
    }
    downloads.set(id, item);
    const push = (patch) => {
      for (const w of BrowserWindow.getAllWindows()) {
        w.webContents.send('shell:download', {
          id,
          name,
          savePath: item.getSavePath() || '',
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
          ...patch,
        });
      }
    };
    push({ state: 'started' });
    item.on('updated', (_e, state) => push({ state: state === 'progressing' ? 'progress' : state }));
    item.once('done', (_e, state) => {
      push({ state });
      if (state === 'completed') downloads.delete(id);
    });
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  pruneSnapshots();
  docStore.prune();

  // 广告拦截、下载接管都挂在每个分区的会话上：换剖面换分区，规则要跟着走一遍
  // 'ghost' 不带 persist 前缀 = 内存会话，无痕标签也照样走拦截与下载接管
  for (const part of ['persist:shu-core', 'persist:shu-compat', 'persist:shu-legacy', 'ghost']) {
    try {
      const sess = session.fromPartition(part);
      adblock.attach(sess, () => settings.load().adblock);
      attachDownloads(sess);
    } catch {
      /* 分区还没建起来就下次再说 */
    }
  }

  // 扩展：先读目录，再逐分区挂。坏扩展只记错，不阻断启动。
  extensions.init(app.getPath('userData'));
  attachExtensions().then((r) => {
    if (process.env.SHU_DEBUG) console.log('[ext]', JSON.stringify(r));
  });

  // 桌面级设置：IPC 先挂上，代理与老板键再各自落地
  wireDesktopIpc();
  applyProxy().then((r) => {
    if (process.env.SHU_DEBUG) console.log('[proxy]', JSON.stringify(r));
  });
  const bk = applyBossKey();
  if (process.env.SHU_DEBUG) console.log('[boss]', JSON.stringify(bk));


  /**
   * 预连接：地址栏刚敲出域名就先做 DNS + TCP + TLS，
   * 回车时 Chromium 直接复用已建立的连接，省掉首字节前的往返。
   * 这里只发一次、不重试、失败静默——预热只是优化，绝不能变成新的故障点。
   */
  ipcMain.handle('net:preconnect', async (_e, rawUrl) => {
    if (process.env.SHU_NOPRECONNECT === '1') return { ok: false, skipped: 'env' };
    if (!settings.load().preconnect) return { ok: false, skipped: 'off' };
    let u;
    try {
      u = new URL(String(rawUrl));
    } catch {
      return { ok: false, skipped: 'bad' };
    }
    if (!/^https?:$/.test(u.protocol)) return { ok: false, skipped: 'scheme' };
    const t0 = Date.now();
    try {
      await session.fromPartition('persist:shu-core').preconnect({ url: u.origin + '/', numSockets: 2 });
      const ms = Date.now() - t0;
      preStat.calls += 1;
      preStat.lastMs = ms;
      preStat.lastHost = u.hostname;
      return { ok: true, ms, host: u.hostname };
    } catch (err) {
      preStat.fails += 1;
      return { ok: false, reason: String(err && err.message) };
    }
  });
  ipcMain.handle('net:preStat', () => ({ ...preStat }));

  /**
   * 解析主机名并计时。用来验证「预连接是否真的把 DNS 缓存焐热了」——
   * 冷解析要走一次递归查询，热点解析直接命中 Chromium 的主机缓存。
   */
  ipcMain.handle('net:resolveHost', async (_e, host) => {
    const h = String(host || '').replace(/^https?:\/\//, '').split('/')[0];
    if (!h) return { ok: false };
    const t0 = Date.now();
    try {
      const r = await session.fromPartition('persist:shu-core').resolveHost(h);
      return { ok: true, ms: Date.now() - t0, n: (r && r.endpoints || []).length };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, reason: String(err && err.message) };
    }
  });

  ipcMain.handle('sys:pickFolder', async () => {
    try {
      const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false };
      return { ok: true, path: r.filePaths[0] };
    } catch (err) {
      return { ok: false, reason: String(err && err.message) };
    }
  });

  ipcMain.handle('profiles:list', () => PROFILES);
  ipcMain.handle('rules:get', () => loadRules());
  ipcMain.handle('rules:save', (_e, list) => saveRules(list));
  ipcMain.handle('rules:hit', (_e, domain) => {
    const rule = matchRule(domain);
    if (!rule) return false;
    bumpHit(rule.id);
    return true;
  });
  ipcMain.handle('detect', (_e, url) => detect(url));
  ipcMain.handle('doc:attach', (_e, wcId) => attachDocStore(wcId));
  ipcMain.handle('doc:bypass', (_e, wcId) => {
    docBypass(wcId);
    return true;
  });
  ipcMain.handle('doc:stat', () => {
    const s = settings.load();
    const st = docStore.stats();
    return { on: DOCSTORE_ON && s.docstore, ttlMin: s.docTtlMin, files: st.files, bytes: st.bytes, newest: st.newest };
  });
  ipcMain.handle('doc:clear', () => docStore.clear());
  ipcMain.handle('settings:get', () => settings.load());
  // 查看源码：自己取文本、自己转义，存成临时 HTML 再开一个标签，
  // 比 view-source: 稳（后者在部分站点会被直接拒掉）
  ipcMain.handle('tool:source', async (_e, url) => {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      const text = await res.text();
      const capped = text.length > 600000 ? text.slice(0, 600000) + '\n\n<!-- 已截断 -->' : text;
      const esc = capped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const file = path.join(app.getPath('temp'), 'shu-source-' + Date.now() + '.html');
      fs.writeFileSync(
        file,
        '<!doctype html><meta charset="utf-8"><title>源码 ' + url + '</title>' +
          '<style>body{background:#17191b;color:#d7dbd3;margin:0;padding:16px;font:12px/1.6 ui-monospace,Consolas,monospace}' +
          'pre{white-space:pre-wrap;word-break:break-all}</style><pre>' + esc + '</pre>',
      );
      return { ok: true, file: 'file://' + file.replace(/\\/g, '/') };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('download:action', (_e, payload) => {
    const { id, action } = payload || {};
    const item = downloads.get(id);
    if (!item) return { ok: false, reason: 'no-item' };
    if (action === 'cancel') {
      try {
        item.cancel();
      } catch {
        /* 已经结束 */
      }
      return { ok: true };
    }
    if (action === 'show') {
      const p = item.getSavePath();
      if (p) shell.showItemInFolder(p);
      return { ok: true, path: p };
    }
    return { ok: false };
  });
  ipcMain.handle('guard:script', () => (settings.load().downloadGuard ? guard.GUARD_SCRIPT : ''));
  ipcMain.handle('ad:stat', () => {
    const st = adblock.stats();
    return { on: settings.load().adblock, blocked: st.blocked, lastUrl: st.lastUrl };
  });
  ipcMain.handle('ad:test', (_e, url) => adblock.match(url));
  ipcMain.handle('ad:detail', (_e, url) => adblock.detail(url));
  ipcMain.handle('ad:hits', () => ({ on: settings.load().adblock, hits: adblock.hits() }));
  ipcMain.handle('ad:hitsClear', () => {
    adblock.clearHits();
    return true;
  });
  adsubs.init(app.getPath('userData'));
  usage.init(app.getPath('userData'));
  ipcMain.handle('usage:visit', (_e, payload) => usage.record(payload && payload.url, payload && payload.title));
  ipcMain.handle('usage:top', (_e, n) => usage.top(n || 8));
  ipcMain.handle('usage:clear', () => {
    usage.clear();
    return true;
  });
  ipcMain.handle('subs:list', () => ({ items: adsubs.get().list(), builtin: adsubs.BUILTIN, total: adsubs.get().totalRules() }));
  ipcMain.handle('subs:add', (_e, payload) => {
    const url = String((payload && payload.url) || '').trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, reason: '只接受 http(s) 规则地址' };
    try {
      adsubs.get().add(url, payload && payload.name);
      return { ok: true, items: adsubs.get().list() };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  });
  ipcMain.handle('subs:update', async (_e, id) => {
    try {
      const r = await adsubs.get().update(String(id));
      return { ok: true, items: r.items, total: adsubs.get().totalRules(), notModified: !!r.notModified, elapsed: r.elapsed };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  });
  ipcMain.handle('subs:updateAll', async () => {
    try {
      const out = await adsubs.get().updateAll();
      return { ok: true, out, items: adsubs.get().list(), total: adsubs.get().totalRules() };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  });
  ipcMain.handle('subs:toggle', (_e, payload) => {
    const items = adsubs.get().toggle(String(payload && payload.id), payload && payload.enabled);
    adsubs.get().reload();
    return { ok: true, items };
  });
  ipcMain.handle('subs:remove', (_e, id) => {
    const items = adsubs.get().remove(String(id));
    // 删完必须重载：只删列表项不清内存缓存，规则会继续生效（真 bug，别删这行）
    adsubs.get().reload();
    return { ok: true, items };
  });
  /** 手势开关现改现生效：只改页面里的一个布尔值，不重注入、不重载页面 */
  ipcMain.handle('gesture:set', async (_e, on) => {
    const ids = Array.from((installGesture.wired || new Set()));
    const cfg = settings.load();
    const accent = (cfg.branding && cfg.branding.accent) || '#9c6b2f';
    let n = 0;
    for (const id of ids) {
      const wc = webContents.fromId(id);
      if (!wc || wc.isDestroyed()) continue;
      try {
        await wc.debugger.sendCommand('Runtime.evaluate', {
          expression:
            'window.__shuGestureOn=' +
            (!!on) +
            ';window.__shuGestureColor=' +
            JSON.stringify(accent) +
            ';window.__shuDragOn=' +
            (cfg.superDrag !== false) +
            ';window.__shuGestureMap=' +
            JSON.stringify(cfg.gesturesMap || {}) +
            ';',
          returnByValue: true,
        });
        n += 1;
      } catch {
        /* 单个页面挂了不影响别的 */
      }
    }
    return { ok: true, touched: n };
  });

  /* ---------------- 扩展 ---------------- */
  ipcMain.handle('ext:list', () => {
    const parts = PARTITIONS.map((p) => {
      let live = 0;
      try {
        live = extensions.live(session.fromPartition(p)).length;
      } catch {
        live = 0;
      }
      return { partition: p, live };
    });
    return { items: extensions.list(), partitions: parts, stores: extensions.STORES };
  });

  /** 选文件装：crx（Chrome/Edge 商店原包）、xpi（Firefox）、zip（已解压目录打的包） */
  ipcMain.handle('ext:install', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择扩展包',
      properties: ['openFile'],
      filters: [
        { name: '扩展包', extensions: ['crx', 'xpi', 'zip'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, reason: 'cancel' };
    const res = extensions.installFromFile(r.filePaths[0]);
    if (!res.ok) return res;
    const report = await attachExtensions();
    return { ok: true, item: res.item, notes: res.notes, report: report.filter((x) => !x.ok) };
  });

  ipcMain.handle('ext:installDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择已解压的扩展目录',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, reason: 'cancel' };
    const res = extensions.installFromDir(r.filePaths[0]);
    if (!res.ok) return res;
    const report = await attachExtensions();
    return { ok: true, item: res.item, notes: res.notes, report: report.filter((x) => !x.ok) };
  });

  ipcMain.handle('ext:toggle', async (_e, payload) => {
    const { id, enabled } = payload || {};
    const before = extensions.list().find((x) => x.id === id);
    const res = extensions.setEnabled(id, enabled);
    if (res.ok && before) {
      if (enabled) await attachExtensions();
      else detachByPath(before.dir);
    }
    return res;
  });

  ipcMain.handle('ext:remove', async (_e, id) => {
    const before = extensions.list().find((x) => x.id === id);
    if (before) detachByPath(before.dir);
    return extensions.remove(String(id));
  });

  ipcMain.handle('ext:store', (_e, which) => extensions.openStore(which));

  /** 打开扩展自己的目录（装完想看看、或手动改点东西时用） */
  ipcMain.handle('ext:reveal', (_e, id) => {
    const it = extensions.list().find((x) => x.id === id);
    if (!it) return { ok: false };
    try {
      shell.showItemInFolder(it.dir);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('ad:reset', () => {
    adblock.reset();
    return true;
  });
  ipcMain.handle('tab:frozen', async (_e, payload) => {
    const { wcId, frozen } = payload || {};
    if (!wcId) return { ok: false, reason: 'no-id' };
    if (frozen && !settings.load().tabFreeze) return { ok: false, reason: 'off' };
    const dbg = dbgFor(wcId);
    if (!dbg) return { ok: false, reason: 'no-debugger' };
    try {
      await dbg.sendCommand('Page.setWebLifecycleState', { state: frozen ? 'frozen' : 'active' });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  // 给验收用：当前所有渲染进程的工作集合之和，专门用来量「冻结到底省了多少」
  ipcMain.handle('app:metrics', () => {
    try {
      const m = app.getAppMetrics();
      const renders = m.filter((x) => /Tab|Renderer/i.test(x.type || ''));
      const kb = renders.reduce((a, x) => a + ((x.memory && x.memory.workingSetSize) || 0), 0);
      // CPU 是冻结真正能省下来的那一项：冻结不释放内存，只是不再执行
      const cpu = renders.reduce((a, x) => a + (x.cpu && x.cpu.percentCPUUsage) || 0, 0);
      return {
        processes: m.length,
        renderers: renders.length,
        memMB: Math.round(kb / 1024),
        cpuPct: Math.round(cpu * 10) / 10,
      };
    } catch (err) {
      return { processes: 0, renderers: 0, memMB: 0, cpuPct: 0 };
    }
  });
  ipcMain.handle('settings:save', (_e, patch) => {
    const next = settings.save(patch);
    // 关了缓存就把已存的清掉，不留看不见的明文
    if (!next.docstore) docStore.clear();
    return next;
  });

  ipcMain.handle('snap:get', (_e, url) => {
    try {
      const cfg = settings.load();
      if (!cfg.snapshots) return { ok: false, reason: 'off' };
      const file = snapFile(url);
      const st = fs.statSync(file);
      const age = Date.now() - st.mtimeMs;
      if (age > cfg.snapDays * 24 * 3600 * 1000) return { ok: false };
      const buf = fs.readFileSync(file);
      return {
        ok: true,
        dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64'),
        age,
        bytes: buf.length,
      };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('snap:put', (_e, payload) => {
    try {
      const { url, dataUrl } = payload || {};
      if (!url || !dataUrl) return { ok: false };
      if (!settings.load().snapshots) return { ok: false, reason: 'off' };
      const b64 = String(dataUrl).split(',').pop();
      const buf = Buffer.from(b64, 'base64');
      if (buf.length < 2048) return { ok: false };
      fs.writeFileSync(snapFile(url), buf);
      return { ok: true, bytes: buf.length };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('open:ie', (_e, url) => {
    if (process.platform !== 'win32') {
      return { ok: false, reason: '真正的 IE 内核只在 Windows 上可用' };
    }
    try {
      spawn('cmd.exe', ['/c', 'start', '', 'iexplore.exe', url], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      }).unref();
      return { ok: true, reason: '已在 Internet Explorer 中打开' };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  });

  /**
   * 切核会话迁移：把当前剖面里该站点的 Cookie 搬到目标剖面。
   * 只搬 Cookie——纯 localStorage 存登录态的单页应用仍然要重新登录。
   */
  ipcMain.handle('session:migrate', async (_e, payload) => {
    const { from, to } = payload || {};
    let host = '';
    try {
      host = new URL(payload.url).hostname;
    } catch {
      return { ok: false, count: 0, reason: '地址无法解析' };
    }
    if (!from || !to || from === to) return { ok: true, count: 0 };

    const src = session.fromPartition(partitionOf(from));
    const dst = session.fromPartition(partitionOf(to));

    let list = [];
    try {
      list = await src.cookies.get({ domain: host });
      const exact = await src.cookies.get({ url: payload.url });
      const seen = new Set(list.map((c) => c.name + '@' + c.path));
      exact.forEach((c) => {
        if (!seen.has(c.name + '@' + c.path)) list.push(c);
      });
    } catch (err) {
      return { ok: false, count: 0, reason: String((err && err.message) || err) };
    }

    let count = 0;
    for (const c of list) {
      const target = {
        url: (c.secure ? 'https://' : 'http://') + host + (c.path || '/'),
        name: c.name,
        value: c.value,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'unspecified',
      };
      if (typeof c.expirationDate === 'number') target.expirationDate = c.expirationDate;
      try {
        await dst.cookies.set(target);
        count += 1;
      } catch {
        /* 单条失败不影响其余 */
      }
    }
    return { ok: true, count };
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});