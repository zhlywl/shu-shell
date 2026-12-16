'use strict';

/**
 * v1.3.1 验收：拦截台账（每条被拦请求都要能说出「凭什么」）。
 *   node test/hits-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);

function list(port) {
  return new Promise((res, rej) => {
    http
      .get({ host: '127.0.0.1', port, path: '/json/list' }, (r) => {
        let b = '';
        r.on('data', (c) => (b += c));
        r.on('end', () => res(JSON.parse(b)));
      })
      .on('error', rej);
  });
}

(async () => {
  const t = (await list(CDP)).find((x) => (x.url || '').includes('index.html'));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const w = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && w.has(m.id)) {
      w.get(m.id)(m);
      w.delete(m.id);
    }
  };
  const ev = (expression) =>
    new Promise((res) => {
      const mid = ++id;
      const timer = setTimeout(() => {
        w.delete(mid);
        res(undefined);
      }, 20000);
      w.set(mid, (m) => {
        clearTimeout(timer);
        res(m.result && m.result.result ? m.result.result.value : undefined);
      });
      ws.send(
        JSON.stringify({
          id: mid,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    });

  const out = [];
  const check = (n, ok, d) => {
    out.push(ok);
    console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? '  ' + d : ''));
  };

  await ev("(async()=>{await patchCfg({adblock:true});await window.shu.adHitsClear();return 1})()");

  // 内置域名表
  await ev(`addTab('http://127.0.0.1:${SLOW}/ad.html','speed')`);
  await sleep(2600);

  const builtin = await ev(
    "(async()=>{const d=await window.shu.adHits();const h=(d.hits||[]).find(x=>x.url.includes('ads/track.js'));return JSON.stringify(h||{})})()",
  );
  const b = JSON.parse(builtin || '{}');
  check('内置规则记入台账', b.reason === '广告路径' || b.reason === '内置域名表', builtin);
  check('台账带类型', typeof b.type === 'string' && b.type.length > 0, 'type=' + b.type);

  // 订阅规则
  const sub = await ev(
    `(async()=>{const r=await window.shu.subsAdd('http://127.0.0.1:${SLOW}/subs.txt');const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));await window.shu.subsUpdate(it.id);await window.shu.adHitsClear();addTab('http://127.0.0.1:${SLOW}/subs.html','speed');return 'ok'})()`,
  );
  check('挂上测试订阅', sub === 'ok', sub);
  await sleep(2600);
  const subHit = await ev(
    "(async()=>{const d=await window.shu.adHits();const h=(d.hits||[]).find(x=>x.url.includes('/adframe/'));return JSON.stringify(h||{})})()",
  );
  const s = JSON.parse(subHit || '{}');
  check('订阅规则记入台账', s.reason === '订阅', subHit);
  check('台账写明订阅来源', /subs\.txt|127\.0\.0\.1/.test(s.name || ''), 'name=' + s.name);

  // 清空
  const after = await ev("(async()=>{await window.shu.adHitsClear();const d=await window.shu.adHits();return (d.hits||[]).length})()");
  check('台账可清空', after === 0, 'n=' + after);

  // 界面渲染
  const ui = await ev(
    "(async()=>{await window.shu.adHits();openSettings();await renderAdHits();return document.querySelectorAll('#adHits .hitrow').length>=0 && !!document.getElementById('adHitsRefresh')})()",
  );
  check('设置面板有台账区', ui === true, 'ui=' + ui);

  const pass = out.filter(Boolean).length;
  console.log(`\n结果 ${pass}/${out.length}`);
  ws.close();
  process.exit(pass === out.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});