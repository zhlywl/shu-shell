pub fn night_toggle_js(on: bool) -> String {
    if on {
        r#"
(function(){
  var id = '__shuNightStyle';
  if (document.getElementById(id)) return 'already-night';
  var st = document.createElement('style');
  st.id = id;
  st.textContent = 'html { background-color: #121417 !important; filter: invert(1) hue-rotate(180deg); } html, body { color-scheme: dark !important; } img, picture, video, canvas, svg image, [style*="background-image"], embed, iframe { filter: invert(1) hue-rotate(180deg); }';
  (document.head || document.documentElement).appendChild(st);
  window.__shuNightActive = true;
  return 'night-on';
})()
"#.to_string()
    } else {
        r#"
(function(){
  var st = document.getElementById('__shuNightStyle');
  if (st && st.parentNode) st.parentNode.removeChild(st);
  window.__shuNightActive = false;
  // 仅移除注入的夜间样式表即可完全恢复（本模式不改写网页内联样式，绝不破坏站点原样式）
  return 'night-off';
})()
"#.to_string()
    }
}

pub fn find_js(query: &str, forward: bool) -> String {
    let q = serde_json::to_string(query).unwrap_or_default();
    format!(
        r#"
(function(){{
  var q = {q};
  if(!q) return JSON.stringify({{found:false, count:0}});
  var html = document.documentElement.innerHTML;
  var bodyText = document.body ? document.body.innerText : '';
  var cnt = 0;
  var hay = bodyText.toLowerCase();
  var needle = q.toLowerCase();
  var idx = hay.indexOf(needle);
  while(idx !== -1 && cnt < 1000){{ cnt++; idx = hay.indexOf(needle, idx + Math.max(1, needle.length)); }}
  var ok = window.find(q, false, {fwd}, true, false, true, false);
  return JSON.stringify({{found: !!ok, count: cnt, active: document.activeElement && document.activeElement.tagName}});
}})()
"#,
        q = q,
        fwd = if forward { "true" } else { "false" }
    )
}

/// 鼠标手势（右键按住拖动）：小幅度松开不拦截右键菜单，识别出方向轨迹才执行命令并屏蔽菜单。
pub fn gesture_bootstrap_js() -> &'static str {
    r#"
(function(){
  if (window.__shuGestureInit) return;
  window.__shuGestureInit = true;
  var drawing = false, pts = [], svg = null, poly = null, x0 = 0, y0 = 0;
  function ensureSvg(){
    if (svg) return;
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('style', 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483646;pointer-events:none;');
    poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('fill', 'none'); poly.setAttribute('stroke', '#3b82f6'); poly.setAttribute('stroke-width', '3');
    poly.setAttribute('stroke-linecap', 'round'); poly.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(poly); document.documentElement.appendChild(svg);
  }
  function removeSvg(){ if(svg && svg.parentNode) svg.parentNode.removeChild(svg); svg=null; poly=null; }
  document.addEventListener('mousedown', function(e){
    if(e.button === 2){ drawing = true; pts = []; x0 = e.clientX; y0 = e.clientY; pts.push(x0 + ',' + y0); }
  }, true);
  document.addEventListener('mousemove', function(e){
    if(!drawing) return;
    var last = pts[pts.length-1].split(',');
    if(Math.hypot(e.clientX - Number(last[0]), e.clientY - Number(last[1])) > 10){
      pts.push(e.clientX + ',' + e.clientY);
      ensureSvg();
      if(poly) poly.setAttribute('points', pts.join(' '));
    }
  }, true);
  document.addEventListener('contextmenu', function(e){
    if(window.__shuSuppressMenu){ window.__shuSuppressMenu = false; e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  document.addEventListener('mouseup', function(e){
    if(e.button !== 2 || !drawing) return;
    drawing = false;
    removeSvg();
    if(pts.length < 2) return;
    // 简化折线方向编码
    var dirs = [];
    for(var i=1;i<pts.length;i++){
      var a = pts[i-1].split(',').map(Number), b = pts[i].split(',').map(Number);
      var dx = b[0]-a[0], dy = b[1]-a[1];
      if(Math.hypot(dx,dy) < 12) continue;
      var d;
      if(Math.abs(dx) > Math.abs(dy)*1.6) d = dx > 0 ? 'R' : 'L';
      else if(Math.abs(dy) > Math.abs(dx)*1.6) d = dy > 0 ? 'D' : 'U';
      else continue;
      if(dirs[dirs.length-1] !== d) dirs.push(d);
    }
    var seq = dirs.join('');
    if(seq){
      window.__shuSuppressMenu = true;
      try { chrome.webview.postMessage({channel:'shu', type:'gesture', seq: seq}); } catch(err){}
    }
  }, true);
})();
"#
}

/// 阅读核正文重排：把提取的正文替换当前页面展示（保留原 DOM 便于「退出阅读视图」恢复，URL 不变）
pub fn reader_mode_apply_js() -> String {
    r#"
(function(){
  if (window.__shuReaderApplied) return 'already';
  window.__shuReaderApplied = true;
  window.__shuOrigBodyHTML = document.body.innerHTML;
  window.__shuOrigBodyClass = document.body.className;
  var style = document.createElement('style');
  style.id = '__shuReaderStyle';
  style.textContent = 'body{margin:0!important;background:#f7f6f2!important;color:#1d201d!important;} #__shuReaderWrap{max-width:780px;margin:0 auto;padding:56px 28px 90px;font:17px/1.85 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;} #__shuReaderWrap h1{font-size:28px;line-height:1.35;margin-bottom:12px;} #__shuReaderWrap img{max-width:100%;height:auto;border-radius:8px;margin:12px 0;} #__shuReaderBar{position:sticky;top:0;background:rgba(247,246,242,.95);padding:12px 28px;border-bottom:1px solid #ddd;display:flex;justify-content:space-between;align-items:center;font:13px system-ui;} #__shuReaderExit{padding:6px 14px;border-radius:6px;border:1px solid #bbb;background:#fff;cursor:pointer;}';
  document.head.appendChild(style);
  function pick(){
    var sel = 'article, main, .article-content, .article_content, .post-content, .entry-content, .content, #content';
    var nodes = Array.from(document.querySelectorAll(sel));
    var best=null, len=0;
    nodes.forEach(function(n){ var t=(n.innerText||'').trim(); if(t.length>len){len=t.length;best=n;} });
    if(!best || len<260) best = document.body;
    return best.cloneNode(true);
  }
  var clone = pick();
  clone.querySelectorAll('script,style,noscript,iframe,nav,footer,aside,button,svg').forEach(function(e){e.remove();});
  var title = document.title || '阅读视图';
  document.body.innerHTML = '<div id="__shuReaderBar"><span>阅读核 · 正文视图（仅保留正文排版）</span><button id="__shuReaderExit">退出阅读视图</button></div><article id="__shuReaderWrap"><h1></h1><div id="__shuReaderBody"></div></article>';
  document.querySelector('#__shuReaderWrap h1').textContent = title;
  document.getElementById('__shuReaderBody').innerHTML = clone.innerHTML;
  document.getElementById('__shuReaderExit').onclick = function(){
    document.getElementById('__shuReaderStyle')?.remove();
    document.body.innerHTML = window.__shuOrigBodyHTML;
    document.body.className = window.__shuOrigBodyClass;
    window.__shuReaderApplied = false;
    if(location.hash) location.hash = '';
  };
  return 'reader-ok';
})()
"#.to_string()
}
