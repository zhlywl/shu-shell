'use strict';

/**
 * 广告规则订阅：把 ABP 文本规则压成两张表——域名后缀集合 + 路径片段集合。
 *
 * 为什么不照着 uBlock 那样把每条规则编译成正则逐条跑：十万条正则跑一次请求，
 * 一次页面几十个请求就是几百万次匹配，拦广告省下的那点带宽全赔进 CPU。
 * 这里一次请求最多做 5 次后缀比较 + 若干次 includes，量级可控。
 *
 * 只吃「网络过滤」这一类规则：||domain^、/path/、domain.com。
 * 外观隐藏（##）单独收一张表，交给 insertCSS 一次性吃掉（见 cosmeticFor）。
 * 例外（@@）不再丢弃：收进 ex 表，命中例外就整个放行（例外优先于所有拦截规则，
 * 包括内置域名表——这是 ABP 的语义，也是用户救回误杀站点的最后手段）。
 * 正则（/.../）跳过——正则跑一遍要几十微秒，十万条就是灾难。
 *
 * 元素隐藏为什么不逐条 evaluate：网表里的 ## 规则动辄上万条，
 * 拼成一条 CSS 交给 Blink 的样式引擎，匹配成本是内核用 C++ 干的，
 * 比在 JS 里 querySelectorAll 快两三个数量级，而且不会卡主线程。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT = 15000;

const BUILTIN = [
  { id: 'antiad', name: 'anti-AD（国内广告）', url: 'https://anti-ad.net/easylist.txt' },
  { id: 'easylistcn', name: 'EasyList China', url: 'https://easylist-downloads.adblockplus.org/easylistchina.txt' },
  { id: 'easyprivacy', name: 'EasyPrivacy（统计追踪）', url: 'https://easylist-downloads.adblockplus.org/easyprivacy.txt' },
];

function storeDir(userData) {
  const dir = path.join(userData, 'adblock');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fileOf(userData, id) {
  return path.join(storeDir(userData), String(id).replace(/[^\w-]/g, '_') + '.json');
}

const COS_GENERIC_MAX = 3000;
const COS_SCOPED_MAX = 6000;
const COS_DOMAIN_MAX = 300;

const SEL_OK = /^[#.\w\s>+~:\[\]=\"'^$*|(),-]+$/;

function addCos(cos, domain, sel) {
  if (!sel || sel.length > 160) return;
  if (!SEL_OK.test(sel)) return; // 含 {} 之类会把整张 CSS 搞坏
  if (!domain) {
    if (cos.g.length < COS_GENERIC_MAX) cos.g.push(sel);
    return;
  }
  const cur = cos.s[domain] || (cos.s[domain] = []);
  if (cur.length < COS_DOMAIN_MAX) cur.push(sel);
}

/** ABP 文本 → {hosts:[], paths:[], cos:{g:[], s:{}}} */
function parse(text) {
  const hosts = new Set();
  const paths = new Set();
  const cos = { g: [], s: {} };
  const ex = { hosts: new Set(), paths: new Set() };
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    let line = raw.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) continue;
    if (line.startsWith('@@')) {
      let r = line.slice(2);
      const d0 = r.indexOf('$');
      if (d0 > 0) r = r.slice(0, d0);
      r = r.trim();
      if (r.startsWith('||')) {
        let h = r.slice(2);
        const cut = h.search(/[\^/|*]/);
        if (cut >= 0) h = h.slice(0, cut);
        h = h.replace(/^\*?\./, '').toLowerCase();
        if (/^[a-z0-9][a-z0-9.-]*\.[a-z0-9]+$/.test(h)) ex.hosts.add(h);
      } else if (r.startsWith('/')) {
        const q = r.replace(/[\^|*]/g, '').toLowerCase();
        if (q.length >= 4) ex.paths.add(q);
      } else {
        const m = r.match(/^([a-z0-9][a-z0-9.-]*\.[a-z0-9]+)(\/.*)?$/i);
        if (m) {
          ex.hosts.add(m[1].toLowerCase());
          const q = (m[2] || '').replace(/[\^|*]/g, '').toLowerCase();
          if (q.length >= 5) ex.paths.add(q);
        }
      }
      continue;
    }
    if (line.includes('#@#') || line.includes('#?#')) continue;
    if (line.includes('##')) {
      const [dpart, sel] = line.split('##');
      const selector = (sel || '').trim();
      if (!selector) continue;
      const domains = String(dpart || '')
        .split(',')
        .map((x) => x.trim().toLowerCase())
        // 允许 IP 与内网主机名：本地调试、企业内网 OA 都会出现纯数字域名
        .filter((x) => x && !x.startsWith('~') && /^[a-z0-9][a-z0-9.-]*\.[a-z0-9]+$/.test(x));
      if (!dpart.trim()) addCos(cos, '', selector);
      else for (const d of domains) addCos(cos, d, selector);
      continue;
    }
    if (line.length > 512) continue;
    // $ 后面是资源类型/第三方之类的修饰，这里不区分，只看前半截
    const dollar = line.indexOf('$');
    if (dollar > 0) line = line.slice(0, dollar);
    line = line.trim();
    if (!line) continue;

    if (line.startsWith('||')) {
      let h = line.slice(2);
      const cut = h.search(/[\^/|*]/);
      if (cut >= 0) h = h.slice(0, cut);
      h = h.replace(/^\*?\./, '').toLowerCase();
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) hosts.add(h);
      continue;
    }
    if (line.startsWith('|')) {
      // |http://host/path 这类锚定规则：取主机，路径够长就留片段
      const m = line.match(/^\|?https?:\/\/([^/^|*]+)(\/[^|^]*)?/i);
      if (m) {
        hosts.add(m[1].toLowerCase());
        const p = (m[2] || '').replace(/[\^|*]/g, '');
        if (p.length >= 5) paths.add(p.toLowerCase());
      }
      continue;
    }
    // 真正则才跳过（含 \d、[]、()、|、+ 之类）；`/adframe/` 这种路径规则必须留下
    if (line.startsWith('/') && line.endsWith('/') && /[\\[\](){}?+*|]/.test(line.slice(1, -1))) continue;
    if (line.startsWith('/')) {
      const p = line.replace(/[\^|*]/g, '').toLowerCase();
      if (p.length >= 5) paths.add(p);
      continue;
    }
    // 纯域名 / 域名带路径
    const m = line.match(/^([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(\/.*)?$/i);
    if (m) {
      hosts.add(m[1].toLowerCase());
      const p = (m[2] || '').replace(/[\^|*]/g, '').toLowerCase();
      if (p.length >= 5) paths.add(p);
    }
  }
  // 去重：网表里同一条选择器会重复出现在几十个域名下
  for (const k of Object.keys(cos.s)) cos.s[k] = [...new Set(cos.s[k])];
  return { hosts: [...hosts], paths: [...paths], cos, ex: { hosts: [...ex.hosts], paths: [...ex.paths] } };
}

