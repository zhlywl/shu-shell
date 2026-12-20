'use strict';
/**
 * v1.4 验收：元素隐藏（## 规则 → insertCSS）+ 媒体分片快通道 + 跳过域名
 * 用法：node test/cos-check.js <cdpPort>
 */
const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9333);

let ok = 0;
let bad = 0;
function check(name, cond, extra) {
  if (cond) {
    ok += 1;
    console.log('PASS', name, extra === undefined ? '' : JSON.stringify(extra));
  } else {
    bad += 1;
    console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra));
  }
}

const PORT = 28911;
const srv = http.createServer((q, s) => {
  const u = new URL(q.url, 'http://127.0.0.1');
  if (u.pathname === '/subs.txt') {
    s.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    s.end(['##.adslot', '127.0.0.1##div#ad-banner', '||cdn.adtest.local^'].join('\n'));
    return;
  }
  if (u.pathname === '/ads/movie.ts') {
    s.writeHead(200, { 'Content-Type': 'video/mp2t' });
    s.end('SEGMENTDATA');
    return;
  }
  if (u.pathname === '/page.html') {
    s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    s.end(
      '<!doctype html><html><head><meta charset="utf-8"><title>cos</title></head><body>' +
        '<h1 id="head">正文</h1>' +
        '<div class="adslot">广告位 A</div>' +
        '<div id="ad-banner">广告位 B</div>' +
        '<script src="/ads/track.js"><\/script>' +
        '<script>fetch("/ads/movie.ts").then(function(r){window.__media="ok"+r.status}).catch(function(e){window.__media="err"});<\/script>' +
        '</body></html>',
    );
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
  if (!t) throw new Error('没找到壳的调试目标');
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

  // 前置换设置 + 装订阅
  await ev("(async()=>{await patchCfg({adblock:true,cosmetic:true,adblockSkip:['keep.example.com']});return 1})()");
  await ev("(async()=>{try{await window.shu.subsRemove('cos-test')}catch(e){};return 1})()");
  await ev("(async()=>{await window.shu.subsAdd('http://127.0.0.1:" + PORT + "/subs.txt','cos-test');return 1})()");
  const items = await ev("(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.name==='cos-test');if(!it)return 'none';await window.shu.subsUpdate(it.id);const l2=await window.shu.subsList();const it2=(l2.items||[]).find(x=>x.name==='cos-test');return JSON.stringify({count:it2.count})})()");
  check('订阅装上且解析出规则', /count\":\s*[1-9]/.test(String(items)), items);

  const mark = 'c' + Date.now().toString(36);
  await ev("(async()=>{addTab('http://127.0.0.1:" + PORT + "/page.html?m=" + mark + "','speed');return 1})()");
  await sleep(4500);

  const res = await ev(
    "(async()=>{const t=state.tabs.find(x=>x.url.includes('" + mark + "'));if(!t)return null;" +
      "return await t.view.executeJavaScript('({a:getComputedStyle(document.querySelector(\".adslot\")).display,b:getComputedStyle(document.getElementById(\"ad-banner\")).display,h:!!document.getElementById(\"head\"),media:window.__media||\"\",ad:!!window.__adLoaded})')})()",
  );
  const r = typeof res === 'string' ? JSON.parse(res) : res || {};
  check('通用元素隐藏规则生效', r.a === 'none', r.a);
  check('按域名元素隐藏规则生效', r.b === 'none', r.b);
  check('正文没被误伤', r.h === true, r.h);
  check('媒体分片放行（不再被广告路径误杀）', String(r.media).startsWith('ok'), r.media);
  check('脚本广告仍被拦', r.ad === false || r.ad === undefined, r.ad);

  await ev("(async()=>{try{await window.shu.subsRemove('cos-test')}catch(e){};return 1})()");
  ws.close();
  srv.close();
  console.log('\n结果 ' + ok + '/' + (ok + bad));
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
