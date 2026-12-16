'use strict';

const { BrowserWindow, session } = require('electron');

/**
 * 评分模型（v2）：证据 × 否决
 *
 * v1 是加权的加法模型，把「没发现异常」也当作加分项，
 * 结果一个纯白页能拿 76 分——因为 8 个信号都在说"我没看到问题"。
 * 加法模型天然允许 N 个弱证据淹没 1 个强否决，这是结构错误。
 *
 * v2 改成乘法：
 *   score = 证据分(0..1) × Π 否决系数
 * 证据是"页面真的渲染出了东西"的正向证明，只有四项；
 * 否决是"页面明显坏了"的判定，命中即打折，不参与累加。
 */

const EV = { text: 28, body: 18, nodes: 18, pixel: 22, form: 14 }; // 合计 100

/** 判定线：单剖面"看起来正常"的下限 */
const PASS_LINE = 68;

/** 相对增益线：两个剖面分差超过此值才认为有明确优劣 */
const GAIN_LINE = 12;

const TOTAL = Object.values(EV).reduce((a, b) => a + b, 0);

const PROBE_SCRIPT = `(() => {
  const doc = document;
  const txt = (doc.body && (doc.body.innerText || doc.body.textContent) || '').trim();
  const moji = (txt.match(/[\\u00C0-\\u00FF\\uFFFD]/g) || []).length;
  const w = doc.documentElement.clientWidth;
  const h = doc.documentElement.clientHeight;

  let hits = 0, total = 0;
  if (w > 10 && h > 10) {
    // 只采视口中部 60%×70% 的区域：页边留白是版式，不该算成"空白页"
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 5; j += 1) {
        total += 1;
        const el = doc.elementFromPoint(
          Math.round(w * (0.2 + (0.6 * (i + 0.5)) / 6)),
          Math.round(h * (0.15 + (0.7 * (j + 0.5)) / 5))
        );
        if (!el || el === doc.body || el === doc.documentElement) hits += 1;
      }
    }
  }

  const imgs = Array.from(doc.images || []);
  const failed = imgs.filter((im) => im.complete && im.naturalWidth === 0).length;

  let visNodes = 0;
  try {
    const all = doc.body ? doc.body.getElementsByTagName('*') : [];
    const cap = Math.min(all.length, 4000);
    for (let i = 0; i < cap; i += 1) {
      const r = all[i].getBoundingClientRect();
      if (r.width > 1 && r.height > 1) visNodes += 1;
    }
  } catch (e) {}

  let fontName = '';
  let fontFallback = false;
  try {
    const cs = getComputedStyle(doc.body).fontFamily || '';
    fontName = (cs.split(',')[0] || '').trim().replace(/^["']|["']$/g, '');
    const c = doc.createElement('canvas').getContext('2d');
    const s = '枢浏览器兼容 0123abcdefg';
    c.font = '16px monospace';
    const a = c.measureText(s).width;
    c.font = '16px "' + fontName + '", monospace';
    const b = c.measureText(s).width;
    fontFallback = Math.abs(a - b) < 0.5;
  } catch (e) {}

  let formTotal = 0;
  let formUsable = 0;
  try {
    const sx = window.scrollX, sy = window.scrollY;
    const prev = doc.activeElement;
    const fields = Array.from(doc.querySelectorAll('input:not([type=hidden]), textarea, select'));
    for (const f of fields) {
      const r = f.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const cs = getComputedStyle(f);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
      formTotal += 1;
      if (f.disabled || f.readOnly) continue;
      try {
        f.focus();
        if (doc.activeElement === f) formUsable += 1;
      } catch (e) {}
    }
    if (prev && prev.focus && prev !== doc.body) {
      try { prev.focus(); } catch (e) {}
    }
    window.scrollTo(sx, sy);
  } catch (e) {}

  return {
    textLen: txt.length,
    height: doc.documentElement.scrollHeight,
    overflow: doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
    mojiRatio: txt.length ? moji / txt.length : 0,
    blankRatio: total ? hits / total : 1,
    visNodes,
    imgTotal: imgs.length,
    imgFailed: failed,
    fontName,
    fontFallback,
    formTotal,
    formUsable,
    notice: /(请使用|建议使用|请用).{0,14}(IE|Internet\\s*Explorer)|浏览器版本过低|请升级浏览器/.test(txt),
  };
})()`;

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** BGRA 位图 → 统计量 */
function analyzeBitmap(bitmap, width, height) {
  const step = 4;
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  let ink = 0;
  const buckets = new Set();

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const b = bitmap[i];
      const g = bitmap[i + 1];
      const r = bitmap[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sum += lum;
      sumSq += lum * lum;
      n += 1;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (lum < 245) ink += 1;
    }
  }

  if (n === 0) return null;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return {
    mean,
    stdDev: Math.sqrt(variance),
    colors: buckets.size,
    inkRatio: ink / n,
    sampled: n,
  };
}

