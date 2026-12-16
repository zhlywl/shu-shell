'use strict';

/**
 * v1.2 订阅验收：拉取 ABP 规则 → 落盘 → 生效 → 例外不误伤。
 *   node test/subs-check.js [cdpPort] [slowPort]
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

  await ev("(async()=>{await patchCfg({adblock:true});return 1})()");

  const added = await ev(`(async()=>{const r=await window.shu.subsAdd('http://127.0.0.1:${SLOW}/subs.txt');return JSON.stringify(r&&r.ok?{ok:1}:(r||{}))})()`);
  check('添加订阅', added === '{"ok":1}', added);

  const upd = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));if(!it)return 'no-item';const r=await window.shu.subsUpdate(it.id);const after=await window.shu.subsList();const it2=(after.items||[]).find(x=>x.id===it.id);return JSON.stringify({ok:r.ok,count:it2&&it2.count,total:after.total})})()`);
  const u = JSON.parse(upd || '{}');
  check('拉取并解析规则', u.ok === true && u.count >= 2, upd);
  check('规则计数汇总', u.total >= 2, 'total=' + u.total);

  const m1 = await ev("window.shu.adTest('https://cdn.adtest.local/a.js')");
  const m2 = await ev("window.shu.adTest('https://x.example.com/adframe/a.js')");
  const m3 = await ev("window.shu.adTest('https://news.example.com/article/1.html')");
  check('域名规则生效', m1 === true, 'adtest=' + m1);
  check('路径规则生效', m2 === true, 'adframe=' + m2);
  check('普通页面不误伤', m3 === false, 'normal=' + m3);

  // 真加载：页面里的 /adframe/t.js 不应该跑起来
  await ev(`addTab('http://127.0.0.1:${SLOW}/subs.html','speed')`);
  await sleep(2500);
  const loaded = await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('subs.html'));if(!t||!t.view)return 'no-view';try{return String(await t.view.executeJavaScript('window.__adframeLoaded||0'))}catch(e){return 'ERR'}})()`,
  );
  check('页面内被拦脚本未执行', loaded === '0' || loaded === 0, 'flag=' + loaded);

  // 关掉订阅 → 立刻恢复
  const off = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));await window.shu.subsToggle(it.id,false);return String(await window.shu.adTest('https://cdn.adtest.local/a.js'))})()`);
  check('订阅可单独关闭', off === 'false', 'afterOff=' + off);
  const on = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));await window.shu.subsToggle(it.id,true);return String(await window.shu.adTest('https://cdn.adtest.local/a.js'))})()`);
  check('重新打开生效', on === 'true', 'afterOn=' + on);

  const del = await ev(`(async()=>{const l=await window.shu.subsList();const it=(l.items||[]).find(x=>x.url.includes('subs.txt'));await window.shu.subsRemove(it.id);const after=await window.shu.subsList();return String(await window.shu.adTest('https://cdn.adtest.local/a.js'))+'|'+(after.items||[]).length})()`);
  check('删除订阅后规则消失', /^false\|0$/.test(del), del);

  const pass = out.filter(Boolean).length;
  console.log(`\n结果 ${pass}/${out.length}`);
  ws.close();
  process.exit(pass === out.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});