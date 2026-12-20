'use strict';

/** 只拍设置面板：node test/win-set.js [cdpPort] [outPng] */
const http = require('node:http');
const fs = require('node:fs');

const CDP = Number(process.argv[2] || 9334);
const OUT = process.argv[3];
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
      send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then(
        (x) => (x.result && x.result.result ? x.result.result.value : undefined),
      );
    await new Promise((res) => {
      ws.onopen = res;
    });

    console.log('openSettings', await ev("(openSettings(), 'ok')"));
    await sleep(800);
    console.log('scroll', await ev("($('settings').scrollTop = $('settings').scrollHeight, $('settings').scrollTop)"));
    await sleep(600);
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(OUT, Buffer.from(s.result.data, 'base64'));
    console.log('图', OUT, fs.statSync(OUT).size);
    ws.close();
    process.exit(0);
  });
});