/**
 * 条件请求：带上 If-None-Match / If-Modified-Since。
 * 规则几天才变一次，每次更新都重下 4MB 纯属浪费——304 时一个字节都不传。
 */
function fetchText(url, cond) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? require('node:https') : require('node:http');
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Shu/1.4',
      Accept: 'text/plain,*/*',
    };
    if (cond && cond.etag) headers['If-None-Match'] = cond.etag;
    if (cond && cond.lastModified) headers['If-Modified-Since'] = cond.lastModified;
    const req = client.get(url, { timeout: FETCH_TIMEOUT, headers }, (res) => {
      if (res.statusCode === 304) {
        res.resume();
        return resolve({ notModified: true, etag: cond && cond.etag, lastModified: cond && cond.lastModified });
      }
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchText(new URL(res.headers.location, url).toString(), cond));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) {
          req.destroy();
          reject(new Error('规则文件过大'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () =>
        resolve({
          notModified: false,
          body: Buffer.concat(chunks).toString('utf8'),
          etag: res.headers.etag || '',
          lastModified: res.headers['last-modified'] || '',
        }),
      );
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
  });
}

/**
 * 在 worker 里解析规则文本。
 * 主线程解析 2MB 网表要 150–300 ms，这期间窗口是点不动的；
 * 丢给 worker 之后主线程只等一条消息，界面照常响应。
 * worker 起不来（打包缺文件、受限环境）就退回同步解析，功能不受影响。
 */
let parseWorker = null;

