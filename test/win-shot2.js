'use strict';

/** 用 fromSurface:false 截图，窗口被遮挡时也能出图。node test/win-shot2.js [cdp] [url] [out] */
const http = require('node:http');
const fs = require('node:fs');

const CDP = Number(process.argv[2] || 9336);
const URL_ = process.argv[3];
const OUT = process.argv[4];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

http.get({ host: '127.0.0.1', port: CDP, path: '/json/list' }, (r) => {
  let b = '';
  r.on('data', (c) => (b += c));
  r.on('end', async () => {
    const t = JSON.parse(b).find((x) => (x.url || '').includes('index.html'));
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    let id = 0;
    const w = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && w.has(m.id)) {
        w.get(m.id)(m);
        w.delete(m.id);
      }
    };
    const send = (method, params) =>
      new Promise((res) => {
        const mid = ++id;
        w.set(mid, res);
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
      });
    const ev = (expression) =>
      send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });

    await new Promise((res) => {
      ws.onopen = res;
    });
    if (URL_) {
      await ev(`addTab(${JSON.stringify(URL_)}, 'speed')`);
      await sleep(2500);
    }
    const s = await send('Page.captureScreenshot', { format: 'png', fromSurface: false });
    if (!s.result || !s.result.data) {
      console.log('fail', JSON.stringify(s).slice(0, 200));
      process.exit(1);
    }
    fs.writeFileSync(OUT, Buffer.from(s.result.data, 'base64'));
    console.log('图', OUT, fs.statSync(OUT).size);
    process.exit(0);
  });
});