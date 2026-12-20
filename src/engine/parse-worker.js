'use strict';
// 规则解析放在 worker 里跑：2MB 网表在主线程解析要几百毫秒，期间界面点不动
const { parentPort, workerData } = require('node:worker_threads');
const { parse } = require('./adbsub');

function run(text) {
  try {
    parentPort.postMessage({ ok: true, result: parse(text) });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err.message });
  }
}

if (workerData && typeof workerData.text === 'string') run(workerData.text);
parentPort.on('message', (m) => {
  if (m && typeof m.text === 'string') run(m.text);
});
