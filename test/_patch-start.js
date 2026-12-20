'use strict';

/** 一次性补丁：起始页带了查询参数后，`=== START_URL` 失效，换成前缀判断。跑完即删。 */
const fs = require('node:fs');
const p = require('node:path').join(__dirname, '..', 'renderer', 'app.js');
let s = fs.readFileSync(p, 'utf8');

if (!s.includes('function isStart(')) {
  s = s.replace(
    "const START_URL = START_BASE;",
    "const START_URL = START_BASE;\n\n/** 起始页会被加上 ?logo=… 参数，判等会失效，只认前缀 */\nfunction isStart(url) {\n  return String(url || '').startsWith(START_BASE);\n}",
  );
}

const pairs = [
  ["url === START_URL ? NS_START", "isStart(url) ? NS_START"],
  ["tab.url === START_URL ? '—'", "isStart(tab.url) ? '—'"],
  ["if (!url || url === START_URL) return;", "if (!url || isStart(url)) return;"],
  ["if (tab.url === START_URL || !/^https?:/i.test(tab.url)) return;", "if (isStart(tab.url) || !/^https?:/i.test(tab.url)) return;"],
  ["tab.url && tab.url !== START_URL ? [tab.url] : []", "tab.url && !isStart(tab.url) ? [tab.url] : []"],
  ["if (tab.url && tab.url !== START_URL) tab.back.push(tab.url);", "if (tab.url && !isStart(tab.url)) tab.back.push(tab.url);"],
  ["if (!tab || tab.url === START_URL) return;", "if (!tab || isStart(tab.url)) return;"],
];

let n = 0;
for (const [a, b] of pairs) {
  if (s.includes(a)) {
    s = s.split(a).join(b);
    n += 1;
  }
}
fs.writeFileSync(p, s);
console.log('patched', n, 'sites; isStart:', s.includes('function isStart('));