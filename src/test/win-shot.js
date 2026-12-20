'use strict';

/**
 * Windows 真机跑一遍并留证：开一个真站，等它渲染完，截壳的图。
 *   node test/win-shot.js [cdpPort] [url] [outPng]
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CDP = Number(process.argv[2] || 9334);
const URL_ = process.argv[3] || 'https://www.gov.cn/';
const OUT = process.argv[4] || path.join(__dirname, '..', '..', 'shu-win.png');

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

(async () => {
  const targets = await list(CDP);
  const t = targets.find((x) => (x.url || '').includes('index.html'));
  if (!t) throw new Error('壳页面没起来');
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
      waiters.get(m.id)(m);
      waiters.delete(m.id);
    }
  };
  const send = (method, params) =>
    new Promise((res) => {
      const mid = ++id;
      waiters.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
    });
  const ev = (expression) =>
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then(
      (r) => (r.result && r.result.result ? r.result.result.value : undefined),
    );

  const t0 = Date.now();
  await ev(`addTab(${JSON.stringify(URL_)}, 'speed')`);
  let ok = false;
  for (let i = 0; i < 100; i += 1) {
    await sleep(150);
    const txt = await ev(
      `(async()=>{const t=state.tabs.find(x=>x.url===${JSON.stringify(URL_)});if(!t||!t.view)return '';try{return await t.view.executeJavaScript('document.body?document.body.innerText.slice(0,40):""')}catch(e){return ''}})()`,
    );
    if (txt && txt.trim().length > 8) {
      ok = true;
      console.log('真机渲染出内容', Date.now() - t0 + 'ms', JSON.stringify(String(txt).replace(/\s+/g, ' ')));
      break;
    }
  }
  if (!ok) console.log('没等到内容');

  await sleep(1200);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const data = shot.result && shot.result.data;
  if (data) {
    fs.writeFileSync(OUT, Buffer.from(data, 'base64'));
    console.log('截图', OUT, fs.statSync(OUT).size);
  } else {
    console.log('截图失败', JSON.stringify(shot).slice(0, 200));
  }
  const met = await ev('window.shu.metrics()');
  console.log('指标', JSON.stringify(met));
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});