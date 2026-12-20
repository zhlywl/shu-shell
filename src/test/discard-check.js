'use strict';

/**
 * 量「标签丢弃」：12 个标签，超过上限就把最久没看的那些卸掉，
 * 看渲染进程数、内存、以及切回去要多久（应该是一次本地交付，不是重新上网）。
 *
 *   node test/discard-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const PAGE = 'http://127.0.0.1:' + SLOW + '/page.html';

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

(async () => {
  const c = await connect();
  await c.evaluate(`(async()=>{await patchCfg({ discard: false, tabFreeze: true, freezeAfterSec: 5, images: true, subres: true });return true})()`);

  for (let i = 0; i < 12; i += 1) {
    await c.evaluate(`addTab(${JSON.stringify(PAGE + '?d=' + i)}, 'speed')`);
    await sleep(900);
  }
  await sleep(2000);
  const before = await c.evaluate('window.shu.metrics()');
  const liveBefore = await c.evaluate('state.tabs.filter(t=>t.view).length');

  // 打开丢弃：只留 6 个活视图，其余卸掉
  await c.evaluate('(async()=>{await patchCfg({ discard: true, maxLiveTabs: 6 });return true})()');
  await c.evaluate('runDiscard()');
  await sleep(9000);
  const after = await c.evaluate('window.shu.metrics()');
  const liveAfter = await c.evaluate('state.tabs.filter(t=>t.view).length');
  const discarded = await c.evaluate('state.tabs.filter(t=>t._discarded).length');

  // 切回最早的那个被丢掉的标签，量「切回去要多久」
  const victim = await c.evaluate("(state.tabs.find(t=>t._discarded && t.url.includes('/page.html'))||{}).id || null");
  let backMs = -1;
  let alive = '';
  console.log('待切回的被丢标签', victim || '（没有命中，检查选择条件）');
  if (victim) {
    const t0 = Date.now();
    await c.evaluate(`activate(${JSON.stringify(victim)})`);
    for (let i = 0; i < 80; i += 1) {
      await sleep(60);
      const txt = await c.evaluate(
        `(async()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(victim)});if(!t||!t.view)return '';try{return await t.view.executeJavaScript('document.body?document.body.innerText.slice(0,20):""')}catch(e){return ''}})()`,
      );
      if (txt && txt.includes('/page.html')) {
        backMs = Date.now() - t0;
        alive = txt.replace(/\s+/g, ' ');
        break;
      }
    }
  }

  console.log('丢弃前', liveBefore + ' 个活视图', before.renderers + ' 进程', before.memMB + ' MB');
  console.log('丢弃后', liveAfter + ' 个活视图', after.renderers + ' 进程', after.memMB + ' MB', '已丢 ' + discarded + ' 个');
  console.log('切回被丢的标签', backMs + 'ms', JSON.stringify(alive));
  c.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});