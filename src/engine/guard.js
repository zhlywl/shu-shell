'use strict';

/**
 * 下载诱导清理：不少站的「高速下载」其实是下自家下载器（装完带一堆东西），
 * 真正的直链藏在旁边或者干脆在 onclick 里。
 *
 * 这里只做两件事，都保守：
 *   1. 把文案像下载器按钮的元素藏起来（高速/极速/安全/官方 下载 这类措辞）
 *   2. 如果能从它身上找到真实直链，就在原位放一个「普通下载」小按钮
 *
 * 判断不出来的绝不乱藏——误藏一个真按钮，比漏掉一个诱导按钮更糟。
 */

const GUARD_SCRIPT = `
(function () {
  if (window.__shuGuard) return 'already';
  window.__shuGuard = true;

  var HIT = /(高速|极速|安全|官方|绿色|无广告|免费)?下载(器)?$|下载(器|客户端)$/;
  var BAD = /(高速下载|极速下载|安全下载|官方下载|下载器|客户端下载|一键安装|安装包下载)/;

  function realUrl(el) {
    var a = el.closest ? el.closest('a[href]') : null;
    if (a) {
      var h = a.getAttribute('href') || '';
      if (/^https?:/i.test(h) && !/\\.(exe|dmg|msi|apk)(\\?|$)/i.test(h)) return h;
      if (/^https?:/i.test(h) && /\\.(zip|rar|7z|pdf|docx?|xlsx?|mp4|mp3|torrent)(\\?|$)/i.test(h)) return h;
    }
    var oc = el.getAttribute && (el.getAttribute('onclick') || '');
    var m = oc.match(/https?:\\/\\/[^'"\\s)]+/);
    if (m) return m[0];
    var d = el.getAttribute && (el.getAttribute('data-url') || el.getAttribute('data-href'));
    if (d && /^https?:/i.test(d)) return d;
    return '';
  }

  function mark(el, url) {
    if (!el || el.__shuMarked) return;
    el.__shuMarked = true;
    el.style.setProperty('display', 'none', 'important');
    if (!url) return;
    var btn = document.createElement('a');
    btn.href = url;
    btn.textContent = '普通下载';
    btn.setAttribute('data-shu-dl', '1');
    btn.style.cssText =
      'display:inline-block;margin:2px 6px;padding:3px 10px;border-radius:6px;' +
      'background:#1f6f43;color:#fff;font:12px/1.6 system-ui;text-decoration:none;';
    el.parentNode && el.parentNode.insertBefore(btn, el.nextSibling);
  }

  function scan(root) {
    var nodes = (root || document).querySelectorAll('a,button,[role="button"],div,span');
    var n = 0;
    for (var i = 0; i < nodes.length && i < 4000; i++) {
      var el = nodes[i];
      if (el.__shuMarked) continue;
      var txt = (el.innerText || el.textContent || '').trim();
      if (!txt || txt.length > 12) continue;
      if (!BAD.test(txt) && !HIT.test(txt)) continue;
      // 只处理「像按钮」的：有背景、有边框、或本身就是 a/button
      var tag = el.tagName.toLowerCase();
      var cs = getComputedStyle(el);
      var looksBtn =
        tag === 'a' || tag === 'button' ||
        el.getAttribute('role') === 'button' ||
        (cs.cursor === 'pointer' && cs.display !== 'inline');
      if (!looksBtn) continue;
      if (/^(高速下载|极速下载|安全下载|官方下载|下载器|客户端下载|一键安装)$/.test(txt) === false && !BAD.test(txt)) continue;
      mark(el, realUrl(el));
      n += 1;
    }
    return n;
  }

  scan(document);
  var mo = new MutationObserver(function () { scan(document); });
  try { mo.observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
  setTimeout(function () { try { mo.disconnect(); } catch (e) {} }, 15000);
  return 'ok';
})();
`;

module.exports = { GUARD_SCRIPT };