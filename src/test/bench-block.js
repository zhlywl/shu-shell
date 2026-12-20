'use strict';
// 主线程停顿对比：同步解析 vs worker 解析（解析期间事件循环的最大空档）
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { parse } = require('../engine/adbsub');

const file = process.argv[2];
const text = file && fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8')
  : Array.from({ length: 60000 }, (_, i) => (i % 3 === 0 ? '||h' + i + '.ad-example.com^' : i % 3 === 1 ? '/banner/x' + i + '/' : '##.ad-' + i)).join('\n');

console.log('样本 ' + (text.length / 1048576).toFixed(2) + ' MB / ' + text.split('\n').length + ' 行');

function measure(label, fn) {
  let last = process.hrtime.bigint();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = process.hrtime.bigint();
    const gap = Number(now - last) / 1e6;
    if (gap > maxGap) maxGap = gap;
    last = now;
  }, 5);
  const t0 = process.hrtime.bigint();
  return Promise.resolve(fn())
    .then(async (r) => {
      // 等一个宏任务，让计时器真的跑一次，否则量到的是 0
      await new Promise((res) => setTimeout(res, 40));
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      clearInterval(timer);
      console.log(label + '：耗时 ' + ms.toFixed(0) + ' ms，主线程最大停顿 ' + maxGap.toFixed(0) + ' ms');
      return { ms, maxGap, r };
    });
}

(async () => {
  await measure('同步解析', () => parse(text));
  await measure('worker 解析', () => new Promise((res, rej) => {
    const w = new Worker(path.join(__dirname, '..', 'engine', 'parse-worker.js'), { workerData: { text } });
    w.once('message', (m) => { w.terminate(); m.ok ? res(m.result) : rej(new Error(m.error)); });
    w.once('error', rej);
  }));
})();
