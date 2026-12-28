(function () {
  'use strict';
  var nextId = 1;
  var pending = {};
  var state = null;
  var lastSettings = null;
  var currentCat = 'general';
  var toastTimer = null;
  var dismissedHttpTarget = '';
  var lastFindOpen = false;
  var lastTabSig = '';
  var lastBmSig = '';
  var lastDockSig = '';
  var lastSiteCheck = null;
  var devOpen = false;
  var lastRuleSubResult = null;
  var lastExtInstallResult = null;
  var lastSniffDownloadResult = null;

  var THEMES = [
    { k: 'brass', n: '黄铜', bg: '#eae3d3', card: '#f4efe3', paper: '#fffdf8', acc: '#9c6b2f', ink: '#1b1710' },
    { k: 'ink', n: '墨蓝', bg: '#d7e2ee', card: '#e4ecf6', paper: '#fbfdff', acc: '#2f5d8a', ink: '#101821' },
    { k: 'moss', n: '苔绿', bg: '#d9e5d3', card: '#e6eee2', paper: '#fcfefa', acc: '#4b6b4a', ink: '#141a13' },
    { k: 'wine', n: '酒红', bg: '#ecd6db', card: '#f4e6e9', paper: '#fffcfd', acc: '#8c3f4a', ink: '#1d1214' },
    { k: 'slate', n: '石墨', bg: '#dadde1', card: '#e6e8eb', paper: '#fdfefe', acc: '#5b5f66', ink: '#14171a' },
    { k: 'sakura', n: '樱花', bg: '#f4dbe4', card: '#fbeaf0', paper: '#fffbfd', acc: '#d4577c', ink: '#221419' },
    { k: 'sky', n: '天青', bg: '#d3e7f1', card: '#e3f0f7', paper: '#fbfdff', acc: '#0b7ea8', ink: '#0d1720' },
    { k: 'sand', n: '暖沙', bg: '#ecdfc9', card: '#f6ecdb', paper: '#fffcf6', acc: '#8a6a3f', ink: '#1d1812' }
  ];
  var NIGHT_MAP = {
    brass: { bg: '#17140f', card: '#221e17', paper: '#262119', acc: '#c89a5b', ink: '#ece6da' },
    ink: { bg: '#111a23', card: '#182430', paper: '#1d2a37', acc: '#6fa8dc', ink: '#e4edf5' },
    moss: { bg: '#121912', card: '#1a231a', paper: '#202b20', acc: '#86b37f', ink: '#e6efe2' },
    wine: { bg: '#191214', card: '#241a1d', paper: '#2b2024', acc: '#d98e99', ink: '#f2e3e6' },
    slate: { bg: '#15181b', card: '#1e2125', paper: '#24282c', acc: '#9aa1a9', ink: '#e6e9ec' },
    sakura: { bg: '#1a1217', card: '#251a20', paper: '#2c2028', acc: '#ea8fab', ink: '#f5e4ea' },
    sky: { bg: '#0f1b23', card: '#172530', paper: '#1b2c38', acc: '#59b6d8', ink: '#e2eff6' },
    sand: { bg: '#17130e', card: '#221d16', paper: '#282219', acc: '#c3a072', ink: '#efe6d8' }
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function shu(cmd, args) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      var timer = setTimeout(function () {
        if (pending[id]) { delete pending[id]; reject(new Error('请求超时: ' + cmd)); }
      }, 20000);
      pending[id] = { resolve: function (v) { clearTimeout(timer); resolve(v); }, reject: function (e) { clearTimeout(timer); reject(e); } };
      try {
        chrome.webview.postMessage({ __shuRpc: true, id: id, cmd: cmd, args: args || {} });
      } catch (e) {
        clearTimeout(timer); delete pending[id]; reject(e);
      }
    });
  }

  function showToast(text) {
    if (!text) return;
    $('stToast').textContent = text;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { $('stToast').textContent = ''; }, 5000);
  }

  function applyShellTheme(preset, night) {
    document.documentElement.dataset.ui = preset || 'ink';
    document.documentElement.dataset.theme = night ? 'dark' : 'light';
  }

  function reportViewport() {
    var r = $('viewAnchor').getBoundingClientRect();
    try {
      chrome.webview.postMessage({ __shuViewport: true, x: r.left, y: r.top, w: r.width, h: r.height, dpr: window.devicePixelRatio || 1 });
    } catch (e) {}
  }
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () { reportViewport(); });
    ro.observe($('viewAnchor'));
  }
  window.addEventListener('resize', reportViewport);

  // ---------------- 状态渲染 ----------------
  var CORE_SHORT = { speed: '速', compat: 'IE', legacy: '8', read: '阅' };

  function renderTabs() {
    var sig = state.tabs.map(function (t) {
      return [t.id, t.title, t.core, t.loading, t.muted, t.audio, t.isActive].join('|');
    }).join('~');
    if (sig === lastTabSig) return;
    lastTabSig = sig;
    var bar = $('tabsBar');
    bar.innerHTML = '';
    state.tabs.forEach(function (t) {
      var d = document.createElement('div');
      d.className = 'tab' + (t.isActive ? ' active' : '') + (t.loading ? ' loading' : '');
      d.setAttribute('data-tab-id', String(t.id));
      d.title = t.title + '\n' + t.url + '\n内核：' + (t.coreLabel || t.core) + '（双击或中键关闭，右键更多操作）';
      d.innerHTML = '<span class="tab-dot"></span><span class="tab-core-tag">' + esc(CORE_SHORT[t.core] || '速') + '</span>' +
        '<span class="tab-title">' + esc(t.title || '新标签') + '</span>' +
        (t.muted ? '<span class="tab-audio" title="已静音">🔇</span>' : (t.audio ? '<span class="tab-audio" title="正在播放声音">🔊</span>' : '')) +
        '<button class="tab-close" title="关闭标签 (Ctrl+W)">×</button>';
      d.addEventListener('click', function (e) {
        if (e.target.classList.contains('tab-close')) return;
        shu('switchTab', { id: t.id });
      });
      d.addEventListener('auxclick', function (e) { if (e.button === 1) shu('closeTab', { id: t.id }); });
      d.addEventListener('dblclick', function () { shu('closeTab', { id: t.id }); });
      d.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        openMenu([
          { id: 1, label: '切换到此标签' }, { id: 2, label: t.muted ? '取消静音此标签' : '静音此标签' },
          { id: 3, label: '重新加载此标签' }, { label: '-' },
          { id: 4, label: '关闭此标签' }, { id: 5, label: '关闭其他标签' }
        ], e.screenX, e.screenY).then(function (sel) {
          if (sel === 1) shu('switchTab', { id: t.id });
          else if (sel === 2) shu('muteTab', { tabId: t.id });
          else if (sel === 3) shu('reload', { tabId: t.id });
          else if (sel === 4) shu('closeTab', { id: t.id });
          else if (sel === 5) shu('closeOtherTabs', { id: t.id });
        });
      });
      bar.appendChild(d);
    });
  }

  function renderBookmarks() {
    var bar = $('bookmarksBar');
    var show = state.bookmarksBar !== false;
    bar.style.display = show ? 'flex' : 'none';
    if (!show) return;
    var sig = JSON.stringify(state.bookmarks);
    if (sig === lastBmSig) return;
    lastBmSig = sig;
    bar.innerHTML = '';
    if (!state.bookmarks.length) {
      var em = document.createElement('span');
      em.className = 'bm-empty';
      em.textContent = '暂无书签：按 Ctrl+D 收藏当前页，或在 设置 → 书签管理 导入 HTML 书签文件（导入后栏高仍锁定 32px）';
      bar.appendChild(em);
      return;
    }
    state.bookmarks.forEach(function (b) {
      var btn = document.createElement('button');
      btn.className = 'bm-item';
      btn.setAttribute('data-bm-id', String(b.id));
      btn.textContent = b.title || b.url;
      btn.title = b.title + '\n' + b.url + '（右键删除）';
      btn.onclick = function () { shu('navigate', { url: b.url }); };
      btn.oncontextmenu = function (e) {
        e.preventDefault();
        openMenu([{ id: 1, label: '新标签打开' }, { id: 2, label: '删除书签' }], e.screenX, e.screenY).then(function (sel) {
          if (sel === 1) shu('newTab', { url: b.url });
          else if (sel === 2) { shu('removeBookmark', { id: b.id }); }
        });
      };
      bar.appendChild(btn);
    });
  }

  function renderDock() {
    var mode = state.dock || '';
    var dock = $('dockPanel');
    if (!mode) {
      if (dock.style.display !== 'none') {
        dock.style.display = 'none';
        reportViewport();
      }
      $('btnDownloads').classList.remove('active');
      $('btnSniff').classList.remove('active');
      lastDockSig = '';
      return;
    }
    if (dock.style.display !== 'flex') { dock.style.display = 'flex'; reportViewport(); }
    $('btnDownloads').classList.toggle('active', mode === 'downloads');
    $('btnSniff').classList.toggle('active', mode === 'sniff');

    var titles = { downloads: '下载列表（Ctrl+J）', sniff: '资源嗅探（当前标签检测到的资源）', history: '历史记录（Ctrl+H）' };
    $('dockTitle').textContent = titles[mode] || mode;
    var body = $('dockBody');
    if (mode === 'downloads') {
      var ds = state.downloads || [];
      var sig = 'dl:' + ds.map(function (d) { return [d.id, d.received, d.total, d.state].join(':'); }).join('|');
      if (sig === lastDockSig) return;
      lastDockSig = sig;
      if (!ds.length) {
        body.innerHTML = '<p style="color:var(--muted);line-height:1.7;">暂无下载记录。网页里的文件下载会自动出现在这里；下载在后台进行，不会被弹窗藏到看不见的地方。</p>';
        return;
      }
      body.innerHTML = ds.slice().reverse().map(function (d) {
        var pct = d.total > 0 ? Math.min(100, Math.round(d.received * 100 / d.total)) : 0;
        var stName = ({ in_progress: '下载中', completed: '已完成', interrupted: '已中断', cancelled: '已取消', inProgress: '下载中', progress: '下载中' })[d.state] || d.state;
        var sizeTxt = (d.received / 1024).toFixed(1) + ' KB' + (d.total ? ' / ' + (d.total / 1048576).toFixed(2) + ' MB' : '');
        return '<div class="dl-item" data-dl-id="' + d.id + '">' +
          '<div class="dl-name">' + esc(d.filename) + '</div>' +
          '<div class="dl-url" title="' + esc(d.url) + '">' + esc(d.url) + '</div>' +
          '<div class="dl-prog"><i style="width:' + pct + '%"></i></div>' +
          '<div class="dl-meta"><span>' + stName + '</span><span>' + sizeTxt + '</span></div>' +
          '<div class="dl-ops">' +
          '<button class="small-btn" data-dl-op="open" data-id="' + d.id + '">打开文件</button>' +
          '<button class="small-btn" data-dl-op="openFolder" data-id="' + d.id + '">打开所在文件夹</button>' +
          (String(d.state).indexOf('progress') >= 0 || d.state === 'in_progress' ? '<button class="small-btn" data-dl-op="cancel" data-id="' + d.id + '">取消</button>' : '') +
          '</div></div>';
      }).join('');
      body.querySelectorAll('[data-dl-op]').forEach(function (b) {
        b.onclick = function () { shu('downloadAction', { id: Number(b.getAttribute('data-id')), action: b.getAttribute('data-dl-op') }); };
      });
    } else if (mode === 'sniff') {
      var sn = state.sniffed || [];
      var ssig = 'sn:' + sn.map(function (x) { return x.url; }).join('|');
      if (ssig === lastDockSig) return;
      lastDockSig = ssig;
      if (!sn.length) {
        body.innerHTML = '<p style="color:var(--muted);line-height:1.7;">当前标签暂未嗅探到媒体或文件资源。<br><br>在页面里播放视频、音乐，或页面发起 m3u8 / mp4 / mp3 / zip 等网络请求时会自动出现在这里，可直接下载到本机。部分加密分片或强鉴权链接可能无法直接合并播放。</p>';
        return;
      }
      body.innerHTML = '<p style="font-size:11.5px;color:var(--muted);margin:0 0 10px;">共捕获 ' + sn.length + ' 个资源（自动去重），点击「下载」通过嗅探下载器保存：</p>' +
        sn.map(function (x, i) {
          return '<div class="sniff-item"><span class="tag-pill">' + esc(x.kind || 'media') + '</span>' +
            '<div style="font-size:11.5px;margin:5px 0;word-break:break-all;max-height:34px;overflow:hidden;">' + esc(x.url) + '</div>' +
            '<div class="btn-row" style="margin-top:4px;"><button class="small-btn primary" data-sniff-i="' + i + '">下载此资源</button>' +
            '<button class="small-btn" data-copy-u="' + esc(x.url) + '">复制链接</button></div></div>';
        }).join('');
      body.querySelectorAll('[data-sniff-i]').forEach(function (b) {
        b.onclick = function () {
          var u = sn[Number(b.getAttribute('data-sniff-i'))].url;
          shu('sniffDownload', { url: u });
          showToast('已开始嗅探下载：' + u.slice(0, 60));
        };
      });
      body.querySelectorAll('[data-copy-u]').forEach(function (b) {
        b.onclick = function () {
          navigator.clipboard && navigator.clipboard.writeText(b.getAttribute('data-copy-u'));
          showToast('链接已复制');
        };
      });
    } else if (mode === 'history') {
      var hs = state.history || [];
      var hsig = 'hs:' + hs.length + ':' + (hs[0] ? hs[0].ts : 0);
      if (hsig === lastDockSig) return;
      lastDockSig = hsig;
      body.innerHTML = hs.length ? hs.map(function (h) {
        return '<div class="dl-item" style="cursor:pointer;" data-hurl="' + esc(h.url) + '"><div class="dl-name">' + esc(h.title || h.url) + '</div><div class="dl-url">' + esc(h.url) + '</div></div>';
      }).join('') : '<p style="color:var(--muted);">暂无历史记录。</p>';
      body.querySelectorAll('[data-hurl]').forEach(function (el) {
        el.onclick = function () { shu('navigate', { url: el.getAttribute('data-hurl') }); };
      });
    }
  }

  function renderState(s) {
    state = s;
    applyShellTheme(s.uiPreset || 'ink', !!s.night);
    renderTabs();

    if (document.activeElement !== $('omniInput')) {
      var at = (s.tabs || []).find(function (t) { return t.id === s.activeTab; });
      $('omniInput').value = at ? (at.url && at.url.indexOf('app.shu.local/start.html') < 0 && at.url.indexOf('app.shu.local/nav.html') < 0 ? at.url : '') : '';
      var u = at ? at.url || '' : '';
      $('omniLock').textContent = u.indexOf('https://') === 0 ? '🔒' : (u.indexOf('http://') === 0 ? '⚠' : '🔍');
    }
    var curUrl = (s.tabs || []).find(function (t) { return t.id === s.activeTab; });
    curUrl = curUrl ? curUrl.url : '';
    var isBm = (s.bookmarks || []).some(function (b) { return b.url === curUrl && curUrl; });
    $('btnStar').textContent = isBm ? '★' : '☆';
    $('btnStar').classList.toggle('starred', !!isBm);

    document.querySelectorAll('#coreGroup .core-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-core') === s.core);
    });
    $('brandName').textContent = s.appName || '枢浏览器';
    $('brandIconDot').textContent = (s.logoText || (s.appName || '枢')).slice(0, 1);

    $('dlBadge').textContent = String(s.activeDownloads || 0);
    $('dlBadge').classList.toggle('show', (s.activeDownloads || 0) > 0);
    $('sniffBadge').textContent = String(s.activeSniff || 0);
    $('sniffBadge').classList.toggle('show', (s.activeSniff || 0) > 0);

    $('btnNight').textContent = s.night ? '☀' : '🌙';
    $('btnNight').title = s.night ? '当前：夜间模式（点击切回白天模式，网页底色和字色一起恢复）' : '当前：白天模式（点击切到夜间模式，网页反色）';
    $('stRight').textContent = '缩放 ' + Math.round((s.zoom || 1) * 100) + '% · 已拦广告 ' + (s.adblockBlocked || 0);
    var coreFootMap = { speed: '当前：极速核 · 提示用谷歌浏览器打开就用此核', compat: '当前：兼容核 · IE11 身份（独立 Cookie 环境）', legacy: '当前：老标准核 · IE8 身份（兼容老旧系统）', read: '当前：阅读核 · 正文提取阅读模式' };
    $('stLeft').textContent = coreFootMap[s.core] || coreFootMap.speed;

    renderBookmarks();

    // HTTP 兜底提示条
    if (s.httpBar && s.httpBar.show && s.httpBar.target !== dismissedHttpTarget) {
      $('httpBar').style.display = 'flex';
      $('httpBarText').textContent = s.httpBar.msg || ('这个站点的 https 打不开（' + (s.httpBar.reason || '') + '），但 http 能打开。http 不加密，别在上面登录或付款。');
      $('btnUseHttp').setAttribute('data-target', s.httpBar.target || '');
    } else {
      $('httpBar').style.display = 'none';
    }

    // 查找栏
    if (!!s.findOpen !== lastFindOpen) {
      lastFindOpen = !!s.findOpen;
      $('findBar').style.display = s.findOpen ? 'flex' : 'none';
      reportViewport();
      if (s.findOpen) setTimeout(function () { $('findInput').focus(); $('findInput').select(); }, 80);
    }

    // 设置覆盖层
    var isSetOpen = s.overlay === 'settings';
    if (isSetOpen) {
      if (!$('settingsOverlay').classList.contains('open')) {
        $('settingsOverlay').classList.add('open');
        refreshSettings().then(function () { renderSettings(currentCat); });
      }
    } else if ($('settingsOverlay').classList.contains('open')) {
      $('settingsOverlay').classList.remove('open');
    }

    renderDock();
    if (devOpen) refreshDevMeta();
  }

  function openMenu(items, x, y) {
    return shu('popupMenu', { items: items, x: x, y: y }).then(function (r) { return r && r.id ? r.id : 0; });
  }

  // ---------------- 设置页 ----------------
  function refreshSettings() {
    return shu('getSettings').then(function (s) { lastSettings = s; return s; }).catch(function () { return null; });
  }

  function switchRow(key, title, sub, val, sec) {
    return '<div class="form-row"><div class="lbl">' + esc(title) + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</div>' +
      '<label class="switch"><input type="checkbox" data-skey="' + esc(key) + '" data-sec="' + (sec ? esc(sec) : '') + '"' + (val ? ' checked' : '') + '><span class="sl"></span></label></div>';
  }

  function openSettings(cat) {
    currentCat = cat || 'general';
    return shu('setOverlay', { mode: 'settings' }).then(function () {
      $('settingsOverlay').classList.add('open');
      return refreshSettings();
    }).then(function () { renderSettings(currentCat); });
  }

  function closeSettings() {
    $('settingsOverlay').classList.remove('open');
    shu('setOverlay', { mode: '' });
    setTimeout(reportViewport, 50);
  }

  function patchSettings(obj, rerender) {
    return shu('updateSettings', obj).then(function () {
      return refreshSettings();
    }).then(function () {
      if (rerender) renderSettings(currentCat);
    });
  }

  function renderSettings(cat) {
    currentCat = cat;
    var titles = { general: '常规与启动', appearance: '外观与主题', brand: '名称与图标', tabs: '标签与窗口', bookmarks: '书签管理', privacy: '隐私与安全防护', adblock: '广告拦截与规则库', download: '下载与资源嗅探', extensions: '插件与扩展', toolbox: '工具箱', about: '关于与快捷键' };
    $('setTitle').textContent = titles[cat] || cat;
    document.querySelectorAll('.set-nav-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-cat') === cat); });
    if (!lastSettings) { $('setBody').innerHTML = '<p>正在加载设置…</p>'; return; }
    var s = lastSettings;
    var sec = s.security || {};
    var brand = s.branding || {};
    var html = '';

    if (cat === 'general') {
      var hsOpts = [['classic','经典四核简介主页（含四核用途说明）'], ['nav','网址导航主页（可添加大图标常用网站 + 仅网址 / 仅搜索）']];
      var nlOpts = [['url_search','网址+搜索（搜索框 + 大图标磁贴）'], ['only_url','仅网址（只显示大图标常用网站）'], ['only_search','仅搜索（只显示搜索框）'], ['hot','常用网址（紧凑文字链接）'], ['blank','空白页']];
      html += '<div class="card"><h3>主页与导航样式</h3>' +
        '<div class="form-row"><div class="lbl">主页样式<small>影响启动主页、新建标签与点主页按钮</small></div><select class="inp w320" id="cfgHomeStyle">' + hsOpts.map(function (o) { return '<option value="' + o[0] + '"' + ((s.home_style || 'classic') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></div>' +
        '<div class="form-row"><div class="lbl">网址导航主页布局<small>「网址导航主页」下默认采用的布局</small></div><select class="inp w320" id="cfgNavLayout">' + nlOpts.map(function (o) { return '<option value="' + o[0] + '"' + ((s.nav_layout || 'url_search') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></div>' +
      '</div>' +
        '<div class="card"><h3>启动与默认搜索</h3>' +
        '<div class="form-row"><div class="lbl">默认搜索引擎</div><select class="inp w320" id="cfgSearch">' +
        [['https://www.bing.com/search?q=', 'Bing（国内推荐）'], ['https://www.baidu.com/s?wd=', '百度'], ['https://www.google.com/search?q=', 'Google'], ['https://www.sogou.com/web?query=', '搜狗']].map(function (x) {
          return '<option value="' + x[0] + '"' + (s.search_engine === x[0] ? ' selected' : '') + '>' + x[1] + '</option>';
        }).join('') + '</select></div>' +
        '<div class="form-row"><div class="lbl">默认内核（新建标签使用）</div><select class="inp w320" id="cfgDefCore">' +
        [['speed', '极速核（标准 Chrome 身份，推荐默认）'], ['compat', '兼容核（IE11 身份）'], ['legacy', '老标准核（IE8 身份）'], ['read', '阅读核']].map(function (x) {
          return '<option value="' + x[0] + '"' + (s.default_core === x[0] ? ' selected' : '') + '>' + x[1] + '</option>';
        }).join('') + '</select></div></div>';

      html += '<div class="card"><h3>启动页与会话</h3>' +
        switchRow('restore_session', '启动时恢复上次未关闭的标签', '开启后重启浏览器自动打开上次会话页面', s.restore_session, '') +
        '<div class="form-row" style="flex-direction:column;align-items:stretch;"><div class="lbl">固定启动页（一行一个网址；不填则默认打开起始页）</div>' +
        '<textarea class="inp" id="cfgStartPages" style="margin-top:8px;">' + esc((s.start_pages || []).join('\n')) + '</textarea></div>' +
        '<div class="btn-row"><button class="btn primary" id="btnSaveGeneral">保存常规设置</button></div></div>';

      html += '<div class="card"><h3>后台驻留与老板键（防“后台放声音却找不到窗口”）</h3>' +
        switchRow('close_to_tray', '点关闭按钮最小化到托盘而不是退出', '默认关闭：点右上角 ✕ 立即彻底关闭所有网页并退出进程。只有手动开启此项或按老板键才会进托盘，且进托盘自动静音、弹出托盘气泡提示', s.close_to_tray, '') +
        '<div class="form-row"><div class="lbl">老板键（一键隐藏全部窗口并静音，再按一次恢复）<small>支持组合：如 Alt+` 、 Ctrl+Shift+Z ；留空关闭老板键</small></div><div style="display:flex;gap:8px;align-items:center;"><input class="inp w320" id="cfgBossKey" value="' + esc(s.boss_key || '') + '" placeholder="Alt+`"><button class="btn" id="btnSaveBoss">保存老板键</button></div></div>' +
        '</div>';
    } else if (cat === 'appearance') {
      html += '<div class="card"><h3>白天 / 夜间模式（只有它改网页底色和字体颜色）</h3>' +
        '<p class="desc">白天与夜间切换时，网页底色与字色一起切换/反色恢复，浏览器外壳也跟着变明或变暗。</p>' +
        '<div class="btn-row"><button class="btn ' + (!s.branding || brand.mode !== 'night' ? 'primary' : '') + '" id="btnDayMode">☀ 白天模式</button>' +
        '<button class="btn ' + (brand.mode === 'night' ? 'primary' : '') + '" id="btnNightMode">🌙 夜间模式</button></div></div>';

      html += '<div class="card"><h3>界面主题配色（只改浏览器外壳 UI，不改网页底色）</h3>' +
        '<p class="desc">每个主题是一套完整的「配色方案 + 控件圆角与线条风格」，作用在标签栏、合并窗口栏、地址栏、书签栏、下载面板和设置界面。8 套任选，立即生效：</p><div class="theme-grid">';
      THEMES.forEach(function (t) {
        var pal = brand.mode === 'night' ? Object.assign({}, NIGHT_MAP[t.k]) : t;
        html += '<div class="theme-card' + (brand.ui_preset === t.k ? ' active' : '') + '" data-preset="' + t.k + '">' +
          '<div class="theme-mock" style="background:' + pal.bg + ';">' +
          '<div class="tm-tabs"><div class="tm-tab" style="background:' + pal.card + ';border-top:2px solid ' + pal.acc + ';"></div><div class="tm-tab" style="background:' + pal.bg + ';"></div></div>' +
          '<div class="tm-bar" style="background:' + pal.card + ';"><div style="width:28px;height:10px;border-radius:4px;background:' + pal.acc + ';"></div><div class="tm-omni" style="background:' + pal.paper + ';"></div><div style="width:20px;height:11px;border-radius:3px;background:' + pal.acc + ';"></div></div>' +
          '</div><div class="theme-name"><span>' + t.n + '</span>' + (brand.ui_preset === t.k ? '<span style="color:var(--brass);font-size:11px;">当前</span>' : '') + '</div></div>';
      });
      html += '</div></div>';
    } else if (cat === 'brand') {
      html += '<div class="card"><h3>浏览器名称与界面标识</h3>' +
        '<div class="form-row"><div class="lbl">浏览器名称（窗口标题、品牌位置、快捷方式默认名）</div><input class="inp w320" id="brAppName" value="' + esc(brand.app_name || '') + '"></div>' +
        '<div class="form-row"><div class="lbl">左上角文字徽标（留空自动取名称首字）</div><input class="inp w320" id="brLogoText" value="' + esc(brand.logo_text || '') + '" maxlength="4"></div>' +
        '<div class="btn-row"><button class="btn primary" id="btnSaveBrand">保存名称与徽标</button></div></div>';

      html += '<div class="card"><h3>浏览器图标（任务栏 / 窗口左上角 / 桌面图标同步更换）</h3>' +
        '<p class="desc">点下方预设图标一键设置；也可粘贴本机 .ico 图标文件路径后点「应用自定义路径图标」。</p>' +
        '<div class="icon-pick-row">' +
        [['', '默认蓝（logo.ico）', 'logo.ico'], ['brass', '黄铜', 'preset-brass.ico'], ['ink', '墨蓝', 'preset-ink.ico'], ['moss', '苔绿', 'preset-moss.ico'], ['wine', '酒红', 'preset-wine.ico'], ['sakura', '樱花', 'preset-sakura.ico']].map(function (x) {
          return '<button class="icon-pick" data-icpreset="' + x[0] + '"><img src="https://app.shu.local/' + x[2] + '" alt=""><span>' + x[1] + '</span></button>';
        }).join('') + '</div>' +
        '<div class="form-row"><div class="lbl">自定义 .ico 文件路径</div><input class="inp w320" id="brIconFile" value="' + esc(brand.icon_file || '') + '" placeholder="D:\\icons\\my.ico"></div>' +
        '<div class="btn-row"><button class="btn" id="btnApplyIconPath">应用路径图标</button><button class="btn" id="btnResetIcon">恢复默认图标</button></div></div>';

      html += '<div class="card"><h3>桌面快捷方式（名字与图标自定义）</h3>' +
        '<p class="desc">在本机桌面创建指向当前 枢浏览器.exe 的快捷方式（.lnk），名字与图标按上面的配置生成，不依赖网络。</p>' +
        '<div class="form-row"><div class="lbl">桌面快捷方式名称</div><input class="inp w320" id="scName" value="' + esc(brand.app_name || '枢浏览器') + '"></div>' +
        '<div class="btn-row"><button class="btn primary" id="btnMakeShortcut">在桌面创建/更新快捷方式</button></div></div>';
    } else if (cat === 'tabs') {
      html += '<div class="card"><h3>标签栏与书签栏</h3>' +
        switchRow('bookmarks_bar', '显示书签栏', '书签栏高度永久锁定 32px、零间隙，导入再多书签也不会把窗口撑变形', s.bookmarks_bar, '') +
        switchRow('tab_freeze', '后台标签自动休眠省内存', '非激活标签闲置约 60 秒后挂起，切回时自动唤醒', s.tab_freeze, '') +
        '<div class="btn-row"><button class="btn" id="btnToggleBmBarNow">立即切换书签栏显示/隐藏</button></div></div>';
      html += '<div class="card"><h3>书签栏外观规格（硬锁定）</h3><p class="desc">高度：32px（固定不变） · 书签间距：0px（零间隙） · 单条最大宽度：150px（超长省略号） · 横向不换行，超出横向滚动。可在下方测试导入：</p>' +
        '<div class="btn-row"><button class="btn" id="btnImportBmFromTabs">导入 HTML 书签文件</button><button class="btn" id="btnAddDemoBm">添加 12 个测试书签看紧凑效果</button></div></div>';
    } else if (cat === 'bookmarks') {
      var bms = (state && state.bookmarks) || [];
      html += '<div class="card"><h3>导入 / 导出书签</h3>' +
        '<div class="btn-row"><button class="btn primary" id="btnImportBm">从 HTML 文件导入书签</button><button class="btn" id="btnExportBm">导出书签为 HTML</button></div>' +
        '<p class="desc" style="margin-top:10px;" id="bmIoMsg">支持 Chrome / Edge / 360 / QQ 浏览器导出的 Netscape 格式 bookmarks.html。书签栏高度固定 32px、零间距，导入后不会变高。</p></div>';
      html += '<div class="card"><h3>当前书签（共 ' + bms.length + ' 个）</h3>' +
        '<table class="grid"><thead><tr><th>标题</th><th>网址</th><th>操作</th></tr></thead><tbody>' +
        bms.map(function (b) { return '<tr><td>' + esc(b.title) + '</td><td>' + esc(b.url) + '</td><td><button class="small-btn" data-delbm="' + b.id + '">删除</button></td></tr>'; }).join('') +
        '</tbody></table></div>';
    } else if (cat === 'privacy') {
      html += '<div class="card"><h3>清除缓存与浏览数据</h3>' +
        '<div class="form-row"><div class="lbl">网页缓存清理<small>清除所有内核环境的缓存图片/文件，不退出网站登录；快捷键 Ctrl+Shift+Delete</small></div>' +
        '<div style="display:flex;gap:8px;"><button class="btn" id="btnPrivacyClearCache">一键清缓存</button><button class="btn primary" id="btnPrivacyClearData">清除浏览数据…</button></div></div>' +
      '</div>';
      html += '<div class="card"><h3>网络安全防护（按行业标准默认开启）</h3>' +
        switchRow('phishing_block', '钓鱼与仿冒网站拦截', '拦截伪品牌域名、高危后缀登录页与可疑裸 IP 支付路径', sec.phishing_block, 'security') +
        switchRow('download_guard', '下载安全保护', '拦截常见可执行捆绑风险下载并记录审计日志', sec.download_guard, 'security') +
        switchRow('block_third_party_cookie', '限制第三方追踪 Cookie', '减少跨站跟踪器与广告画像', sec.block_third_party_cookie, 'security') +
        switchRow('webrtc_guard', 'WebRTC 防本地 IP 泄露保护', '限制 WebRTC 暴露内网/公网真实 IP', sec.webrtc_guard, 'security') +
        switchRow('block_mixed', '阻止 HTTPS 页面里的 HTTP 混合内容', '防止加密页面被明文脚本篡改', sec.block_mixed, 'security') +
        '<div class="form-row"><div class="lbl">网站权限默认策略</div><select class="inp w320" id="secPermDef">' +
        [['deny', '默认拒绝（摄像头/定位/通知需白名单）'], ['ask', '弹窗询问用户'], ['allow', '默认允许']].map(function (x) { return '<option value="' + x[0] + '"' + (sec.permission_default === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></div></div>';

      html += '<div class="card"><h3>DNS 加密 (DoH) 与代理网络</h3>' +
        '<div class="form-row"><div class="lbl">安全 DNS (DNS-over-HTTPS)<small>修改后需点击「重启配置档案使网络生效」</small></div><div style="display:flex;gap:6px;"><select class="inp" id="secDoh">' +
        [['off', '系统默认 DNS'], ['auto', '自动优选加密 DNS'], ['secure', '强制加密 DNS（不可达则报错）']].map(function (x) { return '<option value="' + x[0] + '"' + (sec.doh === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></div></div>' +
        '<div class="form-row"><div class="lbl">DoH 服务器模板</div><input class="inp w320" id="secDohTpl" value="' + esc(sec.doh_template || '') + '" placeholder="https://cloudflare-dns.com/dns-query"></div>' +
        '<div class="form-row"><div class="lbl">代理模式</div><select class="inp w320" id="secProxyMode">' +
        [['system', '跟随 Windows 系统代理'], ['none', '直连（不使用代理）'], ['fixed', '固定代理服务器']].map(function (x) { return '<option value="' + x[0] + '"' + (sec.proxy_mode === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></div>' +
        '<div class="form-row"><div class="lbl">固定代理地址</div><input class="inp w320" id="secProxySrv" value="' + esc(sec.proxy_server || '') + '" placeholder="http://127.0.0.1:7890"></div>' +
        '<div class="btn-row"><button class="btn primary" id="btnSaveSec">保存安全与网络设置</button><button class="btn" id="btnRestartProfiles">重启配置档案使代理/DoH 生效</button></div></div>';

      html += '<div class="card"><h3>当前网站安全体检（安全响应头与传输加密评级 A+ ~ F）</h3>' +
        '<div class="btn-row"><button class="btn primary" id="btnRunSiteCheck">体检当前激活网页</button><span id="siteCheckRunning" style="color:var(--muted);font-size:12px;"></span></div>' +
        '<div id="siteCheckResultBox" style="margin-top:10px;">' + renderSiteCheckHtml() + '</div></div>';

      html += '<div class="card"><h3>浏览痕迹与拦截审计</h3>' +
        '<div class="btn-row"><button class="btn" id="btnClearData">清除浏览痕迹（Cookie/缓存/历史，立即生效）</button><button class="btn" id="btnLoadAudit">查看安全防护审计日志</button></div>' +
        '<pre class="codebox" id="auditBox" style="display:none;margin-top:10px;"></pre></div>';
    } else if (cat === 'adblock') {
      var ab = s.adblock || {};
      html += '<div class="card"><h3>广告拦截引擎</h3>' +
        switchRow('adblock', '启用网络广告与跟踪请求拦截', '内置常见广告域名库，支持 EasyList 规则语法自定义与订阅', s.adblock, '') +
        '<p class="desc" style="margin-top:8px;">已加载拦截域名规则：<b>' + (ab.domainCount || 0) + '</b> 条 · 白名单例外 ' + (ab.allowCount || 0) + ' 条 · 订阅源 ' + (ab.subCount || 0) + ' 个 · 本次会话累计拦截 <b>' + (ab.blockedTotal || 0) + '</b> 次</p></div>';

      html += '<div class="card"><h3>自定义规则库（支持 ||domain.com^、@@例外、## 元素隐藏）</h3>' +
        '<textarea class="inp" id="customRulesArea" placeholder="例：&#10;||ads.example.com^&#10;@@||good.example.com^&#10;example.com##.ad-banner">' + esc(s.adblock_custom || '') + '</textarea>' +
        '<div class="btn-row"><button class="btn primary" id="btnSaveRules">保存自定义规则并立即生效</button></div></div>';

      html += '<div class="card"><h3>规则订阅源（网络订阅）</h3>' +
        '<div class="form-row"><div class="lbl">添加 EasyList 订阅地址</div><div style="display:flex;gap:8px;"><input class="inp w320" id="subUrlInp" placeholder="https://.../easylist.txt"><button class="btn primary" id="btnAddSub">订阅并下载</button></div></div>' +
        '<div id="subResultMsg" style="font-size:12px;margin:6px 0;color:var(--brass);">' + (lastRuleSubResult ? esc(lastRuleSubResult.ok ? ('订阅成功：' + lastRuleSubResult.url + '（总规则 ' + lastRuleSubResult.domainCount + '）') : ('订阅失败：' + (lastRuleSubResult.error || ''))) : '') + '</div>' +
        (s.adblock_subs || []).map(function (u) { return '<div class="form-row"><span style="word-break:break-all;font-size:12px;">' + esc(u) + '</span><button class="small-btn" data-rmsub="' + esc(u) + '">删除订阅</button></div>'; }).join('') +
        '</div>';
    } else if (cat === 'download') {
      html += '<div class="card"><h3>下载与资源嗅探</h3>' +
        '<div class="form-row"><div class="lbl">下载保存目录</div><input class="inp w320" id="dlDirInp" value="' + esc(s.download_dir || '') + '"></div>' +
        switchRow('sniffer', '启用资源嗅探（捕获网页视频/音频/大文件请求）', '嗅探结果在地址栏「嗅探」按钮中查看与下载', s.sniffer, '') +
        '<div class="btn-row"><button class="btn primary" id="btnSaveDlCfg">保存下载目录</button><button class="btn" id="btnOpenDlDock">打开下载列表</button><button class="btn" id="btnOpenSniffDock">打开嗅探面板</button><button class="btn" id="btnOpenShotDir">打开截图保存目录</button></div></div>';
    } else if (cat === 'extensions') {
      var exts = s.extensions || [];
      html += '<div class="card"><h3>安装本地扩展包（支持 Chrome .crx / .zip、Edge、Firefox .xpi）</h3>' +
        '<p class="desc">自动解析 CRX2/CRX3、ZIP、XPI 包并按 WebView2 规范适配清单，安装后重启对应配置档案环境即可加载（Manifest V3 的 service_worker 扩展受内核限制时页面会提示，普通 content_scripts 扩展直接生效）。</p>' +
        '<div class="btn-row"><button class="btn primary" id="btnPickExt">选择本地 .zip / .crx / .xpi 文件</button><span style="font-size:12px;color:var(--muted);">或</span><input class="inp w320" id="extPathInp" placeholder="直接输入本机扩展包路径"></div>' +
        '<div class="btn-row"><button class="btn" id="btnInstallExtPath">按路径安装扩展包</button></div>' +
        '<p id="extMsg" style="font-size:12px;color:var(--brass);margin-top:8px;">' + (lastExtInstallResult ? esc(lastExtInstallResult.ok ? '安装成功！新打开的标签页将加载该扩展。' : ('安装失败：' + (lastExtInstallResult.error || ''))) : '') + '</p></div>';

      html += '<div class="card"><h3>从商店安装（输入 Chrome/Edge 商店链接或 32 位扩展 ID）</h3>' +
        '<div class="form-row"><div class="lbl">商店链接或 ID</div><div style="display:flex;gap:8px;"><input class="inp w320" id="extStoreInp" placeholder="https://chromewebstore.google.com/detail/..."><button class="btn primary" id="btnInstallExtStore">从商店安装</button></div></div>' +
        '<div class="btn-row"><button class="btn" data-storetab="https://chromewebstore.google.com/">打开 Chrome 扩展商店（新标签）</button>' +
        '<button class="btn" data-storetab="https://microsoftedge.microsoft.com/addons/">打开 Edge 扩展商店</button>' +
        '<button class="btn" data-storetab="https://addons.mozilla.org/zh-CN/firefox/">打开 Firefox 扩展商店</button></div>' +
        '<p class="desc" style="margin-top:8px;">提示：商店页面可直接浏览，在页面里点「添加」后若未自动安装，可复制商店详情页链接回这里点「从商店安装」。部分商店开启人机验证时需先完成验证。</p></div>';

      html += '<div class="card"><h3>已安装扩展（共 ' + exts.length + ' 个）</h3>' +
        (exts.length ? '<table class="grid"><tr><th>名称</th><th>版本</th><th>状态</th><th>操作</th></tr>' + exts.map(function (e) {
          return '<tr><td>' + esc(e.name) + '</td><td>' + esc(e.version) + '</td><td>' + (e.enabled ? '启用' : '停用') + '</td><td><button class="small-btn" data-exttog="' + esc(e.folder) + '" data-en="' + (!e.enabled) + '">' + (e.enabled ? '停用' : '启用') + '</button> <button class="small-btn" data-extrm="' + esc(e.folder) + '">卸载</button></td></tr>';
        }).join('') + '</table>' : '<p class="desc">尚未安装第三方扩展。点击上方按钮安装本地包或从商店获取。</p>') + '</div>';
    } else if (cat === 'toolbox') {
      html += '<div class="card"><h3>截图与导出工具箱（融合在设置内，顶栏 📷 也可快速唤起）</h3>' +
        '<p class="desc">自定义截图：在你的网页上直接鼠标拖拽框选任意区域。长截图：先点顶部起点、再点自选结束位置，自动滚动拼接成一张完整长图（超过 CDP 单次高度上限的网页也能截）。</p>' +
        '<div class="btn-row"><button class="btn primary" id="tbCustomShot">自定义框选截图</button><button class="btn primary" id="tbLongShot">截长图（自选结束位置）</button>' +
        '<button class="btn" id="tbVisibleShot">截取当前可视区</button><button class="btn" id="tbPdf">网页导出 PDF</button><button class="btn" id="tbOpenShot">打开截图文件夹</button></div></div>';

      html += '<div class="card"><h3>页面与调试工具</h3><div class="btn-row">' +
        '<button class="btn" id="tbFind">页内查找 (Ctrl+F)</button><button class="btn" id="tbDevPanel">开发者信息面板（原网页下方展开）</button>' +
        '<button class="btn" id="tbDevtools">完整 Chromium DevTools (F12)</button><button class="btn" id="tbPrint">浏览器自带打印</button>' +
        '<button class="btn" id="tbZoomIn">放大 (+)</button><button class="btn" id="tbZoomOut">缩小 (-)</button><button class="btn" id="tbZoomReset">恢复 100%</button></div></div>';

      html += '<div class="card"><h3>鼠标手势开关</h3>' + switchRow('gestures', '启用鼠标手势（按住右键滑动）', '←后退 / →前进 / ↑回顶 / ↓到底 / ↓→关标签 / ↑→新标签 / ↑↓刷新 / ←→恢复关闭标签', s.gestures, '') + '</div>';
    } else if (cat === 'about') {
      html += '<div class="card"><h3>关于 枢浏览器 2.0.0（Rust 原生重构版）</h3>' +
        '<p class="desc">本体由 Rust 编写，使用 Win32 原生窗口 + WebView2 COM 内核，无 Electron 打包壳，便携版体积大幅缩小。四核身份映射、安全网络防护、广告拦截、资源嗅探、自定义/长截图、本地扩展加载均为原生实现。</p>' +
        '<table class="grid"><tr><th>内核</th><th>身份标识</th><th>何时使用</th></tr>' +
        '<tr><td><b>极速核 SPEED</b></td><td>标准 Chrome UA（不含 Electron）</td><td><b>网页提示「请用谷歌浏览器 / Chrome 打开」时就用它</b></td></tr>' +
        '<tr><td>兼容核 COMPAT</td><td>IE11 (Trident/7.0)</td><td>网银、政务、税务、社保、老 OA</td></tr>' +
        '<tr><td>老标准核 LEGACY</td><td>IE8 (Trident/4.0)</td><td>十年以上老站、县乡老系统</td></tr>' +
        '<tr><td>阅读核 READ</td><td>标准 Chrome UA + 正文提取</td><td>新闻长文、论坛、公众号、小说</td></tr></table></div>';

      html += '<div class="card"><h3>通用快捷键（与 Chrome / Edge / QQ / 360 浏览器一致）</h3><table class="grid">' +
        [['Ctrl+T', '新建标签页'], ['Ctrl+W / Ctrl+F4', '关闭当前标签页'], ['Ctrl+Shift+T', '恢复刚关闭的标签页'], ['Ctrl+Tab / Ctrl+Shift+Tab', '切换到下一个 / 上一个标签'], ['Ctrl+1 ~ Ctrl+8 / Ctrl+9', '跳到第 N 个标签 / 最后一个标签'],
        ['Ctrl+L / Alt+D / F6', '聚焦并全选地址栏'], ['Alt+← / Alt+→', '后退 / 前进'], ['Alt+Home', '回到起始页'], ['F5 / Ctrl+R', '刷新页面'], ['Ctrl+F5 / Ctrl+Shift+R', '强制刷新（绕过缓存）'],
        ['Ctrl+D', '收藏当前页 / 取消收藏'], ['Ctrl+B', '显示/隐藏书签栏'], ['Ctrl+J', '打开/收起下载列表'], ['Ctrl+H', '打开/收起历史记录'], ['Ctrl+F', '页内查找'], ['Esc', '关闭设置/查找栏/退出全屏'],
        ['Ctrl+Shift+N', '新建无痕标签（不保存 Cookie/历史）'], ['Ctrl+Shift+Delete', '清除浏览数据'], ['Ctrl+ + / Ctrl+- / Ctrl+0', '放大 / 缩小 / 恢复缩放'], ['F11', '全屏模式切换'], ['F12', '打开网页开发者工具'], ['老板键（默认 Alt+`）', '隐藏全部窗口并静音，再按恢复']].map(function (r) {
          return '<tr><td style="width:280px;"><span class="kbd">' + r[0] + '</span></td><td>' + r[1] + '</td></tr>';
        }).join('') + '</table></div>';
    }

    $('setBody').innerHTML = html;
    bindSettingsEvents(cat);
  }

  function renderSiteCheckHtml() {
    if (!lastSiteCheck) return '<p class="desc">点击按钮后，将实时请求当前站点并检查 HTTPS、HSTS、X-Content-Type-Options、X-Frame-Options、CSP 等安全响应头。</p>';
    var r = lastSiteCheck;
    if (r.error && !r.items.length) return '<div class="feed-item" style="border-color:#d92d20;">连接失败：' + esc(r.error) + '</div>';
    var col = r.score >= 80 ? '#16a34a' : (r.score >= 60 ? '#d97706' : '#dc2626');
    return '<div style="font-size:14px;margin-bottom:8px;">得分 <b style="font-size:24px;color:' + col + ';">' + r.score + '</b> / 100 · 评级 <b style="font-size:22px;color:' + col + ';">' + esc(r.grade) + '</b> · HTTP ' + r.status + '</div>' +
      '<table class="grid">' + (r.items || []).map(function (it) {
        return '<tr><td style="width:180px;">' + esc(it.name) + '</td><td style="color:' + (it.ok ? '#16a34a' : '#dc2626') + ';width:64px;font-weight:600;">' + (it.ok ? '✔ 通过' : '✘ 未过') + '</td><td>' + esc(it.detail) + (it.advice ? '<br><small style="color:var(--muted);">' + esc(it.advice) + '</small>' : '') + '</td></tr>';
      }).join('') + '</table>';
  }

  function bindSettingsEvents(cat) {
    // 通用 switch（顶层 settings 字段）
    document.querySelectorAll('#setBody input[type=checkbox][data-skey]').forEach(function (inp) {
      inp.onchange = function () {
        var k = inp.getAttribute('data-skey');
        var s = inp.getAttribute('data-sec');
        var obj = s === 'security' ? { security: {} } : {};
        if (s === 'security') obj.security[k] = inp.checked; else obj[k] = inp.checked;
        shu('updateSettings', obj).then(function () { showToast('设置已保存'); });
      };
    });

    if (cat === 'general') {
      $('cfgHomeStyle').onchange = function () { patchSettings({ home_style: $('cfgHomeStyle').value }); showToast('主页样式已切换并保存'); };
      $('cfgNavLayout').onchange = function () { patchSettings({ nav_layout: $('cfgNavLayout').value }); showToast('导航主页布局已保存'); };
      $('btnSaveGeneral').onclick = function () {
        patchSettings({
          search_engine: $('cfgSearch').value,
          default_core: $('cfgDefCore').value, home_style: $('cfgHomeStyle').value, nav_layout: $('cfgNavLayout').value,
          start_pages: $('cfgStartPages').value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean)
        }).then(function () { showToast('常规与启动设置已保存'); });
      };
      $('btnSaveBoss').onclick = function () {
        patchSettings({ boss_key: $('cfgBossKey').value.trim() }).then(function () { showToast('老板键已更新（按 ' + ($('cfgBossKey').value || '无') + ' 测试）'); });
      };
    } else if (cat === 'appearance') {
      $('btnDayMode').onclick = function () { shu('setTheme', { mode: 'day' }); setTimeout(function () { refreshSettings().then(function () { renderSettings('appearance'); }); }, 120); };
      $('btnNightMode').onclick = function () { shu('setTheme', { mode: 'night' }); setTimeout(function () { refreshSettings().then(function () { renderSettings('appearance'); }); }, 120); };
      document.querySelectorAll('.theme-card[data-preset]').forEach(function (el) {
        el.onclick = function () {
          var p = el.getAttribute('data-preset');
          applyShellTheme(p, lastSettings.branding.mode === 'night'); // 乐观立即上色，事件回来再确认
          shu('setTheme', { preset: p });
          setTimeout(function () { refreshSettings().then(function () { renderSettings('appearance'); }); }, 120);
        };
      });
    } else if (cat === 'brand') {
      $('btnSaveBrand').onclick = function () {
        shu('updateBranding', { appName: $('brAppName').value.trim(), logoText: $('brLogoText').value.trim() }).then(function () {
          return refreshSettings();
        }).then(function () { renderSettings('brand'); showToast('名称与界面徽标已更新'); });
      };
      document.querySelectorAll('[data-icpreset]').forEach(function (b) {
        b.onclick = function () {
          shu('updateBranding', { iconPreset: b.getAttribute('data-icpreset') }).then(function () {
            return refreshSettings();
          }).then(function () { renderSettings('brand'); showToast('浏览器图标已更换（窗口/任务栏即时生效）'); });
        };
      });
      $('btnApplyIconPath').onclick = function () {
        shu('updateBranding', { iconFile: $('brIconFile').value.trim() }).then(function () { showToast('已应用自定义路径图标'); });
      };
      $('btnResetIcon').onclick = function () {
        shu('updateBranding', { iconFile: '' }).then(function () { refreshSettings().then(function () { renderSettings('brand'); showToast('已恢复默认图标'); }); });
      };
      $('btnMakeShortcut').onclick = function () {
        var name = $('scName').value.trim() || '枢浏览器';
        var icon = lastSettings.branding.icon_file || '';
        shu('createDesktopShortcut', { name: name, iconFile: icon }).then(function (r) {
          showToast('桌面快捷方式已创建：' + (r && r.path ? r.path : ''));
        }).catch(function (e) { showToast('创建快捷方式失败：' + e.message); });
      };
    } else if (cat === 'tabs') {
      $('btnToggleBmBarNow').onclick = function () {
        shu('executeAction', { name: 'bookmarkBar' }).then(function () { showToast('书签栏显示已切换'); });
      };
      $('btnImportBmFromTabs').onclick = function () { $('fileBmInput').click(); };
      $('btnAddDemoBm').onclick = function () {
        var urls = ['https://www.bing.com', 'https://www.baidu.com', 'https://www.bilibili.com', 'https://www.gov.cn', 'https://www.icbc.com.cn', 'https://www.zhihu.com', 'https://github.com', 'https://www.taobao.com', 'https://mail.qq.com', 'https://www.163.com', 'https://news.sina.com.cn', 'https://www.xinhuanet.com'];
        var titles = ['Bing搜索', '百度一下', '哔哩哔哩弹幕视频网', '中国政府网', '中国工商银行电子银行', '知乎 - 有问题就会有答案', 'GitHub 开源代码托管', '淘宝网购物首页', 'QQ邮箱登录入口', '网易新闻中心', '新浪新闻滚动播报', '新华网权威报道'];
        var seq = Promise.resolve();
        urls.forEach(function (u, i) { seq = seq.then(function () { return shu('addBookmark', { title: titles[i], url: u }); }); });
        seq.then(function () { showToast('已添加 12 个书签，栏高仍固定 32px、零间隙'); });
      };
    } else if (cat === 'bookmarks') {
      $('btnImportBm').onclick = function () { $('fileBmInput').click(); };
      $('btnExportBm').onclick = function () {
        shu('exportBookmarks').then(function (r) {
          showToast('书签已导出：' + (r && r.path ? r.path : ''));
        });
      };
      document.querySelectorAll('[data-delbm]').forEach(function (b) {
        b.onclick = function () {
          shu('removeBookmark', { id: Number(b.getAttribute('data-delbm')) }).then(function () { showToast('书签已删除'); });
        };
      });
    } else if (cat === 'privacy') {
      $('btnPrivacyClearCache').onclick = function () { shu('clearBrowsingData', { cacheOnly: true, range: 'all' }); };
      $('btnPrivacyClearData').onclick = function () { openClearDataModal(false); };
      $('btnSaveSec').onclick = function () {
        patchSettings({
          security: {
            permission_default: $('secPermDef').value,
            doh: $('secDoh').value,
            doh_template: $('secDohTpl').value.trim(),
            proxy_mode: $('secProxyMode').value,
            proxy_server: $('secProxySrv').value.trim()
          }
        }).then(function () { showToast('安全与网络设置已保存'); });
      };
      $('btnRestartProfiles').onclick = function () {
        shu('restartProfiles').then(function () { showToast('配置档案已重启，代理/DoH 配置立即生效'); });
      };
      $('btnRunSiteCheck').onclick = function () {
        var u = state && state.tabs ? (state.tabs.find(function (t) { return t.id === state.activeTab; }) || {}).url || '' : '';
        if (!u.startsWith('http')) { showToast('当前标签不是 http(s) 网页，请先打开一个网站再体检'); return; }
        $('siteCheckRunning').textContent = '正在请求检测 ' + u + ' …';
        shu('siteCheck', { url: u });
      };
      $('btnClearData').onclick = function () { shu('clearBrowsingData').then(function () { showToast('Cookie、缓存、历史记录已清除'); }); };
      $('btnLoadAudit').onclick = function () {
        shu('getAuditLog').then(function (r) {
          $('auditBox').style.display = 'block';
          $('auditBox').textContent = (Array.isArray(r) && r.length) ? r.slice().reverse().map(function (x) { return typeof x === 'string' ? x : JSON.stringify(x); }).join('\n') : '审计日志暂为空（触发钓鱼拦截、下载拦截或权限拦截后会写入）';
        });
      };
    } else if (cat === 'adblock') {
      $('btnSaveRules').onclick = function () {
        shu('saveCustomRules', { text: $('customRulesArea').value }).then(function () { showToast('自定义规则已保存并立即生效'); });
      };
      $('btnAddSub').onclick = function () {
        var u = $('subUrlInp').value.trim();
        if (!u) { showToast('请填写订阅地址'); return; }
        $('subResultMsg').textContent = '正在后台下载订阅规则…';
        shu('addRuleSub', { url: u });
      };
      document.querySelectorAll('[data-rmsub]').forEach(function (b) {
        b.onclick = function () {
          shu('removeRuleSub', { url: b.getAttribute('data-rmsub') }).then(function () {
            refreshSettings().then(function () { renderSettings('adblock'); showToast('已删除订阅并重新编译规则'); });
          });
        };
      });
    } else if (cat === 'download') {
      $('btnSaveDlCfg').onclick = function () { patchSettings({ download_dir: $('dlDirInp').value.trim() }).then(function () { showToast('下载目录已保存'); }); };
      $('btnOpenDlDock').onclick = function () { closeSettings(); setTimeout(function () { shu('setDock', { mode: 'downloads' }); }, 80); };
      $('btnOpenSniffDock').onclick = function () { closeSettings(); setTimeout(function () { shu('setDock', { mode: 'sniff' }); }, 80); };
      $('btnOpenShotDir').onclick = function () { shu('openShotFolder'); };
    } else if (cat === 'extensions') {
      $('btnPickExt').onclick = function () { $('fileExtInput').click(); };
      $('btnInstallExtPath').onclick = function () {
        var p = $('extPathInp').value.trim();
        if (!p) { showToast('请输入扩展包路径'); return; }
        shu('installExtPath', { path: p }).then(function () {
          lastExtInstallResult = { ok: true };
          refreshSettings().then(function () { renderSettings('extensions'); });
        }).catch(function (e) {
          lastExtInstallResult = { ok: false, error: e.message };
          renderSettings('extensions');
        });
      };
      $('btnInstallExtStore').onclick = function () {
        var inp = $('extStoreInp').value.trim();
        if (!inp) { showToast('请输入商店链接或扩展 ID'); return; }
        showToast('正在后台下载商店扩展包…');
        shu('installExtFromStore', { input: inp });
      };
      document.querySelectorAll('[data-storetab]').forEach(function (b) {
        b.onclick = function () { closeSettings(); setTimeout(function () { shu('newTab', { url: b.getAttribute('data-storetab') }); }, 60); };
      });
      document.querySelectorAll('[data-exttog]').forEach(function (b) {
        b.onclick = function () {
          shu('toggleExt', { folder: b.getAttribute('data-exttog'), enable: b.getAttribute('data-en') === 'true' }).then(function () {
            refreshSettings().then(function () { renderSettings('extensions'); showToast('扩展启用状态已更新'); });
          });
        };
      });
      document.querySelectorAll('[data-extrm]').forEach(function (b) {
        b.onclick = function () {
          shu('removeExt', { folder: b.getAttribute('data-extrm') }).then(function () {
            refreshSettings().then(function () { renderSettings('extensions'); showToast('扩展已卸载'); });
          });
        };
      });
    } else if (cat === 'toolbox') {
      $('tbCustomShot').onclick = function () { closeSettings(); setTimeout(function () { shu('startCustomShot'); }, 120); };
      $('tbLongShot').onclick = function () { closeSettings(); setTimeout(function () { shu('startLongShot'); }, 120); };
      $('tbVisibleShot').onclick = function () { shu('captureVisible'); };
      $('tbPdf').onclick = function () { shu('printPdf'); };
      $('tbOpenShot').onclick = function () { shu('openShotFolder'); };
      $('tbFind').onclick = function () { closeSettings(); setTimeout(function () { shu('setFind', { open: true }); }, 80); };
      $('tbDevPanel').onclick = function () { closeSettings(); setTimeout(function () { toggleDev(true); }, 80); };
      $('tbDevtools').onclick = function () { shu('openDevTools'); };
      $('tbPrint').onclick = function () { shu('printPdf'); showToast('已生成 PDF 到下载目录（浏览器打印可在此窗口 Ctrl+P）'); };
      $('tbZoomIn').onclick = function () { shu('zoom', { delta: 0.1 }); };
      $('tbZoomOut').onclick = function () { shu('zoom', { delta: -0.1 }); };
      $('tbZoomReset').onclick = function () { shu('zoom', { value: 1 }); };
    }
  }

  // ---------------- 文件导入（FileReader 在 Shell 内读成文本/base64 发给 Rust） ----------------
  $('fileExtInput').addEventListener('change', function () {
    var f = $('fileExtInput').files[0];
    if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var dataUrl = String(rd.result || '');
      var b64 = dataUrl.split(',')[1] || '';
      shu('installExtBase64', { dataBase64: b64, filename: f.name }).then(function () {
        lastExtInstallResult = { ok: true };
        refreshSettings().then(function () { if (currentCat === 'extensions') renderSettings('extensions'); });
      }).catch(function (e) {
        lastExtInstallResult = { ok: false, error: e.message };
        refreshSettings().then(function () { if (currentCat === 'extensions') renderSettings('extensions'); });
      });
    };
    rd.readAsDataURL(f);
    $('fileExtInput').value = '';
  });

  $('fileBmInput').addEventListener('change', function () {
    var f = $('fileBmInput').files[0];
    if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      shu('importBookmarksHtml', { html: String(rd.result || '') }).then(function (r) {
        var msg = '导入完成：新增 ' + (r ? r.added : 0) + ' 个，当前书签库共 ' + (r ? r.total : 0) + ' 个。书签栏仍锁定 32px 高度与零间隙。';
        showToast(msg);
        refreshSettings().then(function () { renderSettings(currentCat); });
      }).catch(function (e) { showToast('导入书签失败：' + e.message); });
    };
    rd.readAsText(f, 'utf-8');
    $('fileBmInput').value = '';
  });

  // ---------------- 开发者面板（在网页下方展开） ----------------
  function toggleDev(force) {
    devOpen = typeof force === 'boolean' ? force : !devOpen;
    $('devPanel').style.display = devOpen ? 'flex' : 'none';
    $('btnDev').classList.toggle('active', devOpen);
    reportViewport();
    if (devOpen) refreshDevMeta();
  }

  function refreshDevMeta() {
    var code = '(function(){return JSON.stringify({url:location.href,title:document.title,charset:document.characterSet,lang:document.documentElement.lang,scripts:document.scripts.length,images:document.images.length,links:document.links.length,forms:document.forms.length,nodes:document.getElementsByTagName("*").length,ready:document.readyState,ua:navigator.userAgent,width:innerWidth,height:innerHeight});})()';
    shu('evalJs', { code: code });
  }

  // ---------------- 顶栏按钮与快捷键交互 ----------------
  $('brandBadge').onclick = function () { openSettings('appearance'); };
  $('btnNewTab').onclick = function () { shu('newTab', {}); };
  $('btnWinMin').onclick = function () { shu('winMin'); };
  $('btnWinMax').onclick = function () { shu('winMax'); };
  $('btnWinClose').onclick = function () { shu('winClose'); };
  var dragSpace = $('dragSpace');
  dragSpace.addEventListener('mousedown', function (e) { if (e.button === 0) shu('winDrag'); });
  dragSpace.addEventListener('dblclick', function () { shu('winMax'); });
  $('topbar').addEventListener('dblclick', function (e) { if (e.target.id === 'topbar') shu('winMax'); });

  $('navBack').onclick = function () { shu('back'); };
  $('navFwd').onclick = function () { shu('forward'); };
  $('navReload').onclick = function (e) { shu(e.shiftKey ? 'hardReload' : 'reload'); };
  $('navHome').onclick = function () { shu('home'); };
  document.querySelectorAll('#coreGroup .core-btn').forEach(function (b) {
    b.onclick = function () { shu('switchCore', { core: b.getAttribute('data-core') }); };
  });

  var composing = false;
  var omni = $('omniInput');
  omni.addEventListener('compositionstart', function () { composing = true; });
  omni.addEventListener('compositionend', function () { composing = false; });
  omni.addEventListener('keydown', function (e) {
    e.stopPropagation();
    if (composing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      var q = omni.value.trim();
      if (!q) return;
      var url;
      if (/^(https?:\/\/|about:|file:|data:)/i.test(q)) url = q;
      else if (!/\s/.test(q) && /^[a-z0-9一-龥.-]+\.[a-z]{2,}([\/:?#].*)?$/i.test(q)) url = 'https://' + q;
      else {
        var se = (lastSettings && lastSettings.search_engine) || 'https://www.bing.com/search?q=';
        url = se + encodeURIComponent(q);
      }
      shu('navigate', { url: url });
      omni.blur();
    } else if (e.key === 'Escape') {
      omni.blur();
    }
  });
  omni.addEventListener('blur', function () {
    var at = (state && state.tabs || []).find(function (t) { return t.id === state.activeTab; });
    omni.value = at ? (at.url && at.url.indexOf('app.shu.local/start.html') < 0 && at.url.indexOf('app.shu.local/nav.html') < 0 ? at.url : '') : '';
  });

  $('btnStar').onclick = function () { shu('toggleBookmark'); };
  $('btnDownloads').onclick = function () { shu('setDock', { mode: 'downloads' }); };
  $('btnSniff').onclick = function () { shu('setDock', { mode: 'sniff' }); };
  $('btnNight').onclick = function () { shu('executeAction', { name: 'nightToggle' }); };
  $('btnDev').onclick = function () { toggleDev(); };
  $('btnCloseDev').onclick = function () { toggleDev(false); };
  $('btnDevRefresh').onclick = function () { refreshDevMeta(); };
  $('btnOpenF12').onclick = function () { shu('openDevTools'); };
  $('btnEvalRun').onclick = function () {
    var code = $('evalInput').value.trim();
    if (!code) return;
    $('evalOut').textContent = '执行中…';
    shu('evalJs', { code: code });
  };
  $('evalInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('btnEvalRun').click(); e.stopPropagation(); });

  $('btnShot').onclick = function (e) {
    var rect = $('btnShot').getBoundingClientRect();
    openMenu([
      { id: 1, label: '自定义框选截图（在网页上鼠标拖拽选择）' },
      { id: 2, label: '长截图（自选起点与结束位置）' },
      { id: 3, label: '截取当前可视区' },
      { label: '-' },
      { id: 4, label: '网页导出 PDF' },
      { id: 5, label: '打开截图保存文件夹' }
    ], Math.round(e.screenX), Math.round(e.screenY)).then(function (sel) {
      if (sel === 1) shu('startCustomShot');
      else if (sel === 2) shu('startLongShot');
      else if (sel === 3) shu('captureVisible');
      else if (sel === 4) shu('printPdf');
      else if (sel === 5) shu('openShotFolder');
    });
  };

  $('btnMenu').onclick = function (e) {
    openMenu([
      { id: 1, label: '新建标签页 (Ctrl+T)' },
      { id: 2, label: '新建无痕标签 (Ctrl+Shift+N)' },
      { label: '-' },
      { id: 3, label: '设置与外观主题' },
      { id: 4, label: '规则库与广告拦截（在设置内）' },
      { id: 5, label: '工具箱（在设置内）' },
      { id: 6, label: '插件与扩展' },
      { label: '-' },
      { id: 7, label: '快捷键大全（关于）' },
      { id: 8, label: '打印网页为 PDF' },
      { label: '-' },
      { id: 9, label: '一键清除网页缓存（不退出登录）' },
      { id: 10, label: '清除浏览数据… (Ctrl+Shift+Delete)' }
    ], Math.round(e.screenX), Math.round(e.screenY)).then(function (sel) {
      if (sel === 1) shu('newTab', {});
      else if (sel === 2) shu('newTab', { incognito: true });
      else if (sel === 3) openSettings('appearance');
      else if (sel === 4) openSettings('adblock');
      else if (sel === 5) openSettings('toolbox');
      else if (sel === 6) openSettings('extensions');
      else if (sel === 7) openSettings('about');
      else if (sel === 8) shu('printPdf');
      else if (sel === 9) shu('clearBrowsingData', { cacheOnly: true, range: 'all' });
      else if (sel === 10) openClearDataModal(false);
    });
  };

  // ---------------- 清除缓存与浏览数据 ----------------
  var cdPrevOverlay = '';
  function openClearDataModal(cacheOnly) {
    cdPrevOverlay = (state && state.overlay) || '';
    $('cdStatus').textContent = '';
    $('cdCache').checked = true;
    $('cdHistory').checked = !cacheOnly;
    $('cdCookies').checked = false;
    $('cdSiteData').checked = false;
    $('cdDownloads').checked = false;
    $('clearDataModal').style.display = 'flex';
    if (cdPrevOverlay !== 'settings') shu('setOverlay', { mode: 'clearDataModal' });
  }
  function closeClearDataModal() {
    $('clearDataModal').style.display = 'none';
    if (cdPrevOverlay !== 'settings') shu('setOverlay', { mode: cdPrevOverlay || '' });
  }
  $('btnClearCache').onclick = function () {
    shu('clearBrowsingData', { cacheOnly: true, range: 'all' });
  };
  $('cdClose').onclick = closeClearDataModal;
  $('cdCancel').onclick = closeClearDataModal;
  $('cdOk').onclick = function () {
    var kinds = [];
    if ($('cdCache').checked) kinds.push('cache');
    if ($('cdHistory').checked) kinds.push('history');
    if ($('cdCookies').checked) kinds.push('cookies');
    if ($('cdSiteData').checked) kinds.push('siteData');
    if ($('cdDownloads').checked) kinds.push('downloads');
    if (!kinds.length) { $('cdStatus').textContent = '请至少勾选一项要清除的内容。'; return; }
    $('cdStatus').textContent = '正在清理…';
    shu('clearBrowsingData', { kinds: kinds, range: $('cdRange').value }).then(function () {
      closeClearDataModal();
    });
  };

  $('btnUseHttp').onclick = function () {
    var t = $('btnUseHttp').getAttribute('data-target') || '';
    if (t) shu('continueNavigation', { url: t });
  };
  $('btnHttpDismiss').onclick = function () {
    dismissedHttpTarget = $('btnUseHttp').getAttribute('data-target') || 'dismissed';
    $('httpBar').style.display = 'none';
    reportViewport();
  };

  $('btnCloseDock').onclick = function () { shu('setDock', { mode: '' }); };
  $('btnCloseSettings').onclick = function () { closeSettings(); };
  document.querySelectorAll('.set-nav-btn').forEach(function (b) {
    b.onclick = function () {
      currentCat = b.getAttribute('data-cat');
      refreshSettings().then(function () { renderSettings(currentCat); });
    };
  });

  $('findInput').addEventListener('keydown', function (e) {
    e.stopPropagation();
    if (e.key === 'Enter') shu('findInPage', { text: $('findInput').value, forward: !e.shiftKey });
    else if (e.key === 'Escape') shu('setFind', { open: false });
  });
  $('findPrev').onclick = function () { shu('findInPage', { text: $('findInput').value, forward: false }); };
  $('findNext').onclick = function () { shu('findInPage', { text: $('findInput').value, forward: true }); };
  $('findClose').onclick = function () { shu('setFind', { open: false }); };

  // Esc 关闭覆盖层/查找栏/全屏（在 Shell 内按键时）
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if ($('clearDataModal').style.display !== 'none') { closeClearDataModal(); return; }
    if ($('settingsOverlay').classList.contains('open')) { closeSettings(); return; }
    if (lastFindOpen) { shu('setFind', { open: false }); return; }
    if (devOpen) { toggleDev(false); return; }
    if (state && state.dock) { shu('setDock', { mode: '' }); }
  });

  // 下载列表与嗅探列表 1.5 秒定时刷新（保证进度条实时走动）
  setInterval(function () {
    if (state && (state.dock === 'downloads' || state.dock === 'sniff')) {
      shu('getState').then(function (s) { if (s) renderState(s); }).catch(function () {});
    }
  }, 1500);

  // ---------------- 接收 Rust 回包与事件 ----------------
  chrome.webview.addEventListener('message', function (ev) {
    var m = ev.data;
    if (!m) return;
    if (m.__shuRpcRes) {
      var p = pending[m.id];
      if (p) {
        delete pending[m.id];
        if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error || 'RPC 失败'));
      }
      return;
    }
    if (m.__shuEvent) {
      var n = m.name, d = m.data || {};
      if (n === 'state') renderState(d);
      else if (n === 'theme') {
        applyShellTheme(d.preset, d.night);
        if ($('settingsOverlay').classList.contains('open') && currentCat === 'appearance' && lastSettings) {
          lastSettings.branding.ui_preset = d.preset;
          lastSettings.branding.mode = d.night ? 'night' : 'day';
          renderSettings('appearance');
        }
      } else if (n === 'toast') showToast(d.text || '');
      else if (n === 'openClearDataModal') openClearDataModal(false);
      else if (n === 'clearDataDone') { if ($('cdStatus')) $('cdStatus').textContent = d.text || ''; }
      else if (n === 'shotDone') {
        showToast('截图已保存：' + (d.path || ''));
        if (d.path) { $('stRight').setAttribute('data-last-shot', d.path); }
      } else if (n === 'siteCheckResult') {
        lastSiteCheck = d;
        if ($('siteCheckResultBox')) $('siteCheckResultBox').innerHTML = renderSiteCheckHtml();
        if ($('siteCheckRunning')) $('siteCheckRunning').textContent = '检测完成';
      } else if (n === 'ruleSubResult') {
        lastRuleSubResult = d;
        if ($('settingsOverlay').classList.contains('open') && currentCat === 'adblock') {
          refreshSettings().then(function () { renderSettings('adblock'); });
        }
        showToast(d.ok ? '订阅规则更新成功' : ('订阅规则下载失败：' + (d.error || '')));
      } else if (n === 'extInstallResult') {
        lastExtInstallResult = d;
        refreshSettings().then(function () { if ($('settingsOverlay').classList.contains('open')) renderSettings('extensions'); });
        showToast(d.ok ? '扩展安装成功' : ('扩展安装失败：' + (d.error || '')));
      } else if (n === 'sniffDownloadResult') {
        lastSniffDownloadResult = d;
        showToast(d.ok ? ('嗅探下载完成：' + (d.path || '')) : ('嗅探下载失败：' + (d.error || '')));
      } else if (n === 'extensionsChanged') {
        if ($('settingsOverlay').classList.contains('open') && currentCat === 'extensions') refreshSettings().then(function () { renderSettings('extensions'); });
      } else if (n === 'f11Mode') {
        document.body.classList.toggle('f11-mode', !!d.on);
        reportViewport();
      } else if (n === 'videoFullscreen') {
        document.body.classList.toggle('video-fs', !!d.on);
      } else if (n === 'evalResult') {
        var raw = d.text || '';
        var val = raw;
        try { val = JSON.parse(raw); } catch (e1) {}
        var out = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
        var box = $('evalOut');
        if (box.textContent === '执行中…') box.textContent = out;
        else box.textContent = '>>> ' + $('evalInput').value + '\n' + out + '\n' + box.textContent;
        try {
          var obj = JSON.parse(out);
          if (obj && obj.url && obj.nodes) {
            $('devMeta').innerHTML = '<b style="color:var(--ink);">页面实时信息</b><br>' +
              '标题：' + esc(obj.title) + '<br>网址：' + esc(obj.url) + '<br>字符编码：' + esc(obj.charset) + '<br>文档语言：' + esc(obj.lang || '未声明') +
              '<br>页面状态：' + esc(obj.ready) + ' · 视口 ' + obj.width + '×' + obj.height +
              '<br>节点总数：' + obj.nodes + ' · 脚本 ' + obj.scripts + ' · 图片 ' + obj.images + '<br>链接 ' + obj.links + ' · 表单 ' + obj.forms +
              '<br><br><b style="color:var(--ink);">User-Agent</b><br>' + esc(obj.ua);
          }
        } catch (e2) {}
      }
    }
  });

  // 初始拉取一次状态与设置
  shu('getSettings').then(function (s) { lastSettings = s; applyShellTheme(s.branding.ui_preset, s.branding.mode === 'night'); }).catch(function () {});
  shu('getState').then(function (s) { if (s) renderState(s); }).catch(function () {});
  reportViewport();

  window.__shuApp = {
    shu: shu,
    openSettings: openSettings,
    closeSettings: closeSettings,
    openClearDataModal: openClearDataModal,
    closeClearDataModal: closeClearDataModal,
    renderSettings: function (c) { return refreshSettings().then(function () { renderSettings(c); }); },
    toggleDev: toggleDev,
    state: function () { return state; },
    lastSiteCheck: function () { return lastSiteCheck; },
    getSettingsCache: function () { return lastSettings; },
    setTheme: function (p, m) { return shu('setTheme', p ? { preset: p } : { mode: m }); },
    showToast: showToast
  };
})();
