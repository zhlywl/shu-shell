'use strict';
// 匹配成本微基准：老路径（解析 URL + 域名表 + 路径正则 + 订阅）对比媒体快通道（一条正则）
const adblock = require('../engine/adblock');

const SEG = [];
for (let i = 0; i < 500; i += 1) SEG.push('https://v.cdn.example.com/hls/1080p/seg-' + i + '.ts?token=abc' + i);

function bench(name, n, fn) {
  fn(); // 预热
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i += 1) fn(i);
  const t1 = process.hrtime.bigint();
  const us = Number(t1 - t0) / 1000 / n;
  console.log(name, us.toFixed(3) + ' µs/次', '| 一万次 ' + ((us * 10000) / 1000).toFixed(1) + ' ms');
  return us;
}

const oldWay = bench('老路径 detail()', 200000, (i) => adblock.detail(SEG[i % SEG.length]));
const fastWay = bench('新路径 媒体正则', 200000, (i) => /\.(ts|m4s|m4v|mp4|webm|mp3|m4a|aac|ogg|flv|m3u8|mpd)(\?|#|$)/i.test(SEG[i % SEG.length]));

console.log('\n倍率 ' + (oldWay / fastWay).toFixed(1) + '×');
const perPage = 600; // 一集 1080p 大约这么多分片
console.log('单集 ' + perPage + ' 个分片：老路径 ' + ((oldWay * perPage) / 1000).toFixed(2) + ' ms，新路径 ' + ((fastWay * perPage) / 1000).toFixed(3) + ' ms');
