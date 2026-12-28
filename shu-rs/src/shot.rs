use base64::Engine;

pub fn decode_png_from_cdp(result_json: &str) -> Result<Vec<u8>, String> {
    let v: serde_json::Value = serde_json::from_str(result_json).map_err(|e| format!("截图返回非 JSON: {}", e))?;
    let data = v.get("data").and_then(|d| d.as_str()).ok_or_else(|| format!("截图返回缺少 data 字段: {}", &result_json[..result_json.len().min(200)]))?;
    base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| format!("base64 解码失败: {}", e))
}

pub fn decode_pdf_from_cdp(result_json: &str) -> Result<Vec<u8>, String> {
    decode_png_from_cdp(result_json)
}

/// 读取 PNG 文件头 IHDR 中的像素宽高，自检用精确断言。
pub fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

pub fn cdp_capture_params(x: f64, y: f64, w: f64, h: f64) -> String {
    serde_json::json!({
        "format": "png",
        "captureBeyondViewport": true,
        "clip": { "x": x, "y": y, "width": w, "height": h, "scale": 1 }
    })
    .to_string()
}

/// 注入页面让用户自己框选区域。用户确认后通过 chrome.webview.postMessage 发回 {channel:'shu', type:'shotArea', rect:{x,y,w,h}}。
pub fn custom_area_picker_script() -> &'static str {
    r#"
(function(){
  if (window.__shuShotActive) return;
  window.__shuShotActive = true;
  var dpr = window.devicePixelRatio || 1;
  var ov = document.createElement('div');
  ov.id = '__shuShotOverlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,0.28);user-select:none;font:13px system-ui,sans-serif;';
  var tip = document.createElement('div');
  tip.textContent = '按住鼠标左键框选截图区域 · 松开即截 · Esc 取消';
  tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);background:#111;color:#fff;padding:8px 16px;border-radius:8px;z-index:2147483647;pointer-events:none;';
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;border:2px solid #4f8ef7;background:rgba(79,142,247,0.16);display:none;box-sizing:border-box;';
  ov.appendChild(box); document.documentElement.appendChild(ov); document.documentElement.appendChild(tip);
  var sx=0, sy=0, dragging=false;
  function cleanup(){ try{ ov.remove(); tip.remove(); }catch(e){} window.__shuShotActive=false; document.removeEventListener('keydown', onKey, true); }
  function onKey(e){ if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); cleanup(); } }
  document.addEventListener('keydown', onKey, true);
  ov.addEventListener('mousedown', function(e){
    if(e.button!==0) return;
    dragging=true; sx=e.clientX; sy=e.clientY;
    box.style.display='block'; box.style.left=sx+'px'; box.style.top=sy+'px'; box.style.width='0px'; box.style.height='0px';
  }, true);
  ov.addEventListener('mousemove', function(e){
    if(!dragging) return;
    var x=Math.min(sx,e.clientX), y=Math.min(sy,e.clientY);
    box.style.left=x+'px'; box.style.top=y+'px'; box.style.width=Math.abs(e.clientX-sx)+'px'; box.style.height=Math.abs(e.clientY-sy)+'px';
  }, true);
  ov.addEventListener('mouseup', function(e){
    if(!dragging) return;
    dragging=false;
    var x=Math.min(sx,e.clientX), y=Math.min(sy,e.clientY);
    var w=Math.abs(e.clientX-sx), h=Math.abs(e.clientY-sy);
    var pageX = x + window.scrollX, pageY = y + window.scrollY;
    cleanup();
    if(w>=8 && h>=8 && window.chrome && chrome.webview){
      chrome.webview.postMessage({channel:'shu', type:'shotArea', rect:{x:pageX, y:pageY, w:w, h:h, dpr:dpr}});
    }
  }, true);
})();
"#
}

/// 长截图：用户先点击起点，移动鼠标实时预览，再点击结束位置（用户自选结束位置）。Esc 取消。
pub fn long_area_picker_script() -> &'static str {
    r#"
