'use strict';

/**
 * 量「子资源缓存」值多少：同一张页面，只改 CSS/JS 要不要也进本地 store。
 * 需要先起 test/slow.js，并带 --remote-debugging-port 启动壳。
 *
 *   node test/subres-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const U = 'http://127.0.0.1:' + SLOW + '/page.html';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function list(port) {
  return new Promise((res, rej) => {
    http
      .get({ host: '127.0.0.1', port, path: '/json/list' }, (r) => {
        let b = '';
        r.on('data', (c) => (b += c));
        r.on('end', () => {
          try {
            res(JSON.parse(b));
          } catch (e) {
            rej(e);
          }
        });
      })
      .on('error', rej);
  });
}

async function connect() {
  const targets = await list(CDP);
  const t = targets.find((x) => (x.url || '').includes('index.html'));
  if (!t) throw new Error('壳页面还没起来');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const waiters = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiters.has(m.id)) {
      waiters.get(m.id).res(m);
      waiters.delete(m.id);
    }
  };
  const evaluate = (expression) =>
    new Promise((res) => {
      const mid = ++id;
      waiters.set(mid, { res });
      ws.send(
        JSON.stringify({
          id: mid,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    }).then((r) => {
      if (r.result && r.result.exceptionDetails) throw new Error('eval failed');
      return r.result && r.result.result ? r.result.result.value : undefined;
    });
  return { evaluate, close: () => ws.close() };
}

/** 开一个新标签，等页面脚本跑完（body.dataset.js=1），返回导航计时 */
async function open(c, url) {
  await c.evaluate(`addTab(${JSON.stringify(url)}, 'speed')`);
  for (let i = 0; i < 80; i += 1) {
    await sleep(100);
    const ok = await c.evaluate(
      `(async()=>{const t=activeTab();if(!t||!t.view)return false;try{return await t.view.executeJavaScript('document.body && document.body.dataset.js==="1"')}catch(e){return false}})()`,
    );
    if (!ok) continue;
    const nav = await c.evaluate(
      `(async()=>{const t=activeTab();return await t.view.executeJavaScript("(()=>{const n=performance.getEntriesByType('navigation')[0];return {res:Math.round(n.responseStart),dcl:Math.round(n.domContentLoadedEventEnd),load:Math.round(n.loadEventEnd)}})()")})()`,
    );
    if (nav && nav.load) return nav;
  }
  return { res: -1, dcl: -1, load: -1 };
}

(async () => {
  const c = await connect();
  const set = (patch) => c.evaluate(`window.shu.saveSettings(${JSON.stringify(patch)})`);
  const rows = [];

  // 干净起点：先清空 store，不然第一轮就命中
  await c.evaluate('window.shu.docClear()');
  await set({ docstore: true, subres: false, docTtlMin: 5, docTtlByDomain: [] });
  rows.push(['子资源不缓存 · 首访', await open(c, U)]);
  rows.push(['子资源不缓存 · 回访', await open(c, U)]);

  await c.evaluate('window.shu.docClear()');
  await set({ subres: true });
  rows.push(['子资源缓存 · 首访', await open(c, U)]);
  rows.push(['子资源缓存 · 回访', await open(c, U)]);

  for (const [name, n] of rows) {
    console.log(name.padEnd(20), '首字节 ' + String(n.res).padStart(4) + 'ms', 'DOM ' + String(n.dcl).padStart(4) + 'ms', '完全就绪 ' + String(n.load).padStart(4) + 'ms');
  }
  c.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});