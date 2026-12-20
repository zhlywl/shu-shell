'use strict';

/**
 * 量「悬停预载」：鼠标停在链接上 → 后台先把目标页下好 → 点击时像缓存命中。
 * 对照：同一个目标页，不走悬停、直接点。
 *
 *   node test/hover-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const LINKS = 'http://127.0.0.1:' + SLOW + '/links.html';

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

/** 从当前标签里读导航计时 */
async function navOf(c) {
  return c.evaluate(
    `(async()=>{const t=activeTab();if(!t||!t.view)return null;try{return await t.view.executeJavaScript("(()=>{const n=performance.getEntriesByType('navigation')[0];return n&&n.loadEventEnd>0?{res:Math.round(n.responseStart),dcl:Math.round(n.domContentLoadedEventEnd),load:Math.round(n.loadEventEnd)}:null})()")}catch(e){return null}})()`,
  );
}

async function waitLoad(c, urlPart) {
  for (let i = 0; i < 100; i += 1) {
    await sleep(100);
    const cur = await c.evaluate(
      `(async()=>{const t=activeTab();if(!t||!t.view)return '';try{return await t.view.executeJavaScript('location.href')}catch(e){return ''}})()`,
    );
    if (cur && cur.includes(urlPart)) {
      const nav = await navOf(c);
      if (nav && nav.load) return nav;
    }
  }
  return null;
}

(async () => {
  const c = await connect();
  await c.evaluate(`(async()=>{await patchCfg({ hoverPreload: true, prerender: true });return true})()`);
  await c.evaluate('window.shu.docClear()');

  const rows = [];

  // 对照：直接打开目标页，不经过悬停
  await c.evaluate(`addTab(${JSON.stringify(LINKS)}, 'speed')`);
  await waitLoad(c, '/links.html');
  await c.evaluate(`addTab(${JSON.stringify('http://127.0.0.1:' + SLOW + '/page.html?control=1')}, 'speed')`);
  rows.push(['直接点（无预载）', await waitLoad(c, 'control=1')]);

  // 悬停：回到链接页，鼠标停在链接上，等预载，再点
  await c.evaluate(`addTab(${JSON.stringify(LINKS + '?again=1')}, 'speed')`);
  await waitLoad(c, '/links.html');
  await c.evaluate(
    `(async()=>{const t=activeTab();await t.view.executeJavaScript("document.getElementById('h').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}))");return true})()`,
  );
  await sleep(1600); // 等后台把目标页下完（慢源每条 400ms）
  await c.evaluate(`(async()=>{const t=activeTab();await t.view.executeJavaScript("document.getElementById('h').click()");return true})()`);
  rows.push(['悬停预载后点击', await waitLoad(c, 'hovered=1')]);

  for (const [name, n] of rows) {
    if (!n) {
      console.log(name.padEnd(16), '未取到计时');
      continue;
    }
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