async function captureStats(win) {
  try {
    const image = await win.webContents.capturePage();
    if (!image || image.isEmpty()) return null;
    const size = image.getSize();
    if (size.width < 8 || size.height < 8) return null;
    const stats = analyzeBitmap(image.toBitmap(), size.width, size.height);
    if (!stats) return null;
    // 全黑（mean≈0 且单色）才是抓取失败；纯白是"真的白屏"，必须作为证据计入
    if (stats.colors <= 1 && stats.mean < 8) return null;
    return stats;
  } catch {
    return null;
  }
}

function scoreProbe(raw, loadMs) {
  const signals = [];

  // —— 证据项 ——
  const textS = clamp((raw.textLen || 0) / 600, 0, 1);
  const bodyS = clamp((raw.height || 0) / 800, 0, 1);
  const nodesS = clamp((raw.visNodes || 0) / 60, 0, 1);
  const formS = raw.formTotal > 0 ? clamp((raw.formUsable || 0) / raw.formTotal, 0, 1) : 0.5;
  const pixelS = raw.pixel ? (raw.pixel.stdDev >= 10 ? 1 : raw.pixel.stdDev >= 4 ? 0.55 : 0.1) : null;

  const ev = [];
  ev.push({
    key: 'text',
    label: '正文体量',
    kind: 'evidence',
    value: (raw.textLen || 0) + ' 字',
    ratio: textS,
    weight: EV.text,
    points: Math.round(EV.text * textS),
  });
  ev.push({
    key: 'body',
    label: '版面高度',
    kind: 'evidence',
    value: (raw.height || 0) + ' px',
    ratio: bodyS,
    weight: EV.body,
    points: Math.round(EV.body * bodyS),
  });
  ev.push({
    key: 'nodes',
    label: '可见元素',
    kind: 'evidence',
    value: (raw.visNodes || 0) + ' 个',
    ratio: nodesS,
    weight: EV.nodes,
    points: Math.round(EV.nodes * nodesS),
  });
  if (pixelS !== null) {
    ev.push({
      key: 'pixel',
      label: '渲染像素结构',
      kind: 'evidence',
      value: 'σ=' + raw.pixel.stdDev.toFixed(1) + ' · 色数 ' + raw.pixel.colors + ' · 着墨 ' + Math.round(raw.pixel.inkRatio * 100) + '%',
      ratio: pixelS,
      weight: EV.pixel,
      points: Math.round(EV.pixel * pixelS),
    });
  }
  ev.push({
    key: 'form',
    label: '表单可用性',
    kind: 'evidence',
    value: raw.formTotal > 0 ? (raw.formUsable || 0) + '/' + raw.formTotal + ' 可聚焦' : '页面无表单',
    ratio: formS,
    weight: EV.form,
    points: Math.round(EV.form * formS),
  });

  const evPoints = ev.reduce((s, x) => s + x.points, 0);
  const evMax = ev.reduce((s, x) => s + x.weight, 0) || 1;
  const base = evPoints / evMax;

  // —— 否决项 ——
  const veto = [];
  let mult = 1;
  const apply = (key, label, value, factor) => {
    mult *= factor;
    veto.push({ key, label, kind: 'veto', value, factor, weight: 0, points: 0 });
  };

  if (raw.notice) apply('notice', '兼容性告示', '出现「请使用 IE」类提示', 0.5);

  const mr = raw.mojiRatio || 0;
  if (mr > 0.03) apply('mojibake', '乱码占比', (mr * 100).toFixed(1) + '%', 0.2);
  else if (mr > 0.004) apply('mojibake', '乱码占比', (mr * 100).toFixed(1) + '%', 0.75);

  if (raw.overflow > 2) apply('overflow', '横向溢出', '溢出 ' + raw.overflow + ' px', 0.85);

  if (raw.imgTotal > 0 && (raw.imgFailed || 0) / raw.imgTotal > 0.3) {
    apply('imgFail', '图片失败', (raw.imgFailed || 0) + '/' + raw.imgTotal, 0.8);
  }

  if ((raw.blankRatio || 0) > 0.8 && (raw.textLen || 0) < 600) {
    apply('blank', '空白占比', Math.round((raw.blankRatio || 0) * 100) + '%', 0.45);
  }

  if (loadMs > 6000) apply('slow', '首屏耗时', loadMs + ' ms', 0.9);

  const score = Math.round(clamp(base * mult, 0, 1) * 100);

  return {
    score,
    base: Math.round(base * 100),
    mult: Number(mult.toFixed(2)),
    loadMs,
    signals: ev.concat(veto),
  };
}

