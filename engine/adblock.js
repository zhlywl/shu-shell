'use strict';

/**
 * 广告拦截：不做「订阅几万条规则 + 每条正则跑一遍」那种重活。
 * 这里走两层判断，都是 O(1)/O(域名后缀数)：
 *   1. 命中广告/统计域名（精确后缀匹配）
 *   2. 命中明确的广告路径（/ads/、/adserver/ 这类）
 *
 * 拦的是子资源，不拦主文档——主文档被误拦的表现是「整站打不开」，
 * 这个代价比漏掉一个广告大得多。
 */

const AD_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adservice.google.com',
  'amazon-adsystem.com',
  'adnxs.com',
  'adsrvr.org',
  'criteo.com',
  'criteo.net',
  'taboola.com',
  'outbrain.com',
  'moatads.com',
  'scorecardresearch.com',
  'quantserve.com',
  'zedo.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'casalemedia.com',
  'smartadserver.com',
  'adform.net',
  'advertising.com',
  'pos.baidu.com',
  'cpro.baidu.com',
  'cbjs.baidu.com',
  'hm.baidu.com',
  'eclick.baidu.com',
  'tanx.com',
  'alimama.com',
  'mmstat.com',
  'tanx.mmstat.com',
  'gdt.qq.com',
  'e.qq.com',
  'ad.qq.com',
  'adsmind.gdtimg.com',
  'cnzz.com',
  'umeng.com',
  'umeng.co',
  'mc.yandex.ru',
  'ads.linkedin.com',
  'ads.twitter.com',
];

const AD_PATH_RE = /(^|\/)(ads?|adserver|advert|advertising|banners?|popunder|prebid|gpt|doubleclick)(\/|\.|$)/i;

const BLOCK_TYPES = new Set(['script', 'image', 'stylesheet', 'xhr', 'subFrame', 'media', 'font', 'other']);

/**
 * 视频分片不是广告，拦了就黑屏。
 * 一块正片 2 小时的站点要发几千个 .ts/.m4s，这些请求占子资源总量的九成以上，
 * 让它们连匹配都不进，等于把拦截逻辑的整体开销砍掉一个数量级。
 * 例外：主机名本身就在广告域名表里（比如 ad.qq.com 的贴片），照拦。
 */
const MEDIA_EXT_RE = /\.(ts|m4s|m4v|mp4|webm|mp3|m4a|aac|ogg|flv|m3u8|mpd)(\?|#|$)/i;

let blocked = 0;
let lastUrl = '';
let fastSkipped = 0;
const attached = new WeakSet();

/** 用户自己加的「不拦这些域名」，避免误杀把站点搞坏 */
function skipHostMatch(host) {
  let list = [];
  try {
    list = require('./settings').load().adblockSkip || [];
  } catch {
    return false;
  }
  if (!list.length) return false;
  const h = String(host || '').toLowerCase();
  for (const d of list) {
    const x = String(d || '').trim().toLowerCase().replace(/^\*?\./, '');
    if (!x) continue;
    if (h === x || h.endsWith('.' + x)) return true;
  }
  return false;
}

function hostMatch(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  for (const d of AD_HOSTS) {
    if (h === d || h.endsWith('.' + d)) return true;
  }
  return false;
}

/** 例外规则命中就返回原因，未命中返回 '' */
function exception(host, pathname) {
  try {
    const sub = require('./adbsub').get();
    if (!sub) return '';
    if (!sub.isException(host, pathname)) return '';
    return host;
  } catch {
    return '';
  }
}

/** 订阅规则（engine/adbsub.js）作为第三层；没装订阅时这一步是空转 */
function subsHit(host, pathname) {
  try {
    const sub = require('./adbsub').get();
    return sub ? sub.hitDetail(host, pathname) : null;
  } catch {
    return null;
  }
}

/**
 * 拦截台账：最近 200 条，带命中原因。
 * 只存内存，不落盘——这是给用户排查误杀用的，不是审计日志。
 */
const HITS = [];
const HIT_MAX = 200;

function pushHit(url, type, reason, name) {
  HITS.unshift({ url: String(url).slice(0, 300), type, reason, name: name || '', at: Date.now() });
  if (HITS.length > HIT_MAX) HITS.length = HIT_MAX;
}

/** 这条 URL 会不会被拦；命中时给出原因（内置域名表 / 广告路径 / 订阅名） */
function detail(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { hit: false, reason: '' };
  }
  if (!/^https?:$/.test(u.protocol)) return { hit: false, reason: '' };
  // 例外优先：用户加 @@||host^ 就是为了救回被误杀的站，必须压过所有拦截规则
  const ex = exception(u.hostname, u.pathname);
  if (ex) return { hit: false, reason: '例外', name: ex };
  if (hostMatch(u.hostname)) return { hit: true, reason: '内置域名表', name: u.hostname };
  if (AD_PATH_RE.test(u.pathname)) return { hit: true, reason: '广告路径', name: u.pathname };
  const sub = subsHit(u.hostname, u.pathname);
  if (sub) return { hit: true, reason: '订阅', name: sub.name || sub.id };
  return { hit: false, reason: '' };
}

function hits() {
  return HITS.slice();
}

function clearHits() {
  HITS.length = 0;
}

/** 给测试与设置面板用：这条 URL 会不会被拦 */
function match(rawUrl) {
  return detail(rawUrl).hit;
}

function attach(session, isEnabled) {
  if (!session || attached.has(session)) return;
  attached.add(session);
  session.setMaxListeners?.(0);

  session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
    try {
      if (!isEnabled()) return cb({});
      if (!BLOCK_TYPES.has(details.resourceType)) return cb({});
      const u = details.url;
      // 热路径：视频分片先看扩展名，命中就整段跳过（不做 URL 解析、不查订阅）
      if (MEDIA_EXT_RE.test(u)) {
        let host = '';
        try {
          host = new URL(u).hostname;
        } catch {
          host = '';
        }
        if (!hostMatch(host)) {
          fastSkipped += 1;
          return cb({});
        }
      }
      let hh = '';
      try {
        hh = new URL(u).hostname;
      } catch {
        hh = '';
      }
      if (hh && skipHostMatch(hh)) {
        fastSkipped += 1;
        return cb({});
      }
      const d = detail(details.url);
      if (d.hit) {
        blocked += 1;
        lastUrl = details.url;
        pushHit(details.url, details.resourceType, d.reason, d.name);
        return cb({ cancel: true });
      }
    } catch {
      /* 判错就放行，不能因为拦广告把页面搞坏 */
    }
    return cb({});
  });
}

function stats() {
  return { blocked, lastUrl, fastSkipped };
}

function reset() {
  blocked = 0;
  lastUrl = '';
  fastSkipped = 0;
}

module.exports = { attach, match, detail, hits, clearHits, stats, reset, AD_HOSTS };