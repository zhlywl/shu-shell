'use strict';
/**
 * v1.6 验收：ABP 例外规则（@@）必须压过一切拦截，包括内置域名表。
 * 用法：node test/exc-check.js <cdpPort>
 */
const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDP = Number(process.argv[2] || 9333);

let ok = 0, bad = 0;
const check = (n, c, e) => {
  if (c) { ok += 1; console.log('PASS', n, e === undefined ? '' : JSON.stringify(e)); }
  else { bad += 1; console.log('FAIL', n, e === undefined ? '' : JSON.stringify(e)); }
};

const PORT = 28966;
const srv = http.createServer((q, s) => {
  if (q.url === '/subs.txt') {
    s.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    s.end(['@@||hm.baidu.com^', '@@/allow-this/', '||evil.example.com^'].join('\n'));
    return;
  }
  s.writeHead(404); s.end('no');
});

function list(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(JSON.parse(b)));
    }).on('error', rej);
  });
}

const detail = async (ev, url) => JSON.parse((await ev("(async()=>JSON.stringify(await window.shu.adDetail('" + url + "')))()")) || '{}');

(async () => {
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  const ts = await list(CDP);
  const t = ts.find((x) => (x.url || '').includes('index.html'));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const w = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); } };
  const ev = (expr) => new Promise((res) => { const mid = ++id; w.set(mid, res); ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })); })
    .then((r) => (r.result && r.result.result ? r.result.result.value : undefined));

  await ev("(async()=>{await patchCfg({adblock:true});const l=await window.shu.subsList();for(const it of (l.items||[])){if(it.name==='exc-test')await window.shu.subsRemove(it.id);}return 1})()");

  const before = await detail(ev, 'https://hm.baidu.com/hm.js?x=1');
  check('未加例外时内置表照拦统计脚本', before.hit === true && before.reason === '内置域名表', before);

  await ev("(async()=>{await window.shu.subsAdd('http://127.0.0.1:" + PORT + "/subs.txt','exc-test');const l=await window.shu.subsList();const it=l.items.find(x=>x.name==='exc-test');await window.shu.subsUpdate(it.id);return 1})()");
  const after = await detail(ev, 'https://hm.baidu.com/hm.js?x=1');
  check('例外规则压过内置域名表', after.hit === false && after.reason === '例外', after);

  const path = await detail(ev, 'https://other.example.com/allow-this/a.js');
  check('路径型例外生效', path.hit === false && path.reason === '例外', path);

  const still = await detail(ev, 'https://evil.example.com/a.js');
  check('同一订阅里的正常规则不受影响', still.hit === true, still);

  const unrelated = await detail(ev, 'https://normal.example.org/app.js');
  check('无关地址不被误判', unrelated.hit === false && !unrelated.reason, unrelated);

  // 按 id 删：subsRemove 收的是 id，不是名字（上一版这里写错，白查一轮）
  await ev("(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.name==='exc-test');if(it)await window.shu.subsRemove(it.id);return 1})()");
  const restored = await detail(ev, 'https://hm.baidu.com/hm.js?x=1');
  check('删掉订阅后恢复拦截', restored.hit === true, restored);

  ws.close(); srv.close();
  console.log('\n结果 ' + ok + '/' + (ok + bad));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
