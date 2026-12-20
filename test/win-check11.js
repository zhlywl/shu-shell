'use strict';

/** Windows 打包版的四项自检：剖面按钮、工具箱、广告规则、品牌。node test/win-check11.js [port] */
const http = require('node:http');
const CDP = Number(process.argv[2] || 9340);

http.get({ host: '127.0.0.1', port: CDP, path: '/json/list' }, (r) => {
  let b = '';
  r.on('data', (c) => (b += c));
  r.on('end', () => {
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
      send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then((x) =>
        x.result && x.result.result ? x.result.result.value : undefined,
      );

    ws.onopen = async () => {
      const out = {};
      out.profileButtons = await ev("document.querySelectorAll('.stop').length");
      out.toolbox = await ev("!!document.getElementById('tools')");
      out.adRule = await ev("window.shu.adTest('https://doubleclick.net/x.js')");
      out.adRuleSafe = await ev("window.shu.adTest('https://www.example.com/main.css')");
      out.branding = await ev("getComputedStyle(document.documentElement).getPropertyValue('--brass').trim()");
      out.keys = await ev('Object.keys(state.cfg).length');
      console.log(JSON.stringify(out));
      const ok =
        out.profileButtons === 4 &&
        out.toolbox === true &&
        out.adRule === true &&
        out.adRuleSafe === false &&
        out.keys >= 18;
      console.log(ok ? 'PASS 打包版自检' : 'FAIL 打包版自检');
      process.exit(ok ? 0 : 1);
    };
  });
});