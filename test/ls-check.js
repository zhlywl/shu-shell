'use strict';

/**
 * 验证跨剖面登录态：在极速核里写一条 localStorage，切到兼容核看还在不在。
 *   node test/ls-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const PAGE = 'http://127.0.0.1:' + SLOW + '/page.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const send = (method, params) =>
    new Promise((res) => {
      const mid = ++id;
      w.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
    });
  const ev = (expression) =>
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then(
      (r) => (r.result && r.result.result ? r.result.result.value : undefined),
    );

  await ev(`addTab(${JSON.stringify(PAGE)}, 'speed')`);
  await sleep(2500);

  const before = await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url===${JSON.stringify(PAGE)});if(!t||!t.view)return 'no view';try{return await t.view.executeJavaScript("localStorage.setItem('shu_probe','42');String(localStorage.getItem('shu_probe'))")}catch(e){return 'ERR '+e.message}})()`,
  );
  console.log('写入极速核 localStorage =', before);

  await ev(`(async()=>{const t=state.tabs.find(x=>x.url===${JSON.stringify(PAGE)});activate(t.id);return 1})()`);
  await sleep(300);
  await ev("switchMode('compat')");
  await sleep(4000);

  const after = await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url===${JSON.stringify(PAGE)});if(!t||!t.view)return 'no view';try{return await t.view.executeJavaScript("String(localStorage.getItem('shu_probe'))")}catch(e){return 'ERR '+e.message}})()`,
  );
  const partition = await ev(
    `(()=>{const t=state.tabs.find(x=>x.url===${JSON.stringify(PAGE)});return t?t.view.getAttribute('partition'):''})()`,
  );
  const status = await ev("$('statusLoad').textContent");
  console.log('切到', partition, '→ localStorage =', after);
  console.log('状态条', status);
  console.log(after === '42' ? 'PASS 登录态跟着剖面走' : 'FAIL 没迁过去');
  ws.close();
  process.exit(after === '42' ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});