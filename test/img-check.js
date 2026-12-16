'use strict';

/**
 * 量「图片缓存」值多少：一张 HTML + 一张 40KB PNG，每条响应 400ms、全部 no-cache。
 * 图片走的是独立开关，所以能干净地对照。
 *
 *   node test/img-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const U = 'http://127.0.0.1:' + SLOW + '/img.html';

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

async function open(c, url) {
  await c.evaluate(`addTab(${JSON.stringify(url)}, 'speed')`);
  for (let i = 0; i < 80; i += 1) {
    await sleep(100);
    const done = await c.evaluate(
      `(async()=>{const t=activeTab();if(!t||!t.view)return null;try{return await t.view.executeJavaScript("(()=>{const i=document.getElementById('pic');const n=performance.getEntriesByType('navigation')[0];return i&&i.complete&&n&&n.loadEventEnd>0?{res:Math.round(n.responseStart),dcl:Math.round(n.domContentLoadedEventEnd),load:Math.round(n.loadEventEnd)}:null})()")}catch(e){return null}})()`,
    );
    if (done && done.load) return done;
  }
  return { res: -1, dcl: -1, load: -1 };
}

(async () => {
  const c = await connect();
  const set = (patch) => c.evaluate(`window.shu.saveSettings(${JSON.stringify(patch)})`);
  const rows = [];

  await c.evaluate('window.shu.docClear()');
  await set({ docstore: true, subres: true, images: false, docTtlMin: 5, docTtlByDomain: [] });
  rows.push(['不缓存图 · 首访', await open(c, U)]);
  rows.push(['不缓存图 · 回访', await open(c, U)]);

  await c.evaluate('window.shu.docClear()');
  await set({ images: true });
  rows.push(['缓存图 · 首访', await open(c, U)]);
  rows.push(['缓存图 · 回访', await open(c, U)]);

  for (const [name, n] of rows) {
    console.log(
      name.padEnd(16),
      '首字节 ' + String(n.res).padStart(4) + 'ms',
      'DOM ' + String(n.dcl).padStart(4) + 'ms',
      '完全就绪 ' + String(n.load).padStart(4) + 'ms',
    );
  }
  c.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});