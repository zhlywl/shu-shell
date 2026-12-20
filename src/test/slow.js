'use strict';

/**
 * 本地慢源：每条响应固定延时，用来量「缓存有没有真的省掉那次往返」。
 *   /strong  → Cache-Control: max-age=3600
 *   其它路径 → no-cache + ETag（最坏情况：服务器每次都要求协商）
 * 页面里带 hits=N，服务端每被打一次 +1，用来证明「回访确实没打服务器」。
 *
 *   node test/slow.js [port] [delayMs]
 */

const http = require('node:http');

const port = Number(process.argv[2] || 28124);
const delay = Number(process.argv[3] || 400);
const hits = Object.create(null);

http
  .createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
    setTimeout(() => {
      // 页面：一张 HTML + 一个 CSS + 一个 JS，用来量「子资源也要不要付往返」
      if (p === '/page.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>slow page</title>' +
            '<link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/c.css">' +
            '</head><body><h1>/page.html</h1><p>hits=' +
            hits[p] +
            '</p><script src="/b.js"></script><script>let c=0;setInterval(()=>{for(let i=0;i<2e5;i++)c+=i;document.title="t"+c},50)</script></body></html>',
        );
        return;
      }
      // 图片页：一张 HTML + 一张 40KB 的 PNG，用来量子资源之外图片这一层
      if (p === '/img.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>img page</title></head>' +
            '<body><h1>/img.html</h1><p>hits=' +
            hits[p] +
            '</p><img id="pic" src="/p.png" width="320"></body></html>',
        );
        return;
      }
      if (p === '/links.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>links</title></head><body>' +
            '<h1>/links.html</h1><p>hits=' +
            hits[p] +
            '</p><a id="h" href="/page.html?hovered=1">hover me</a> ' +
            '<a id="d" href="/page.html?control=1">direct</a></body></html>',
        );
        return;
      }
      if (p === '/p.png') {
        const png = Buffer.alloc(40 * 1024);
        png.write('\x89PNG\r\n\x1a\n', 0, 'binary');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
        res.end(png);
        return;
      }
      // 广告位测试页：页内引一个 /ads/track.js，被拦则该脚本不会执行
      if (p === '/ad.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>ad page</title></head>' +
            '<body><h1>/ad.html</h1><p id="state">pending</p>' +
            '<script src="/ads/track.js"></script>' +
            '<script>document.getElementById("state").textContent = window.__adLoaded ? "ad loaded" : "ad blocked or pending";</script>' +
            '</body></html>',
        );
        return;
      }
      // 二级页面测试：target=_blank 与 window.open
      if (p === '/blank.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>blank page</title></head><body>' +
            '<a id="bl" href="/page.html?from=blank" target="_blank">open in new</a> ' +
            '<button id="wo" onclick="window.open(\'/page.html?from=winopen\')">winopen</button>' +
            '</body></html>',
        );
        return;
      }
      // 订阅测试：一份极小的 ABP 规则 + 一个会加载被拦脚本的页面
      if (p === '/subs.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end('! shu test list\n||cdn.adtest.local^\n/adframe/\n##.banner\n@@||ok.adtest.local^\n');
        return;
      }
      if (p === '/subs.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>subs page</title>' +
            '<script src="/adframe/t.js"></script></head><body>subs ok</body></html>',
        );
        return;
      }
      if (p === '/adframe/t.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end('window.__adframeLoaded=1;');
        return;
      }
      // 下载页：一个诱导弹窗式按钮 + 一个真直链
      if (p === '/dl.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><title>dl page</title></head><body>' +
            '<h1>下载页</h1>' +
            '<a id="fake" href="/setup_xiazaiqi.exe" style="display:inline-block;background:#e33;color:#fff;padding:6px 12px">高速下载</a> ' +
            '<div id="fake2" role="button" onclick="location=\'http://127.0.0.1:' + port + '/file.pdf\'" ' +
            'style="display:inline-block;background:#f90;color:#fff;padding:6px 12px;cursor:pointer">极速下载</div> ' +
            '<a id="real" href="/file.pdf">普通下载</a>' +
            '</body></html>',
        );
        return;
      }
      if (p === '/file.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="sample.pdf"',
          'Content-Length': String(300 * 1024),
          'Cache-Control': 'no-cache',
        });
        res.end(Buffer.alloc(300 * 1024, 0x25));
        return;
      }
      if (p === '/ads/track.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end('window.__adLoaded = true;');
        return;
      }
      if (p.endsWith('.css')) {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end('h1{letter-spacing:' + (p.length ? '2' : '0') + 'px}body{font-family:serif}');
        return;
      }
      if (p.endsWith('.js')) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end('document.body.dataset.js="1";');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': p === '/strong' ? 'max-age=3600' : 'no-cache',
        ETag: '"v1"',
      });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>slow' +
          p +
          '</title></head><body><h1>' +
          p +
          '</h1><p>hits=' +
          hits[p] +
          '</p></body></html>',
      );
    }, delay);
  })
  .listen(port, () => console.log('slow source on ' + port + ' delay ' + delay + 'ms'));