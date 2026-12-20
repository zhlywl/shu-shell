'use strict';

/**
 * v1.2 验收（二）：二级页面同窗新标签、首页「常去」推荐。
 *   node test/nav-check.js [cdpPort] [slowPort]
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
  const targets = await list(CDP);
  const t = targets.find((x) => (x.url || '').includes('index.html'));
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
      w.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    }).then((r) => (r.result && r.result.result ? r.result.result.value : undefined));

  const out = [];
  const check = (name, ok, detail) => {
    out.push(ok);
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  };

  await ev("(async()=>{await window.shu.usageClear();return 1})()");
  const before = await ev('state.tabs.length');
  await ev(`addTab('http://127.0.0.1:${SLOW}/blank.html','speed')`);
  await sleep(2200);

  await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html'));await t.view.executeJavaScript("document.getElementById('bl').click()");return 1})()`,
  );
  await sleep(2400);
  const afterBlank = await ev('state.tabs.length');
  const u1 = await ev("(state.tabs.map(t=>t.url).filter(u=>u.includes('from=blank'))[0])||''");
  check('target=_blank 改成新标签', afterBlank === before + 2 && /from=blank/.test(u1), `tabs ${before}→${afterBlank} url=${u1}`);

  await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html'));activate(t.id);await t.view.executeJavaScript("document.getElementById('wo').click()");return 1})()`,
  );
  await sleep(2400);
  const u2 = await ev("(state.tabs.map(t=>t.url).filter(u=>u.includes('from=winopen'))[0])||''");
  check('window.open 也进新标签', /from=winopen/.test(u2), 'url=' + u2);

  // 首页「常去」
  await ev(
    "(async()=>{const s=state.tabs.find(x=>x.url.includes('start.html'));if(s)activate(s.id);return 1})()",
  );
  await sleep(1200);
  const freq = await ev(
    `(async()=>{const s=state.tabs.find(x=>x.url.includes('start.html'));if(!s||!s.view)return 'no-start';try{return await s.view.executeJavaScript("(document.getElementById('freq')||{}).textContent||''")}catch(e){return 'ERR'}})()`,
  );
  check('首页出现常去推荐', /127\.0\.0\.1|blank|page/.test(freq || ''), JSON.stringify(freq).slice(0, 80));

  const top = await ev("(async()=>JSON.stringify(await window.shu.usageTop(5)))()");
  check('使用记录已落盘', /127\.0\.0\.1/.test(top || ''), String(top).slice(0, 120));

  const pass = out.filter(Boolean).length;
  console.log(`\n结果 ${pass}/${out.length}`);
  ws.close();
  process.exit(pass === out.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});