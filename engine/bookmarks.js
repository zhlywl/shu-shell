'use strict';

/**
 * 书签导入导出。
 *
 * 只做 Netscape Bookmark File 这一种格式——Chrome、Edge、Firefox、搜狗、QQ、360
 * 导出来的都是它，一份解析器能吃六家，不用为每家写适配。
 */

function unescapeHtml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 从任意一家导出的 HTML 里抽出 { title, url } */
function parseHtml(text) {
  const out = [];
  const src = String(text || '');
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(src)) && out.length < 5000) {
    let url = m[1].trim();
    if (/^javascript:/i.test(url) || /^place:/i.test(url)) continue;
    if (!/^(https?|ftp|file):\/\//i.test(url)) continue;
    const title = unescapeHtml(m[2].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    out.push({ title: (title || url).slice(0, 60), url });
  }
  return out;
}

/** 导出成别家也能吃的格式 */
function toHtml(list, name) {
  const rows = (list || [])
    .map((b) => '    <DT><A HREF="' + escapeHtml(b.url) + '">' + escapeHtml(b.title || b.url) + '</A>')
    .join('\n');
  return (
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n' +
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n' +
    '<TITLE>Bookmarks</TITLE>\n' +
    '<H1>Bookmarks</H1>\n' +
    '<DL><p>\n' +
    '    <DT><H3>' +
    escapeHtml(name || '枢浏览器书签') +
    '</H3>\n' +
    '    <DL><p>\n' +
    rows +
    '\n    </DL><p>\n' +
    '</DL><p>\n'
  );
}

module.exports = { parseHtml, toHtml };
