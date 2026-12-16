'use strict';

/**
 * 探针回归：真实加载本地 fixture，检查评分模型是否「该高的高、该低低」。
 * 运行：xvfb-run -a ./node_modules/electron/dist/electron scripts/smoke.js --no-sandbox
 */

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

app.disableHardwareAcceleration();

const { probeUrl, PASS_LINE } = require('../engine/probe');

const CASES = [
  { file: 'modern.html', min: 65, note: '正常长文页' },
  { file: 'login.html', min: 40, note: '稀疏表单页' },
  { file: 'blank.html', max: 25, note: '只剩白屏' },
  { file: 'ie-notice.html', max: 45, note: 'IE 版本告示页' },
  { file: 'mojibake.html', max: 30, note: 'GBK 当 UTF-8 的乱码页' },
  { file: 'broken.html', max: 55, note: '断图 + 横向溢出' },
];

const OUT = path.join(__dirname, '..', 'test', 'smoke-report.txt');
const lines = [];
const say = (m) => {
  lines.push(m);
  console.log(m);
};

app.whenReady().then(async () => {
  let ok = 0;

  for (let i = 0; i < CASES.length; i += 1) {
    const c = CASES[i];
    const url = 'file://' + path.join(__dirname, '..', 'test', 'fixtures', c.file);
    // 复用同一个探测剖面，模拟真实运行时的长驻探测窗口
    const r = await probeUrl(url, { id: 'smoke', ua: null });
    const hit = c.min !== undefined ? r.score >= c.min : r.score <= c.max;
    if (hit) ok += 1;
    const bound = c.min !== undefined ? '≥' + c.min : '≤' + c.max;
    const vetoes = (r.signals || [])
      .filter((s) => s.kind === 'veto')
      .map((s) => s.label + '×' + s.factor)
      .join(' ');
    say(
      [
        c.file.padEnd(16),
        ('需' + bound).padEnd(8),
        String(r.score).padStart(3) + ' 分',
        'base ' + String(r.base).padStart(3),
        '×' + String(r.mult).padEnd(5),
        hit ? 'PASS' : 'MISS',
        vetoes || '无否决',
      ].join('  '),
    );
    fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
  }

  say('');
  say('通过线 ' + PASS_LINE + '　区间命中 ' + ok + '/' + CASES.length);
  fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
  app.exit(ok === CASES.length ? 0 : 1);
});