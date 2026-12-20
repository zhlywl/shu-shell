'use strict';

/**
 * 给 Windows 真机留两张图：设置面板（含本版新增项）、多标签。
 *   node test/win-ui.js [cdpPort] [outDir]
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CDP = Number(process.argv[2] || 9334);
const OUTDIR = process.argv[3] || path.join(__dirname, '..', '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const send = (method, params) =>
    new Promise((res) => {
      const mid = ++id;
      w.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
    });
  const ev = (expression) =>
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then(
      (r) => (r.result && r.result.result ? r.result.result.value : undefined),
    );
  const shot = async (name) => {
    await sleep(500);
    const s = await send('Page.captureScreenshot', { format: 'png' });
    const f = path.join(OUTDIR, name);
    fs.writeFileSync(f, Buffer.from(s.result.data, 'base64'));
    console.log('图', f, fs.statSync(f).size);
  };

  // 一张：设置面板
  await ev('openSettings()');
  await sleep(700);
  await ev("$('settings').scrollTop = $('settings').scrollHeight");
  await shot('shu-win-设置-v09.png');

  // 二张：6 个标签同开（用中性页面，不涉任何具体站点内容）
  await ev("$('settingsClose').click()");
  for (let i = 0; i < 5; i += 1) {
    await ev(`addTab('https://example.com/?t=${i}', 'speed')`);
    await sleep(700);
  }
  await sleep(1200);
  await ev("$('ruler').scrollIntoView()");
  await shot('shu-win-多标签-v09.png');

  const met = await ev('window.shu.metrics()');
  console.log('指标', JSON.stringify(met));
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});