function parseAsync(text) {
  return new Promise((resolve, reject) => {
    let w = parseWorker;
    if (!w) {
      try {
        w = new Worker(path.join(__dirname, 'parse-worker.js'), { workerData: { text } });
        w.unref();
        parseWorker = w;
      } catch {
        try {
          resolve(parse(text));
        } catch (err) {
          reject(err);
        }
        return;
      }
    } else {
      // 复用同一个 worker 时用 structuredClone 传文本；worker 每次只处理一条
      try {
        w.postMessage({ text });
      } catch {
        parseWorker = null;
        return parseAsync(text).then(resolve, reject);
      }
    }
    const onMsg = (m) => {
      w.off('message', onMsg);
      w.off('error', onErr);
      if (m && m.ok) resolve(m.result);
      else reject(new Error((m && m.error) || '解析失败'));
    };
    const onErr = (e) => {
      w.off('message', onMsg);
      w.off('error', onErr);
      parseWorker = null;
      try {
        resolve(parse(text));
      } catch {
        reject(e);
      }
    };
    w.once('message', onMsg);
    w.once('error', onErr);
  });
}

class Subs {
  constructor(userData) {
    this.userData = userData;
    this.cache = new Map(); // id -> {hosts:Set, paths:Set}
    this.version = 0;
  }

  list() {
    const s = require('./settings').load();
    return (s.adblockSubs || []).map((x) => ({ ...x }));
  }

  saveList(list) {
    const s = require('./settings').load();
    // settings 的 save 是整份覆盖，这里只改这一项，其余原样带回
    return require('./settings').save({ ...s, adblockSubs: list });
  }

