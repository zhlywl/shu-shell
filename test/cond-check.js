'use strict';
/**
 * v1.5 验收：订阅增量更新（ETag / 304）
 * 用法：node test/cond-check.js <cdpPort>
 */
const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9333);

let ok = 0;
let bad = 0;
const check = (n, c, e) => {
  if (c) {
    ok += 1;
    console.log('PASS', n, e === undefined ? '' : JSON.stringify(e));
  } else {
    bad += 1;
    console.log('FAIL', n, e === undefined ? '' : JSON.stringify(e));
  }
};

const PORT = 28944;
const LINES = [];
for (let i = 0; i < 40000; i += 1) {
  const m = i % 4;
  if (m === 0) LINES.push('||t' + i + '.adnet-' + i + '.example^');
  else if (m === 1) LINES.push('/promo/banner' + i + '/');
  else if (m === 2) LINES.push('##.ad-slot-' + i);
  else LINES.push('! comment line ' + i);
}
const BODY = LINES.join('\n');
let hits304 = 0;
let full = 0;

const srv = http.createServer((q, s) => {
  if (q.url === '/big.txt') {
    if (q.headers['if-none-match'] === '"v1"') {
      hits304 += 1;
      s.writeHead(304, { ETag: '"v1"' });
      s.end();
      return;
    }
    full += 1;
    s.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ETag: '"v1"', 'Last-Modified': 'Mon, 01 Dec 2025 00:00:00 GMT' });
    s.end(BODY);
    return;
  }
  s.writeHead(404);
  s.end('no');
});

function list(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => res(JSON.parse(b)));
    }).on('error', rej);
  });
}

(async () => {
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  const ts = await list(CDP);
  const t = ts.find((x) => (x.url || '').includes('index.html'));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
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
  const ev = (expr) =>
    new Promise((res) => {
      const mid = ++id;
      w.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    }).then((r) => (r.result && r.result.result ? r.result.result.value : undefined));

  await ev("(async()=>{await patchCfg({adblock:true});return 1})()");
  await ev("(async()=>{try{await window.shu.subsRemove('cond-test')}catch(e){};return 1})()");

  const first = await ev(
    "(async()=>{const a=await window.shu.subsAdd('http://127.0.0.1:" + PORT + "/big.txt','cond-test');const l=await window.shu.subsList();const it=l.items.find(x=>x.name==='cond-test');const r=await window.shu.subsUpdate(it.id);const l2=await window.shu.subsList();const it2=l2.items.find(x=>x.name==='cond-test');return JSON.stringify({ok:r.ok,nm:r.notModified,el:r.elapsed,count:it2.count,etag:it2.etag})})()",
  );
  const f = JSON.parse(first || '{}');
  check('首次下载并解析', f.ok && f.nm === false && f.count > 1000, f);
  check('记下 ETag 作为下次条件', f.etag === '"v1"', f.etag);

  await sleep(200);
  const second = await ev(
    "(async()=>{const l=await window.shu.subsList();const it=l.items.find(x=>x.name==='cond-test');const r=await window.shu.subsUpdate(it.id);return JSON.stringify({ok:r.ok,nm:r.notModified,el:r.elapsed})})()",
  );
  const s2 = JSON.parse(second || '{}');
  check('第二次返回 304 不重解析', s2.nm === true, s2);
  check('304 时耗明显低于首次', s2.el < Math.max(50, (f.el || 1) * 0.6), { first: f.el, second: s2.el });

  const hit = await ev("(async()=>{const r=await window.shu.adTest('http://t4.adnet-4.example/x.js');return String(r)})()");
  check('订阅规则照常命中', hit === 'true', hit);

  const all = await ev("(async()=>{const r=await window.shu.subsUpdateAll();return JSON.stringify({ok:r.ok,n:(r.out||[]).length,nm:(r.out||[]).filter(x=>x.notModified).length})})()");
  const a = JSON.parse(all || '{}');
  check('全部更新走同一条件链路', a.ok && a.n >= 1 && a.nm >= 1, a);
  check('服务端确实回了 304', hits304 >= 2, { hits304, full });

  await ev("(async()=>{try{await window.shu.subsRemove('cond-test')}catch(e){};return 1})()");
  ws.close();
  srv.close();
  console.log('\n结果 ' + ok + '/' + (ok + bad));
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
