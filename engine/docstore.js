'use strict';

/**
 * 文档存储：把主文档的原始响应体按 URL 存到本地，
 * 回访时不再等服务器，直接把这堆字节交给渲染进程——
 * 和贴图的区别是：这是一份真页面，脚本照常执行、链接照常可点。
 *
 * 只存 GET 的 200 HTML，且响应带 Set-Cookie 的一律不存
 * （登录、下单这类流程必须实时，不能拿旧的糊弄）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const settings = require('./settings');

const MAX_BODY = 4 * 1024 * 1024;
// 子资源单个上限小一些：一个 CSS/JS/字体超过 1MB 不值得多占一份
const MAX_SUB_BODY = 1024 * 1024;
// 图片再小一档：单张超过 512KB 的图，多半是大图/未压缩图，存它不如重下
const MAX_IMG_BODY = 512 * 1024;
const MAX_FILES = 2000;
// 总盘上限：图片进来之后只按份数额度会失控
const MAX_BYTES = 200 * 1024 * 1024;

let baseDir = null;

function dir() {
  if (!baseDir) {
    baseDir = path.join(process.env.SHU_DOC_DIR || require('electron').app.getPath('userData'), 'docstore');
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return baseDir;
}

/** 与快照键同一套归一化：去 hash、去根路径尾斜杠 */
function keyOf(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname === '/') u.pathname = '';
    return crypto.createHash('sha1').update(u.href).digest('hex');
  } catch {
    return crypto.createHash('sha1').update(String(url)).digest('hex');
  }
}

function files(url) {
  const k = keyOf(url);
  const d = dir();
  return { meta: path.join(d, k + '.json'), body: path.join(d, k + '.html') };
}

function headerOf(headers, name) {
  if (!headers) return '';
  if (Array.isArray(headers)) {
    const hit = headers.find((h) => String(h.name).toLowerCase() === name);
    return hit ? hit.value : '';
  }
  const k = Object.keys(headers).find((x) => x.toLowerCase() === name);
  return k ? String(headers[k]) : '';
}

/**
 * @returns {{ok:boolean, reason?:string}}
 */
function put(url, { body, headers, method, kind }) {
  try {
    if (!settings.storeOn(url)) return { ok: false, reason: 'off' };
    if (String(method || 'GET').toUpperCase() !== 'GET') return { ok: false, reason: 'non-get' };
    const cap = kind === 'Image' ? MAX_IMG_BODY : kind && kind !== 'Document' ? MAX_SUB_BODY : MAX_BODY;
    if (!body || body.length === 0 || body.length > cap) return { ok: false, reason: 'size' };
    if (headerOf(headers, 'set-cookie')) return { ok: false, reason: 'set-cookie' };
    if (/no-store/i.test(headerOf(headers, 'cache-control'))) return { ok: false, reason: 'no-store' };

    const f = files(url);
    fs.writeFileSync(f.body, body);
    fs.writeFileSync(
      f.meta,
      JSON.stringify({
        url,
        at: Date.now(),
        size: body.length,
        type: headerOf(headers, 'content-type'),
        kind: kind || 'Document',
        // 只留交付时真用得上的两个：类型对了，跨域字体/CSS 才不会因为缺 CORS 头被拒
        acao: headerOf(headers, 'access-control-allow-origin'),
      }),
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

/** 命中就返回字节；过期返回 ok:false 并带上 stale 标记供调用方决定是否仍先上屏 */
function get(url, ttl) {
  try {
    const life = typeof ttl === 'number' ? ttl : settings.ttlFor(url);
    if (!(life > 0)) return { ok: false, reason: 'off' };
    const f = files(url);
    if (!fs.existsSync(f.meta) || !fs.existsSync(f.body)) return { ok: false, reason: 'miss' };
    const meta = JSON.parse(fs.readFileSync(f.meta, 'utf8'));
    const body = fs.readFileSync(f.body);
    const age = Date.now() - (meta.at || 0);
    return {
      ok: age <= life,
      stale: age > life,
      age,
      ttl: life,
      body,
      type: meta.type || 'text/html; charset=utf-8',
      kind: meta.kind || 'Document',
      acao: meta.acao || '',
    };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

/** 占用情况，给设置页显示 */
function stats() {
  try {
    const d = dir();
    const metas = fs.readdirSync(d).filter((n) => n.endsWith('.json'));
    let bytes = 0;
    let newest = 0;
    for (const n of metas) {
      try {
        const st = fs.statSync(path.join(d, n));
        bytes += st.size;
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      } catch {
        /* ignore */
      }
    }
    for (const n of fs.readdirSync(d).filter((x) => x.endsWith('.html'))) {
      try {
        bytes += fs.statSync(path.join(d, n)).size;
      } catch {
        /* ignore */
      }
    }
    return { files: metas.length, bytes, newest };
  } catch {
    return { files: 0, bytes: 0, newest: 0 };
  }
}

function clear() {
  try {
    const d = dir();
    for (const n of fs.readdirSync(d)) {
      try {
        fs.unlinkSync(path.join(d, n));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return stats();
}

/** 按最后访问时间清一轮，避免目录无限长 */
function prune(max = MAX_FILES, maxBytes = MAX_BYTES) {
  try {
    const d = dir();
    const list = fs
      .readdirSync(d)
      .filter((n) => n.endsWith('.json'))
      .map((n) => {
        const p = path.join(d, n);
        const k = n.replace(/\.json$/, '');
        let body = 0;
        try {
          body = fs.statSync(path.join(d, k + '.html')).size;
        } catch {
          body = 0;
        }
        return { p, at: fs.statSync(p).mtimeMs, k, bytes: body };
      })
      .sort((a, b) => b.at - a.at);

    let kept = 0;
    let bytes = 0;
    for (const x of list) {
      const overCount = kept >= max;
      // 按最近访问时间从新到旧累加，超预算就从这一条开始全清
      const overBytes = bytes + x.bytes > maxBytes;
      if (overCount || overBytes) {
        try {
          fs.unlinkSync(x.p);
          fs.unlinkSync(path.join(d, x.k + '.html'));
        } catch {
          /* ignore */
        }
      } else {
        kept += 1;
        bytes += x.bytes;
      }
    }
  } catch {
    /* ignore */
  }
}

module.exports = { put, get, prune, keyOf, stats, clear };