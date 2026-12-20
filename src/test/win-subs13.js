'use strict';

/** Windows 打包版：订阅链路实测（需先启动 test/slow.js） node test/win-subs13.js [cdpPort] [slowPort] */

const http = require('node:http');
const CDP = Number(process.argv[2] || 9445);
const SLOW = Number(process.argv[3] || 28124);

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
      }, 20000);
      w.set(mid, (m) => {
        clearTimeout(timer);
        res(m.result && m.result.result ? m.result.result.value : undefined);
      });
      ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });

  const out = [];
  const check = (n, ok, d) => {
    out.push(ok);
    console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? '  ' + d : ''));
  };

  const added = await ev(`(async()=>{const r=await window.shu.subsAdd('http://127.0.0.1:${SLOW}/subs.txt');return String(r&&r.ok)})()`);
  check('加入订阅', added === 'true', 'ok=' + added);

  const upd = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));const r=await window.shu.subsUpdate(it.id);const a=await window.shu.subsList();const it2=(a.items||[]).find(x=>x.id===it.id);return JSON.stringify({ok:r.ok,count:it2.count,total:a.total})})()`);
  check('拉取解析规则', /"ok":true/.test(upd || '') && /"count":2/.test(upd || ''), upd);

  const m1 = await ev("window.shu.adTest('https://cdn.adtest.local/a.js')");
  const m2 = await ev("window.shu.adTest('https://x.example.com/adframe/a.js')");
  const m3 = await ev("window.shu.adTest('https://news.example.com/a/1.html')");
  check('域名规则生效', m1 === true, 'adtest=' + m1);
  check('路径规则生效', m2 === true, 'adframe=' + m2);
  check('正常页面不误伤', m3 === false, 'normal=' + m3);

  const del = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));await window.shu.subsRemove(it.id);return String(await window.shu.adTest('https://cdn.adtest.local/a.js'))})()`);
  check('删除后失效', del === 'false', del);

  const pass = out.filter(Boolean).length;
  console.log(`\n结果 ${pass}/${out.length}`);
  ws.close();
  process.exit(pass === out.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});