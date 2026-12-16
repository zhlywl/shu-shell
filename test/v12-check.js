'use strict';

/**
 * v1.2 验收：收藏栏、下载条、诱导弹窗清理。
 *   SHU_DL_DIR=/tmp/shudl node test/v12-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const DL_DIR = process.env.SHU_DL_DIR || '/tmp/shudl';
const DL_PAGE = `http://127.0.0.1:${SLOW}/dl.html`;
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
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then((r) =>
      r.result && r.result.result ? r.result.result.value : undefined,
    );

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  };

  await ev("(async()=>{await patchCfg({downloads:true,downloadGuard:true,adblock:true});return 1})()");
  await ev(`addTab(${JSON.stringify(DL_PAGE)}, 'speed')`);
  await sleep(3500);

  // 1. 诱导按钮被藏 + 原位换成普通下载
  const guard = await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('/dl.html'));if(!t||!t.view)return '{}';try{return await t.view.executeJavaScript("JSON.stringify({fake:getComputedStyle(document.getElementById('fake')).display,fake2:getComputedStyle(document.getElementById('fake2')).display,injected:document.querySelectorAll('[data-shu-dl]').length,href:(document.querySelector('[data-shu-dl]')||{}).href||''})")}catch(e){return 'ERR '+e.message}})()`,
  );
  const g = JSON.parse(typeof guard === 'string' && guard.startsWith('{') ? guard : '{}');
  check('高速下载按钮被藏', g.fake === 'none', 'display=' + g.fake);
  check('极速下载按钮被藏', g.fake2 === 'none', 'display=' + g.fake2);
  check('原位给普通下载', g.injected >= 1 && /file\.pdf/.test(g.href || ''), 'injected=' + g.injected + ' href=' + g.href);

  // 2. 真点下载 → 内置下载条接管，落盘
  await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('/dl.html'));await t.view.executeJavaScript("(document.querySelector('[data-shu-dl]')||document.getElementById('real')).click()");return 1})()`,
  );
  let done = false;
  for (let i = 0; i < 60; i += 1) {
    await sleep(250);
    const st = await ev("(document.getElementById('dlbar').hidden?'':document.getElementById('dlbar').textContent)");
    if (st && st.includes('已完成')) {
      done = true;
      break;
    }
  }
  const files = fs.existsSync(DL_DIR) ? fs.readdirSync(DL_DIR) : [];
  check('内置下载条接到任务', done, 'bar 显示完成=' + done);
  check('文件落到下载目录', files.some((f) => f.endsWith('.pdf')), JSON.stringify(files));

  // 3. 收藏栏
  await ev(
    "(async()=>{const t=state.tabs.find(x=>x.url.includes('/dl.html'));activate(t.id);addBookmark();return 1})()",
  );
  await sleep(500);
  const chips = await ev("[...document.querySelectorAll('#bmbar .bm .t')].map(e=>e.textContent).join('|')");
  check('收藏当前页', /dl\.html|dl page/.test(chips), chips);

  const saved = await ev('window.shu.getSettings()');
  check('收藏已落盘', Array.isArray(saved.bookmarks) && saved.bookmarks.length >= 1, JSON.stringify(saved.bookmarks));

  await ev(
    "(async()=>{const b=state.cfg.bookmarks[0];await patchCfg({bookmarks:state.cfg.bookmarks.filter(x=>x.url!==b.url)});return 1})()",
  );
  await sleep(300);
  const after = await ev("[...document.querySelectorAll('#bmbar .bm')].length");
  check('可删除收藏', after === 0, 'chips=' + after);

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n结果 ${pass}/${results.length}`);
  ws.close();
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});