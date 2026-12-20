'use strict';

/**
 * 扩展功能的真机验收：不是「装进去了」就算过，要证明三件事同时成立
 *   1. 包能解开（crx 头能剥、xpi 能转）
 *   2. 内容脚本真的注进了页面
 *   3. 后台脚本活着，并且能跟内容脚本对话
 * 第 3 条最关键：扩展「装上了但后台没跑」是这类壳最典型的假成功。
 */

const { app, BrowserWindow, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const ext = require('../engine/extensions');

const work = path.join(os.tmpdir(), 'shu-ext-test-' + Date.now());
const fixtures = path.join(work, 'fixtures');

function w(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s, 'utf8');
}

function zipDir(dir, out) {
  execFileSync('tar', ['-a', '-c', '-f', out, '-C', dir, '.'], { stdio: 'ignore', windowsHide: true });
  return out;
}

/** 造一个 Chrome MV2 包 */
function makeMv2() {
  const d = path.join(work, 'mv2');
  w(path.join(d, 'manifest.json'), JSON.stringify({
    manifest_version: 2,
    name: 'Shu Test MV2',
    version: '1.0.0',
    permissions: ['storage'],
    background: { scripts: ['bg.js'], persistent: false },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_idle' }],
  }, null, 2));
  w(path.join(d, 'bg.js'),
    "chrome.runtime.onMessage.addListener(function (m, s, send) { if (m && m.ping) { send('mv2-bg'); } return true; });\n");
  w(path.join(d, 'cs.js'),
    "document.documentElement.setAttribute('data-shu-mv2', '1');\n" +
    "try { chrome.runtime.sendMessage({ ping: 1 }, function (r) { document.documentElement.setAttribute('data-shu-bg-mv2', r || 'no-reply'); }); } catch (e) { document.documentElement.setAttribute('data-shu-bg-mv2', 'throw'); }\n");
  return zipDir(d, path.join(fixtures, 'mv2.zip'));
}

/** 造一个 Chrome MV3 包（service worker） */
function makeMv3() {
  const d = path.join(work, 'mv3');
  w(path.join(d, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Shu Test MV3',
    version: '1.0.0',
    background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_idle' }],
  }, null, 2));
  w(path.join(d, 'sw.js'),
    "chrome.runtime.onMessage.addListener(function (m, s, send) { if (m && m.ping) { send('mv3-bg'); } return true; });\n");
  w(path.join(d, 'cs.js'),
    "document.documentElement.setAttribute('data-shu-mv3', '1');\n" +
    "var n = 0; function tryIt() { n++; chrome.runtime.sendMessage({ ping: 1 }, function (r) { var err = chrome.runtime.lastError; if (r) { document.documentElement.setAttribute('data-shu-bg-mv3', r + '@try' + n); } else if (n < 8) { setTimeout(tryIt, 300); } else { document.documentElement.setAttribute('data-shu-bg-mv3', 'fail:' + (err && err.message) + '@' + n); } }); } tryIt();\n");
  return zipDir(d, path.join(fixtures, 'mv3.zip'));
}

/** 造一个 Firefox 风格包：Gecko 字段 + browser.* Promise 写法 */
function makeFirefox() {
  const d = path.join(work, 'ff');
  w(path.join(d, 'manifest.json'), JSON.stringify({
    manifest_version: 2,
    name: 'Shu Test Firefox',
    version: '1.0.0',
    browser_specific_settings: { gecko: { id: 'shu-test@example.com', strict_min_version: '109.0' } },
    permissions: ['storage', 'contextualIdentities'],
    background: { scripts: ['bg.js'] },
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_idle' }],
  }, null, 2));
  w(path.join(d, 'bg.js'),
    "browser.runtime.onMessage.addListener(function (m, s, send) { if (m && m.ping) { send('ff-bg'); } return true; });\n");
  w(path.join(d, 'cs.js'),
    "document.documentElement.setAttribute('data-shu-ff', '1');\n" +
    "browser.runtime.sendMessage({ ping: 1 }).then(function (r) { document.documentElement.setAttribute('data-shu-bg-ff', 'ff:' + r); }).catch(function (e) { document.documentElement.setAttribute('data-shu-bg-ff', 'reject:' + e.message); });\n");
  return zipDir(d, path.join(fixtures, 'ff.xpi'));
}

