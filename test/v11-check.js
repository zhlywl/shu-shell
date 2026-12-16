'use strict';

/**
 * v1.1 四件事一起验：剖面按钮、启动页多开、外观自定义、广告拦截。
 *   node test/v11-check.js [cdpPort] [slowPort]
 */

const http = require('node:http');

const CDP = Number(process.argv[2] || 9333);
const SLOW = Number(process.argv[3] || 28124);
const AD_PAGE = `http://127.0.0.1:${SLOW}/ad.html`;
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

  // 1. 剖面按钮：点「兼容核」那个按钮
  await ev("(openSettings(), $('settings').hidden = true)");
  await ev(`addTab('http://127.0.0.1:${SLOW}/page.html', 'speed')`);
  await sleep(2500);
  const clicked = await ev(
    "(()=>{const b=[...document.querySelectorAll('.stop')].find(x=>x.dataset.mode==='compat');if(!b)return 'no btn';b.click();return 'clicked'})()",
  );
  await sleep(3000);
  const modeNow = await ev('(activeTab()||{}).mode');
  const onCls = await ev("(()=>{const b=[...document.querySelectorAll('.stop')].find(x=>x.dataset.mode==='compat');return b?b.className:''})()");
  check('剖面按钮可切换', clicked === 'clicked' && modeNow === 'compat', 'mode=' + modeNow + ' cls=' + onCls);

  // 2. 外观：改强调色 + Logo，壳和起始页都要跟着变
  await ev(
    "(async()=>{await patchCfg({branding:{preset:'ink',logo:'启',accent:'#2f5d8a',bg:'#eef1f3',ink:'#14181c'}});applyBranding(state.cfg.branding);return 1})()",
  );
  await sleep(400);
  const cssVar = await ev("getComputedStyle(document.documentElement).getPropertyValue('--brass').trim()");
  const title = await ev('document.title');
  check('外观即时生效', cssVar === '#2f5d8a' && title === '启', '--brass=' + cssVar + ' title=' + title);

  await ev(`addTab(startUrl(), 'speed')`);
  await sleep(1500);
  const startLogo = await ev(
    `(async()=>{const t=state.tabs[state.tabs.length-1];if(!t||!t.view)return '';try{return await t.view.executeJavaScript("document.getElementById('logo').textContent")}catch(e){return ''}})()`,
  );
  check('起始页也换了 Logo', startLogo === '启', 'logo=' + startLogo);

  // 3. 广告拦截
  await ev(
    "(async()=>{await patchCfg({adblock:true});await window.shu.adReset();return 1})()",
  );
  await ev(`addTab(${JSON.stringify(AD_PAGE)}, 'speed')`);
  await sleep(2500);
  const adLoaded = await ev(
    `(async()=>{const t=state.tabs.find(x=>x.url.includes('/ad.html'));if(!t||!t.view)return 'no view';try{return await t.view.executeJavaScript('String(!!window.__adLoaded)')}catch(e){return 'ERR'}})()`,
  );
  const adStat = await ev('window.shu.adStat()');
  check('广告脚本被拦', adLoaded === 'false', 'adLoaded=' + adLoaded + ' blocked=' + adStat.blocked);

  // 4. 启动页多开：写完重启由外面验，这里只验配置能存
  await ev(
    "(async()=>{await patchCfg({startPages:['https://example.com/','https://example.org/']});return 1})()",
  );
  const saved = await ev('window.shu.getSettings()');
  check('启动页配置可存', Array.isArray(saved.startPages) && saved.startPages.length === 2, JSON.stringify(saved.startPages));

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n结果 ${pass}/${results.length}`);
  ws.close();
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});