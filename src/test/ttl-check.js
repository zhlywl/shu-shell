'use strict';

/**
 * 用 CDP 驱动跑着的壳（需先带 --remote-debugging-port 启动），
 * 验证文档缓存的有效期与域名分级是否真的生效。
 *
 *   node test/ttl-check.js [port] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const U = 'http://127.0.0.1:' + SLOW + '/weak?k=1';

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
  if (!t) throw new Error('壳页面还没起来：' + targets.map((x) => x.url).join(' | '));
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
      if (r.result && r.result.exceptionDetails) {
        throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      }
      return r.result && r.result.result ? r.result.result.value : undefined;
    });
  return { evaluate, close: () => ws.close() };
}

async function open(c, url) {
  const t0 = Date.now();
  await c.evaluate(`addTab(${JSON.stringify(url)}, 'speed')`);
  for (let i = 0; i < 80; i += 1) {
    await sleep(100);
    const txt = await c.evaluate(
      `(async()=>{const t=activeTab();if(!t||!t.view)return '';try{return await t.view.executeJavaScript('document.body.innerText')}catch(e){return ''}})()`,
    );
    if (txt && /hits=\d+/.test(txt)) {
      const nav = await c.evaluate(`(async()=>{const t=activeTab();try{return await t.view.executeJavaScript("(()=>{const n=performance.getEntriesByType('navigation')[0];return n?{res:Math.round(n.responseStart),dcl:Math.round(n.domContentLoadedEventEnd),size:n.transferSize}:null})()")}catch(e){return null}})()`);
      return { ms: Date.now() - t0, hits: Number(/hits=(\d+)/.exec(txt)[1]), nav };
    }
  }
  return { ms: Date.now() - t0, hits: -1 };
}

(async () => {
  const c = await connect();
  const rows = [];
  const set = (patch) => c.evaluate(`window.shu.saveSettings(${JSON.stringify(patch)})`);

  await set({ docstore: true, docTtlMin: 5, docTtlByDomain: [] });
  rows.push(['首访（全局 5 分钟）', await open(c, U)]);
  rows.push(['回访（全局 5 分钟）', await open(c, U)]);

  await set({ docTtlMin: 0 });
  rows.push(['全局改成 0 分钟', await open(c, U)]);

  await set({ docTtlMin: 5, docTtlByDomain: [{ domain: '127.0.0.1', ttlMin: 0 }] });
  rows.push(['域级 0 压过全局 5', await open(c, U)]);

  await set({ docTtlByDomain: [{ domain: '127.0.0.1', ttlMin: 30 }] });
  rows.push(['域级 30 分钟', await open(c, U)]);

  for (const [name, r] of rows) {
    const n = r.nav || {};
    console.log(
      name.padEnd(22),
      '首字节 ' + String(n.res).padStart(4) + 'ms',
      'DOM就绪 ' + String(n.dcl).padStart(4) + 'ms',
      'hits=' + r.hits,
    );
  }
  c.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});