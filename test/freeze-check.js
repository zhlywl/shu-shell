'use strict';

/**
 * 量「后台标签冻结」：同样 8 个标签，冻结前/后各取一次渲染进程内存，
 * 再切回去看页面还在不在、切换是否仍然接近 0ms。
 *
 *   node test/freeze-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');
const { execSync } = require('node:child_process');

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

async function mem(c) {
  return c.evaluate('window.shu.metrics()');
}

/** 取一个后台标签里的计时器计数，用来判断「它到底还在不在跑」 */
async function counterOf(c, id) {
  return c.evaluate(
    `(()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(id)});if(!t||!t.view)return null;return t.title||''})()`,
  );
}

function psCpu() {
  try {
    const out = execSync('ps -eo pcpu=,args=', { encoding: 'utf8' });
    let sum = 0;
    for (const line of out.split('\n')) {
      if (!line.includes('--type=renderer')) continue;
      const n = parseFloat(line.trim().split(/\s+/)[0]);
      if (Number.isFinite(n)) sum += n;
    }
    return Math.round(sum * 10) / 10;
  } catch {
    return -1;
  }
}

/** 切标签并量「从调用到画面切换」的耗时 */
async function switchTo(c, id) {
  const t0 = Date.now();
  await c.evaluate(`(async()=>{const t0=performance.now();activate(${JSON.stringify(id)});return performance.now()-t0})()`);
  return Date.now() - t0;
}

(async () => {
  const c = await connect();
  await c.evaluate(`(async()=>{await patchCfg({ tabFreeze: true, freezeAfterSec: 5 }); return true})()`);

  // 建 8 个标签
  for (let i = 0; i < 8; i += 1) {
    await c.evaluate(`addTab(${JSON.stringify(PAGE + '?i=' + i)}, 'speed')`);
    await sleep(1200);
  }
  await sleep(1500);
  const before = await mem(c);

  const probeTab = await c.evaluate('state.tabs[1].id');
  const c1 = await counterOf(c, probeTab);
  const cpu1 = psCpu();
  await sleep(3000);
  const c2 = await counterOf(c, probeTab);
  const cpu2 = psCpu();

  // 等冻结触发（5 秒延迟 + 余量）
  await sleep(8000);
  const after = await mem(c);
  const c3 = await counterOf(c, probeTab);
  const cpu3 = psCpu();
  await sleep(3000);
  const c4 = await counterOf(c, probeTab);
  const cpu4 = psCpu();

  const ids = await c.evaluate('state.tabs.map(t=>t.id)');
  const frozenCount = await c.evaluate('state.tabs.filter(t=>t._frozen).length');
  let worst = 0;
  for (const id of ids.slice(0, 6)) {
    const ms = await switchTo(c, id);
    if (ms > worst) worst = ms;
    await sleep(400);
  }
  // 切回去的那一页必须还在（不是白屏）
  const alive = await c.evaluate(
    `(async()=>{const t=activeTab();try{return await t.view.executeJavaScript('document.body ? document.body.innerText.slice(0,24) : ""')}catch(e){return "err:"+e.message}})()`,
  );

  console.log('冻结前', before.renderers + ' 进程', before.memMB + ' MB', '渲染进程 CPU ' + cpu1 + '% → ' + cpu2 + '%');
  console.log('冻结后', after.renderers + ' 进程', after.memMB + ' MB', '渲染进程 CPU ' + cpu3 + '% → ' + cpu4 + '%', '已冻 ' + frozenCount + ' 个');
  console.log('后台页计时器', JSON.stringify(c1), '→', JSON.stringify(c2), '（冻结前）', JSON.stringify(c3), '→', JSON.stringify(c4), '（冻结后）');
  console.log('切换最慢', worst + 'ms');
  console.log('切回后页面内容', JSON.stringify(alive));
  c.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});