(function(){
  if (window.__shuLongActive) return;
  window.__shuLongActive = true;
  var dpr = window.devicePixelRatio || 1;
  var startY = null;
  var ov = document.createElement('div');
  ov.id = '__shuLongOverlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;user-select:none;font:13px system-ui,sans-serif;';
  var line = document.createElement('div');
  line.style.cssText = 'position:fixed;left:0;right:0;height:3px;background:#ef4444;display:none;pointer-events:none;z-index:2147483647;';
  var range = document.createElement('div');
  range.style.cssText = 'position:fixed;left:0;right:0;background:rgba(79,142,247,0.14);border-top:2px solid #4f8ef7;display:none;pointer-events:none;z-index:2147483646;';
  var tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);background:#111;color:#fff;padding:9px 16px;border-radius:8px;z-index:2147483647;pointer-events:none;box-shadow:0 4px 18px rgba(0,0,0,.25);';
  tip.textContent = '第一步：点击长截图的「起点」位置（Esc 取消）';
  document.documentElement.appendChild(range);
  document.documentElement.appendChild(line);
  document.documentElement.appendChild(ov);
  document.documentElement.appendChild(tip);

  function pageY(clientY){ return clientY + window.scrollY; }
  function cleanup(){
    try{ ov.remove(); tip.remove(); line.remove(); range.remove(); }catch(e){}
    window.__shuLongActive = false;
    document.removeEventListener('keydown', onKey, true);
  }
  function onKey(e){ if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); cleanup(); } }
  document.addEventListener('keydown', onKey, true);
  ov.addEventListener('mousemove', function(e){
    line.style.display='block';
    line.style.top = e.clientY + 'px';
    if(startY !== null){
      var y0 = Math.min(startY, pageY(e.clientY));
      var y1 = Math.max(startY, pageY(e.clientY));
      range.style.display = 'block';
      range.style.top = (y0 - window.scrollY) + 'px';
      range.style.height = (y1 - y0) + 'px';
    }
  }, true);
  ov.addEventListener('click', function(e){
    e.preventDefault(); e.stopPropagation();
    var py = pageY(e.clientY);
    if(startY === null){
      startY = py;
      tip.textContent = '第二步：滚动页面找到结束位置，点击「结束」截图（Esc 取消）';
      return;
    }
    var top = Math.max(0, Math.min(startY, py));
    var bottom = Math.max(startY, py);
    cleanup();
    if(bottom - top < 10) return;
    if(window.chrome && chrome.webview){
      chrome.webview.postMessage({channel:'shu', type:'longShotRange', top: top, bottom: bottom, dpr: dpr});
    }
  }, true);
})();
"#
}

/// 阅读核正文提取脚本：返回 JSON 字符串 {title, textLen, html, text}
pub fn reader_extract_script() -> &'static str {
    r#"
(function(){
  function clean(node){
    var c = node.cloneNode(true);
    var bad = c.querySelectorAll('script,style,noscript,iframe,nav,footer,aside,form,button,.ad,.ads,.advertisement,[class*="share"],[class*="recommend"]');
    bad.forEach(function(el){ el.remove(); });
    return c;
  }
  var candidates = Array.from(document.querySelectorAll('article, main, [class*="article-content"], [class*="article_content"], [id*="content"], .post-content, .entry-content, .content'));
  var best = null, bestLen = 0;
  candidates.forEach(function(el){
    var t = (el.innerText || '').trim();
    if(t.length > bestLen){ bestLen = t.length; best = el; }
  });
  if(!best || bestLen < 300){
    best = document.body; bestLen = (document.body.innerText || '').length;
  }
  var c = clean(best);
  var text = (c.innerText || '').trim();
  var imgs = Array.from(c.querySelectorAll('img')).slice(0, 20).map(function(i){ return i.src; }).filter(function(s){ return s && s.startsWith('http'); });
  var html = '<h1>' + (document.title||'').replace(/</g,'&lt;') + '</h1>' + c.innerHTML;
  return JSON.stringify({title: document.title || '', textLen: text.length, html: html.slice(0, 200000), imgs: imgs, url: location.href});
})()
"#
}
