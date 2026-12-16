'use strict';

/**
 * 使用习惯：只在本地记「哪个站去过几次、最后一次什么时候」。
 *
 * 排序不用朴素计数——装完第一天点了三次的站会永远压在昨天读了二十篇的站上面。
 * 这里用「次数 × 时间衰减」：半衰期 7 天，一周前的访问权重只剩一半，
 * 一个月前的几乎不计。全部在内存里算，落盘只有一张 host 表。
 */

const fs = require('node:fs');
const path = require('node:path');

const HALF_LIFE_MS = 7 * 24 * 3600 * 1000;
const MAX_HOSTS = 400;

let filePath = '';
let table = {};
let saveTimer = null;

function init(userData) {
  filePath = path.join(userData, 'usage.json');
  try {
    table = JSON.parse(fs.readFileSync(filePath, 'utf8')) || {};
  } catch {
    table = {};
  }
  return table;
}

function flush() {
  saveTimer = null;
  try {
    fs.writeFileSync(filePath, JSON.stringify(table));
  } catch {
    /* 写不进去不影响本次会话 */
  }
}

function scheduleFlush() {
  if (saveTimer) return;
  saveTimer = setTimeout(flush, 1500);
}

function hostOf(raw) {
  try {
    const u = new URL(String(raw));
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function record(url, title) {
  const host = hostOf(url);
  if (!host) return false;
  const now = Date.now();
  const rec = table[host] || { c: 0, last: 0, title: '', url: '' };
  rec.c += 1;
  rec.last = now;
  if (title && title.length < 80) rec.title = title;
  rec.url = String(url).slice(0, 800);
  table[host] = rec;

  const keys = Object.keys(table);
  if (keys.length > MAX_HOSTS) {
    keys
      .sort((a, b) => table[a].last - table[b].last)
      .slice(0, keys.length - MAX_HOSTS)
      .forEach((k) => delete table[k]);
  }
  scheduleFlush();
  return true;
}

function score(rec, now) {
  const age = Math.max(0, now - (rec.last || 0));
  const decay = Math.pow(0.5, age / HALF_LIFE_MS);
  return rec.c * (0.35 + 0.65 * decay);
}

function top(n) {
  const now = Date.now();
  return Object.entries(table)
    .map(([host, rec]) => ({ host, ...rec, score: score(rec, now) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, n || 8);
}

function clear() {
  table = {};
  flush();
}

module.exports = { init, record, top, clear, hostOf };