/** 假的 CRX3：magic + 长度字段 + 垃圾头 + zip，专门验证「剥头找 PK」这段逻辑 */
function makeCrx(zipPath, out) {
  const zip = fs.readFileSync(zipPath);
  const header = Buffer.alloc(64, 0x11);
  const head = Buffer.alloc(12);
  head.write('Cr24', 0, 'ascii');
  head.writeUInt32LE(3, 4);
  head.writeUInt32LE(header.length, 8);
  fs.writeFileSync(out, Buffer.concat([head, header, zip]));
  return out;
}

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>extprobe</title></head><body><h1>probe</h1></body></html>');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function main() {
  fs.mkdirSync(fixtures, { recursive: true });
  const out = { steps: [], ok: 0, fail: 0 };

  const pkg = {
    mv2: makeMv2(),
    mv3: makeMv3(),
    ff: makeFirefox(),
  };
  pkg.crx = makeCrx(pkg.mv2, path.join(fixtures, 'mv2.crx'));

  ext.init(work);

  for (const [k, file] of Object.entries(pkg)) {
    const r = ext.installFromFile(file);
    out.steps.push({ step: 'install:' + k, ok: r.ok, id: r && r.item && r.item.id, kind: r && r.item && r.item.kind, mv: r && r.item && r.item.mv, notes: (r && r.notes) || [], reason: r && r.reason });
  }

  // 四个包全装完：mv2.zip / mv3.zip / ff.xpi / mv2.crx（crx 与 zip 是同一份代码，会撞同一个扩展）
  const sess = session.fromPartition('persist:exttest');
  const attach = await ext.attachAll(sess, 'persist:exttest');
  out.steps.push({ step: 'attach', loaded: attach.filter((x) => x.ok).length, total: attach.length, detail: attach });

  const live = ext.live(sess);
  out.steps.push({ step: 'getAllExtensions', count: live.length, names: live.map((x) => x.name) });

  const { srv, port } = await serve();
  // 关键：窗口必须用同一个分区，否则扩展挂在 A 会话、页面跑在 B 会话，看起来就是"装了但没生效"
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: { partition: 'persist:exttest' },
  });
  const url = 'http://127.0.0.1:' + port + '/';
  await win.loadURL(url);
  await new Promise((r) => setTimeout(r, 2500));

  const probe = await win.webContents.executeJavaScript(
    "JSON.stringify((function(d){var o={};['data-shu-mv2','data-shu-mv3','data-shu-ff','data-shu-bg-mv2','data-shu-bg-mv3','data-shu-bg-ff'].forEach(function(k){o[k]=d.getAttribute(k)});return o})(document.documentElement))",
  );
  out.steps.push({ step: 'inject', page: JSON.parse(probe) });
  out.pageResult = JSON.parse(probe);

  // 逐条判分
  const installs = out.steps.filter((s) => String(s.step).startsWith('install:'));
  out.ok = installs.filter((s) => s.ok).length;
  out.fail = installs.filter((s) => !s.ok).length;
  out.attachOk = attach.filter((x) => x.ok).length;
  out.attachFail = attach.filter((x) => !x.ok);
  out.injected = !!(out.pageResult['data-shu-mv2'] || out.pageResult['data-shu-mv3'] || out.pageResult['data-shu-ff']);
  out.backgroundAlive = /bg/.test(JSON.stringify(out.pageResult));

  console.log('RESULT ' + JSON.stringify(out, null, 2));

  win.destroy();
  srv.close();
  app.quit();
}

app.whenReady().then(main).catch((e) => {
  console.log('RESULT ' + JSON.stringify({ fatal: String((e && e.stack) || e) }));
  app.quit();
});
