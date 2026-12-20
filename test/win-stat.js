'use strict';

/** 只读一次壳状态：node test/win-stat.js [cdpPort] */
const http = require('node:http');

const CDP = Number(process.argv[2] || 9335);

http.get({ host: '127.0.0.1', port: CDP, path: '/json/list' }, (r) => {
  let b = '';
  r.on('data', (c) => (b += c));
  r.on('end', () => {
    const t = JSON.parse(b).find((x) => (x.url || '').includes('index.html'));
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression: `JSON.stringify({
              ver: (document.querySelector('.sub') || {}).textContent || '?',
              tabs: typeof state === 'object' ? state.tabs.length : -1,
              bridge: typeof window.shu === 'object',
              title: document.title,
              settingsKeys: typeof state === 'object' && state.cfg ? Object.keys(state.cfg).length : -1
            })`,
            returnByValue: true,
          },
        }),
      );
    ws.onmessage = (e) => {
      console.log(e.data.slice(0, 500));
      process.exit(0);
    };
    setTimeout(() => {
      console.log('hang');
      process.exit(1);
    }, 10000);
  });
});