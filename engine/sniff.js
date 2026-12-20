'use strict';

/**
 * 资源嗅探：只登记「页面自己已经加载成功」的明文媒体。
 *
 * 三条硬规则（写死在代码里，不靠界面自觉）：
 *   1. 不碰 DRM：EME 加密媒体（Widevine / PlayReady 等）一律不登记可下载项；
 *   2. m3u8 带 #EXT-X-KEY 且 METHOD 不是 NONE 的，判定为加密流，只给直链，不给下载；
 *   3. DASH（.mpd）天然多与 DRM 绑定，只登记、不下载。
 *
 * 也就是说：这里拿到的是「浏览器已经能正常播放的明文流」的地址，
 * 不是解密器，也不做任何绕过。
 */

const fs = require('node:fs');
const path = require('node:path');
const { net } = require('electron');

const TAB_CAP = 60;
const TOTAL_CAP = 800;

/** wcId → { items: [], drm: '', pageUrl: '', at: 0 } */
const tabs = new Map();

function bucket(wcId) {
  let b = tabs.get(wcId);
  if (!b) {
    b = { items: [], drm: '', pageUrl: '', at: Date.now() };
    tabs.set(wcId, b);
  }
  return b;
}

function kindOf(url, mime) {
  const m = String(mime || '').toLowerCase();
  if (/^video\//.test(m) && !/mpegurl/.test(m)) return 'video';
  if (/^audio\//.test(m)) return 'audio';
  if (/mpegurl/.test(m)) return 'hls';
  if (/dash\+xml/.test(m)) return 'dash';
  const u = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  if (/\.(mp4|webm|m4v|mov)$/.test(u)) return 'video';
  if (/\.(mp3|m4a|aac|ogg|opus|flac|wav)$/.test(u)) return 'audio';
  if (/\.m3u8$/.test(u)) return 'hls';
  if (/\.mpd$/.test(u)) return 'dash';
  return '';
}

function nameOf(url) {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return (last || u.hostname).slice(0, 80);
  } catch {
    return String(url || '').slice(0, 80);
  }
}

function trimTotal() {
  let n = 0;
  const ids = [];
  for (const [id, b] of tabs) {
    n += b.items.length;
    ids.push([id, b.at]);
  }
  if (n <= TOTAL_CAP) return;
  ids.sort((a, b) => a[1] - b[1]);
  for (const [id] of ids) {
    const b = tabs.get(id);
    if (!b) continue;
    b.items.length = 0;
    tabs.delete(id);
  }
}

/** 登记一条。同一 URL 只留一条，大小取最大值（分片会反复来） */
function add(wcId, { url, mime, size }) {
  if (!wcId || !url || !/^https?:/i.test(url)) return null;
  const kind = kindOf(url, mime);
  if (!kind) return null;
  const b = bucket(wcId);
  b.at = Date.now();
  const exist = b.items.find((x) => x.url === url);
  if (exist) {
    if (size) exist.size = Math.max(exist.size || 0, Number(size) || 0);
    if (mime) exist.mime = String(mime);
    return exist;
  }
  const item = {
    url,
    kind,
    mime: String(mime || ''),
    size: Number(size) || 0,
    at: Date.now(),
    name: nameOf(url),
    note: '',
    state: '',
  };
  b.items.unshift(item);
  if (b.items.length > TAB_CAP) b.items.length = TAB_CAP;
  trimTotal();
  return item;
}

function markDrm(wcId, reason) {
  if (!wcId) return;
  const b = bucket(wcId);
  if (b.drm) return;
  b.drm = String(reason || 'EME').slice(0, 60);
  b.at = Date.now();
}

function setPage(wcId, url, force) {
  if (!wcId) return;
  const b = bucket(wcId);
  if (force || b.pageUrl !== url) {
    // 换页面就换一批：上一页的流对当前页没有意义
    b.pageUrl = String(url || '');
    b.items = [];
    b.drm = '';
  }
}

function setNote(wcId, url, note) {
  const b = tabs.get(wcId);
  if (!b) return null;
  const it = b.items.find((x) => x.url === url);
  if (it) it.note = String(note || '').slice(0, 80);
  return it || null;
}

function list(wcId) {
  const b = tabs.get(wcId);
  if (!b) return { drm: '', pageUrl: '', items: [] };
  return {
    drm: b.drm,
    pageUrl: b.pageUrl,
    items: b.items.map((x) => ({ ...x, encrypted: !!b.drm || x.kind === 'dash' })),
  };
}

function clear(wcId) {
  const b = tabs.get(wcId);
  if (b) {
    b.items = [];
    b.drm = '';
  }
}

function dropTab(wcId) {
  tabs.delete(wcId);
}

/* ---------------- m3u8：先看清单，再决定给不给下 ---------------- */

function headers(referer) {
  const h = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ShuShell/1.10' };
  if (referer) h.referer = referer;
  return h;
}

async function fetchText(url, referer) {
  const res = await net.fetch(url, { headers: headers(referer), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

function abs(base, line) {
  try {
    return new URL(line, base).href;
  } catch {
    return '';
  }
}

/**
 * 返回 { ok, encrypted, segments, variant }
 * 主清单（#EXT-X-STREAM-INF）会跟一层到子清单，只跟一层——多码率嵌套属于少数情况，
 * 跟更深会变成「替网站遍历所有变体」，那一步不做。
 */
async function inspectHls(url, referer, depth) {
  const d = depth || 0;
  const text = await fetchText(url, referer);
  if (!/^#EXTM3U/i.test(text.trim())) return { ok: false, reason: '不是合法的 m3u8' };

  if (d < 1 && /#EXT-X-STREAM-INF/i.test(text)) {
    const lines = text.split(/\r?\n/).map((s) => s.trim());
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
      const next = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
      if (next) {
        const sub = abs(url, next);
        if (sub) return inspectHls(sub, referer, d + 1);
      }
    }
  }

  const lines = text.split(/\r?\n/).map((s) => s.trim());
  const keys = lines.filter((l) => /^#EXT-X-KEY/i.test(l));
  const encrypted = keys.some((l) => !/METHOD\s*=\s*NONE/i.test(l));
  const segments = lines.filter((l) => l && !l.startsWith('#')).map((l) => abs(url, l)).filter(Boolean);
  return { ok: true, encrypted, segments, keyInfo: keys.join(' '), variant: url };
}

/** 明文 m3u8 → 顺序取分片、按序写进一个 .ts。加密流直接拒绝，不解密 */
async function downloadHls(url, referer, dest, onProgress) {
  const info = await inspectHls(url, referer);
  if (!info.ok) {
    const e = new Error(info.reason || '清单读不出来');
    e.code = 'BAD_PLAYLIST';
    throw e;
  }
  if (info.encrypted) {
    const e = new Error('加密流（#EXT-X-KEY），不提供下载');
    e.code = 'DRM';
    throw e;
  }
  if (!info.segments.length) {
    const e = new Error('播放列表里没有分片');
    e.code = 'EMPTY';
    throw e;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(dest);
  let bytes = 0;
  try {
    for (let i = 0; i < info.segments.length; i += 1) {
      const res = await net.fetch(info.segments[i], { headers: headers(referer) });
      if (!res.ok) throw new Error('第 ' + (i + 1) + ' 片 HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      bytes += buf.length;
      if (!out.write(buf)) {
        await new Promise((res2) => out.once('drain', res2));
      }
      if (onProgress) onProgress({ done: i + 1, total: info.segments.length, bytes });
    }
    await new Promise((res2, rej) => out.end((err) => (err ? rej(err) : res2())));
  } catch (err) {
    try {
      out.destroy();
      fs.unlinkSync(dest);
    } catch {
      /* 半截文件删不掉也不留 */
    }
    throw err;
  }
  return { bytes, segments: info.segments.length };
}

module.exports = { add, list, clear, dropTab, markDrm, setPage, setNote, kindOf, inspectHls, downloadHls };