  add(url, name) {
    const id = crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 10);
    const list = this.list();
    if (list.some((x) => x.id === id)) return list;
    list.push({
      id,
      name: name || new URL(url).hostname,
      url,
      enabled: true,
      count: 0,
      updatedAt: 0,
      builtin: false,
    });
    this.saveList(list);
    return this.list();
  }

  remove(id) {
    const list = this.list().filter((x) => x.id !== id);
    this.saveList(list);
    this.cache.delete(id);
    this.version += 1; // 元素隐藏按 version 缓存，这里必须一并失效
    try {
      fs.unlinkSync(fileOf(this.userData, id));
    } catch {
      /* 文件可能还没下过 */
    }
    return this.list();
  }

  toggle(id, enabled) {
    const list = this.list().map((x) => (x.id === id ? { ...x, enabled: !!enabled } : x));
    this.saveList(list);
    return this.list();
  }

  async update(id) {
    const list = this.list();
    const item = list.find((x) => x.id === id);
    if (!item) throw new Error('没有这条订阅');
    const t0 = Date.now();
    // 只有本地已经有解析结果时才发条件请求，否则没得比
    const hasLocal = fs.existsSync(fileOf(this.userData, id));
    const cond = hasLocal ? { etag: item.etag, lastModified: item.lastModified } : null;
    const res = await fetchText(item.url, cond);
    const elapsed = Date.now() - t0;
    const sameEtag = !!(item.etag && res.etag && item.etag === res.etag && hasLocal);
    const sameMod = !!(!res.etag && item.lastModified && res.lastModified && item.lastModified === res.lastModified && hasLocal);
    if (res.notModified || sameEtag || sameMod) {
      const next = list.map((x) => (x.id === id ? { ...x, checkedAt: Date.now() } : x));
      this.saveList(next);
      return { items: this.list(), notModified: true, elapsed, by: res.notModified ? '304' : 'etag' };
    }
    const parsed = await parseAsync(res.body);
    fs.writeFileSync(fileOf(this.userData, id), JSON.stringify(parsed), 'utf8');
    this.cache.delete(id);
    const next = list.map((x) =>
      x.id === id
        ? {
            ...x,
            count: parsed.hosts.length + parsed.paths.length,
            updatedAt: Date.now(),
            checkedAt: Date.now(),
            etag: res.etag || '',
            lastModified: res.lastModified || '',
          }
        : x,
    );
    this.saveList(next);
    this.reload();
    return { items: this.list(), notModified: false, elapsed };
  }

  /**
   * 全部更新：按订阅顺序串行，避免同时开三四个连接抢带宽。
   * 返回每条是「更新了」还是「没变」，让用户看得见省了什么。
   */
  async updateAll() {
    const list = this.list();
    const out = [];
    for (const item of list) {
      try {
        const r = await this.update(item.id);
        out.push({ id: item.id, name: item.name, notModified: !!r.notModified, elapsed: r.elapsed });
      } catch (err) {
        out.push({ id: item.id, name: item.name, error: err.message });
      }
    }
    return out;
  }

  /** 把启用中的订阅读进内存（启动时和每次更新后调用） */
  reload() {
    this.cache.clear();
    for (const item of this.list()) {
      if (!item.enabled) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(fileOf(this.userData, item.id), 'utf8'));
      } catch {
        continue;
      }
      this.cache.set(item.id, {
        hosts: new Set(data.hosts || []),
        paths: new Set(data.paths || []),
        cos: data.cos || { g: [], s: {} },
        ex: data.ex || { hosts: [], paths: [] },
      });
    }
    this.version += 1;
    return this.version;
  }

  /**
   * 例外规则（@@）命中就放行。例外优先于一切拦截，
   * 包括内置域名表——用户加一条 @@||cdn.example.com^ 就该整站能开。
   */
  isException(host, pathname) {
    if (!this.cache.size) return false;
    const h = String(host || '').toLowerCase();
    const p = String(pathname || '').toLowerCase();
    for (const sub of this.cache.values()) {
      const ex = sub.ex;
      if (!ex) continue;
      if (ex.hosts && ex.hosts.length) {
        let cur = h;
        for (let i = 0; i < 5 && cur; i += 1) {
          if (ex.hosts.includes(cur)) return true;
          const dot = cur.indexOf('.');
          if (dot < 0) break;
          cur = cur.slice(dot + 1);
        }
      }
      if (ex.paths && ex.paths.length) {
        for (const frag of ex.paths) if (p.includes(frag)) return true;
      }
    }
    return false;
  }

  /** 命中哪条订阅（给台账用）；没命中返回 null */
  hitDetail(host, pathname) {
    if (!this.cache.size) return null;
    const h = String(host || '').toLowerCase();
    const list = this.list();
    for (const [id, sub] of this.cache.entries()) {
      if (sub.hosts.size) {
        // 逐级后缀比较：a.b.c → b.c → c，最多 5 层
        let cur = h;
        for (let i = 0; i < 5 && cur; i += 1) {
          if (sub.hosts.has(cur)) {
            const meta = list.find((x) => x.id === id);
            return { id, name: meta ? meta.name : id, kind: 'host', rule: cur };
          }
          const dot = cur.indexOf('.');
          if (dot < 0) break;
          cur = cur.slice(dot + 1);
        }
      }
      if (sub.paths.size) {
        const p = String(pathname || '').toLowerCase();
        for (const frag of sub.paths) {
          if (p.includes(frag)) {
            const meta = list.find((x) => x.id === id);
            return { id, name: meta ? meta.name : id, kind: 'path', rule: frag };
          }
        }
      }
    }
    return null;
  }

  /**
   * 这台主机该注入的元素隐藏 CSS；没有规则返回空串。
   * 按 host 缓存，订阅更新（version 变化）时整体失效。
   */
  cosmeticFor(host) {
    const h = String(host || '').toLowerCase();
    if (!this.cache.size) return '';
    if (!this._cosCache) this._cosCache = new Map();
    const cached = this._cosCache.get(h);
    if (cached && cached.v === this.version) return cached.css;
    const sels = new Set();
    for (const sub of this.cache.values()) {
      const cos = sub.cos;
      if (!cos) continue;
      for (const s of cos.g || []) sels.add(s);
      let cur = h;
      for (let i = 0; i < 5 && cur; i += 1) {
        const arr = cos.s && cos.s[cur];
        if (arr) for (const s of arr) sels.add(s);
        const dot = cur.indexOf('.');
        if (dot < 0) break;
        cur = cur.slice(dot + 1);
      }
    }
    let css = '';
    if (sels.size) {
      css = [...sels].map((s) => s + '{display:none!important}').join('\n');
      if (css.length > 400000) css = '';
    }
    if (this._cosCache.size > 500) this._cosCache.clear();
    this._cosCache.set(h, { v: this.version, css });
    return css;
  }

  /** 只要布尔值时用这个 */
  hit(host, pathname) {
    return !!this.hitDetail(host, pathname);
  }

  totalRules() {
    let n = 0;
    for (const sub of this.cache.values()) n += sub.hosts.size + sub.paths.size;
    return n + 0;
  }
}

let inst = null;
function init(userData) {
  inst = new Subs(userData);
  inst.reload();
  return inst;
}
function get() {
  return inst;
}

module.exports = { init, get, parse, BUILTIN, Subs };