/**
 * 探测窗口是长驻的：每个剖面一个，反复复用。
 * 早前每探测一次就新建+销毁窗口，第二个窗口会 ERR_FAILED、第三个直接崩进程
 * （无 GPU 环境下合成器状态被破坏）。复用后顺带省掉每次 ~150ms 的窗口冷启动。
 */
const probeWins = new Map();

function probeWindow(profile) {
  const cached = probeWins.get(profile.id);
  if (cached && !cached.isDestroyed()) return cached;

  const sess = session.fromPartition('persist:probe-' + profile.id);
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 860,
    webPreferences: {
      session: sess,
      contextIsolation: true,
      nodeIntegration: false,
      images: true,
      paintWhenInitiallyHidden: true,
      backgroundThrottling: false,
    },
  });
  if (profile.ua) win.webContents.setUserAgent(profile.ua);
  probeWins.set(profile.id, win);
  return win;
}

function closeProbeWindows() {
  for (const w of probeWins.values()) {
    if (w && !w.isDestroyed()) w.destroy();
  }
  probeWins.clear();
}

/** 等到 DOM 可读就够判定了，不等 load 事件——慢站的大图不该拖住判定 */
function waitDomReady(wc, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (kind) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('dom-ready', onReady);
      wc.removeListener('did-fail-load', onFail);
      resolve(kind);
    };
    const onReady = () => finish('dom');
    const onFail = (e, code, desc, validatedURL, isMainFrame) => {
      if (isMainFrame) finish('fail');
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    wc.once('dom-ready', onReady);
    wc.on('did-fail-load', onFail);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** DOM 就绪后再等一小段，给同步脚本和首屏样式留出落地时间 */
const SETTLE_MS = 320;

async function probeUrl(url, profile) {
  const win = probeWindow(profile);

  try {
    const started = Date.now();
    const ready = waitDomReady(win.webContents, 6000);
    win.loadURL(url).catch(() => {});
    const kind = await ready;
    if (kind === 'fail') throw new Error('页面加载失败');
    await sleep(SETTLE_MS);
    const loadMs = Date.now() - started;
    const raw = await win.webContents.executeJavaScript(PROBE_SCRIPT, true);
    const pixel = await captureStats(win);
    const merged = Object.assign(
      {
        textLen: 0,
        height: 0,
        overflow: 0,
        mojiRatio: 0,
        blankRatio: 1,
        visNodes: 0,
        imgTotal: 0,
        imgFailed: 0,
        fontName: '',
        fontFallback: false,
        formTotal: 0,
        formUsable: 0,
        notice: false,
      },
      raw || {},
      { pixel },
    );
    const scored = scoreProbe(merged, loadMs);
    return {
      profile: profile.id,
      loadMs,
      score: scored.score,
      base: scored.base,
      mult: scored.mult,
      signals: scored.signals,
    };
  } catch (err) {
    return {
      profile: profile.id,
      loadMs: 0,
      score: 0,
      base: 0,
      mult: 0,
      failed: true,
      signals: [
        {
          key: 'load',
          label: '加载失败',
          kind: 'veto',
          value: String((err && err.message) || err),
          factor: 0,
          weight: TOTAL,
          points: 0,
        },
      ],
    };
  }
}

module.exports = {
  PASS_LINE,
  GAIN_LINE,
  EV,
  TOTAL,
  probeUrl,
  closeProbeWindows,
  scoreProbe,
  PROBE_SCRIPT,
  analyzeBitmap,
};