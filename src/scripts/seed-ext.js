'use strict';

/**
 * 往「真」配置目录里种一个 MV3 扩展，用来在完整壳里验证注入。
 * 只碰文件，不建窗口：跑完就退出，随后启动主程序即可看到效果。
 *   electron scripts/seed-ext.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const extensions = require('../engine/extensions');

const USER_DATA = path.join(process.env.APPDATA, 'shu-shell');
const work = path.join(os.tmpdir(), 'shu-seed-' + Date.now());
const zip = path.join(os.tmpdir(), 'shu-seed-mv3.zip');

fs.mkdirSync(work, { recursive: true });

fs.writeFileSync(
  path.join(work, 'manifest.json'),
  JSON.stringify(
    {
      manifest_version: 3,
      name: '页内标尺',
      version: '1.0.0',
      description: '验证用：往文档上打标记，并回问后台',
      permissions: ['storage'],
      background: { service_worker: 'sw.js' },
      content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_idle' }],
    },
    null,
    2,
  ),
);

fs.writeFileSync(
  path.join(work, 'sw.js'),
  "chrome.runtime.onMessage.addListener(function (m, s, send) { if (m && m.ping) { send('seed-bg'); } return true; });\n",
);

fs.writeFileSync(
  path.join(work, 'cs.js'),
  "document.documentElement.setAttribute('data-shu-seed', '1');\n" +
    'var n = 0; function t() { n++; chrome.runtime.sendMessage({ ping: 1 }, function (r) { if (r) { document.documentElement.setAttribute(\'data-shu-seed-bg\', r); } else if (n < 6) { setTimeout(t, 300); } }); } t();\n',
);

try {
  fs.unlinkSync(zip);
} catch {
  /* 没有就算了 */
}

const t = spawnSync('tar.exe', ['-a', '-c', '-f', zip, '-C', work, '.'], { windowsHide: true });
if (t.status !== 0) {
  console.log('ZIPFAIL', String(t.stderr || ''));
  process.exit(1);
}

extensions.init(USER_DATA);
const res = extensions.installFromFile(zip);
console.log('SEED', JSON.stringify(res));
console.log('CATALOG', JSON.stringify(extensions.list()));
require('electron').app.quit();
