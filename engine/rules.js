'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULT_RULES = [
  { id: 'r1', domain: 'icbc.com.cn', mode: 'compat', source: 'builtin', enabled: true, hits: 1284, updatedAt: '2026-11-02' },
  { id: 'r2', domain: 'etax.chinatax.gov.cn', mode: 'compat', source: 'builtin', enabled: true, hits: 963, updatedAt: '2026-11-02' },
  { id: 'r3', domain: 'mail.qq.com', mode: 'speed', source: 'builtin', enabled: true, hits: 4210, updatedAt: '2026-10-18' },
];

/** 学习规则有效期：过期后重新探测，避免把一次偶然判定钉死 */
const LEARN_TTL = 30 * 24 * 3600 * 1000;

function rulesPath() {
  return path.join(app.getPath('userData'), 'rules.json');
}

function alive(r) {
  if (r.source !== 'learned') return true;
  if (!r.learnedAt) return false;
  return Date.now() - r.learnedAt < LEARN_TTL;
}

function loadRules() {
  try {
    const raw = fs.readFileSync(rulesPath(), 'utf8');
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return DEFAULT_RULES.slice();
    return list.filter(alive);
  } catch {
    return DEFAULT_RULES.slice();
  }
}

function saveRules(list) {
  try {
    fs.writeFileSync(rulesPath(), JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 域名后缀匹配：a.icbc.com.cn 命中 icbc.com.cn */
function matchRule(domain, list) {
  const rules = (list || loadRules()).filter(alive);
  const hit = rules.find((r) => r.enabled && (domain === r.domain || domain.endsWith('.' + r.domain)));
  return hit || null;
}

function bumpHit(id) {
  const rules = loadRules();
  const next = rules.map((r) => (r.id === id ? { ...r, hits: (r.hits || 0) + 1 } : r));
  saveRules(next);
  return next;
}

/**
 * 把一次实测结论固化成规则：下次访问同域直接命中，判定从十几秒降到 0。
 * 人工规则优先级更高，不会被学习结果覆盖。
 */
function learnRule(domain, mode, score) {
  if (!domain || !mode) return null;
  const rules = loadRules();
  const idx = rules.findIndex((r) => r.domain === domain);
  const learned = {
    id: 'learn-' + domain,
    domain,
    mode,
    source: 'learned',
    enabled: true,
    confidence: Math.round(score) / 100,
    learnedAt: Date.now(),
    updatedAt: new Date().toISOString().slice(0, 10),
    hits: 0,
  };

  if (idx >= 0) {
    if (rules[idx].source !== 'learned') return null;
    rules[idx] = { ...rules[idx], ...learned, hits: rules[idx].hits || 0 };
  } else {
    rules.unshift(learned);
  }
  saveRules(rules);
  return learned;
}

module.exports = { DEFAULT_RULES, LEARN_TTL, loadRules, saveRules, matchRule, bumpHit, learnRule };
