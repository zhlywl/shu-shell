'use strict';

/**
 * Windows 打包版自检（v1.3）：只查「打包后还在不在」。
 *   node test/win-check13.js [cdpPort]
 */

const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9444);

function list(port) {
  return new Promise((res, rej) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 4000 }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => res(JSON.parse(b)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', rej);
  });
}

(async () => {
  const t = (await list(CDP)).find((x) => (x.url || '').includes('index.html'));
  if (!t) throw new Error('没找到壳的页面');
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
      const done = w.get(m.id);
      w.delete(m.id);
      done(m);
    }
  };
  const ev = (expression) =>
    new Promise((res) => {
      const mid = ++id;
      const timer = setTimeout(() => {
        w.delete(mid);
        res(undefined);
      }, 8000);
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
  const check = (name, ok, d) => {
    out.push(ok);
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (d ? '  ' + d : ''));
  };

  await sleep(1200);
  const ui = await ev(
    "JSON.stringify({stops:document.querySelectorAll('.ruler .stop').length,bm:!!document.getElementById('bmbar'),dl:!!document.getElementById('dlbar'),subs:!!document.getElementById('subsList'),guard:!!document.getElementById('setDlGuard'),add:!!document.getElementById('subAdd')})",
  );
  let u = {};
  try {
    u = JSON.parse(ui || '{}');
  } catch {
    u = {};
  }
  check('剖面按钮 4 个', u.stops === 4, 'stops=' + u.stops);
  check('收藏栏在位', u.bm === true);
  check('下载条在位', u.dl === true);
  check('订阅区在位', u.subs === true && u.add === true);
  check('下载保护开关在位', u.guard === true);

  const hook = await ev(
    "(async()=>{try{const t=state.tabs.find(x=>x.url&&x.url.includes('start.html'));if(!t||!t.view)return 'no-view';return await t.view.executeJavaScript('String(window.__shuOpenBound)')}catch(e){return 'ERR:'+e.message}})()",
  );
  check('新标签钩子已注入', hook === 'true', 'hook=' + hook);

  const subs = await ev("(async()=>{try{const r=await window.shu.subsList();return JSON.stringify({items:(r.items||[]).length,builtin:(r.builtin||[]).length})}catch(e){return 'ERR'}})()");
  check('订阅 IPC 可用', /builtin":3/.test(subs || ''), subs);

  const top = await ev("(async()=>{try{return String((await window.shu.usageTop(3)).length)}catch(e){return 'ERR'}})()");
  check('使用记录 IPC 可用', top !== 'ERR' && top !== undefined, 'n=' + top);

  const pass = out.filter(Boolean).length;
  console.log(`\n结果 ${pass}/${out.length}`);
  ws.close();
  process.exit(pass === out.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});