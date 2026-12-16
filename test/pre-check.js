'use strict';
/**
 * v1.6 验收：预连接。
 *
 * 不去量「页面加载总时间」——那被网络噪声支配，同一站点两次能差 800ms，
 * 拿来做断言只会得到假结论。这里量的是预连接唯一负责的那一段：
 * 主机名解析（DNS）的冷 / 热差。
 *
 *   冷解析   ：走一次完整查询
 *   预连接后 ：命中 Chromium 主机缓存，应接近 0
 *
 * 用法：node test/pre-check.js <cdpPort>
 */
const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9333);

let ok = 0;
let bad = 0;
const check = (n, c, e) => {
  if (c) { ok += 1; console.log('PASS', n, e === undefined ? '' : JSON.stringify(e)); }
  else { bad += 1; console.log('FAIL', n, e === undefined ? '' : JSON.stringify(e)); }
};

function list(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => res(JSON.parse(b)));
    }).on('error', rej);
  });
}

const HOSTS = ['www.gov.cn', 'www.baidu.com', 'www.163.com'];

(async () => {
  const ts = await list(CDP);
  const t = ts.find((x) => (x.url || '').includes('index.html'));
  if (!t) throw new Error('没找到壳');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const w = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
  };
  const ev = (expr) =>
    new Promise((res) => {
      const mid = ++id;
      w.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    }).then((r) => (r.result && r.result.result ? r.result.result.value : undefined));

  await ev("(async()=>{await patchCfg({preconnect:true});return 1})()");

  for (const host of HOSTS) {
    const coldRaw = await ev("(async()=>JSON.stringify(await window.shu.resolveHost('" + host + "')))()");
    const cold = JSON.parse(coldRaw || '{}');
    const pcRaw = await ev("(async()=>JSON.stringify(await window.shu.preconnect('https://" + host + "/')))()");
    const pc = JSON.parse(pcRaw || '{}');
    await sleep(600);
    const warmRaw = await ev("(async()=>JSON.stringify(await window.shu.resolveHost('" + host + "')))()");
    const warm = JSON.parse(warmRaw || '{}');
    console.log(host, '冷', cold.ms + 'ms', '预连接', JSON.stringify(pc), '热', warm.ms + 'ms');
    check(host + ' 预连接被受理', pc.ok === true, pc);
    check(host + ' 预连接后解析命中缓存', warm.ms <= Math.max(2, cold.ms), { cold: cold.ms, warm: warm.ms });
  }

  // 开关关掉时必须不发请求
  await ev("(async()=>{await patchCfg({preconnect:false});return 1})()");
  const offRaw = await ev("(async()=>JSON.stringify(await window.shu.preconnect('https://www.qq.com/')))()");
  const off = JSON.parse(offRaw || '{}');
  check('设置关掉后不再预连接', off.ok === false && off.skipped === 'off', off);

  const st = await ev("(async()=>JSON.stringify(await window.shu.preStat()))()");
  console.log('统计', st);

  ws.close();
  console.log('\n结果 ' + ok + '/' + (ok + bad));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
