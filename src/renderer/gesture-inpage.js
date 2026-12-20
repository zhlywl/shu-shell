/**
 * 页面内鼠标手势（由主进程在 dom-ready 时注入到网页里，不是 preload）。
 *
 * 为什么走注入：webview 的 preload 属性在实测里没有执行（页面里连标记都没有），
 * 而「接管 window.open」「悬停预载」用的都是 Runtime.addBinding + evaluate 这套，
 * 已经验证过在 guest 里稳定可用，手势就复用同一条路。
 *
 * 页面这侧只负责「认手势 + 画轨迹」，认出来调用 __shuGesture('动作名')，
 * 主进程再转给界面执行，网络与渲染都不参与。
 */

(function () {
  if (window.__shuGestureBound) return 1;
  window.__shuGestureBound = true;

  var STEP = 28;
  var pts = [];
  var anchor = null;
  var seq = [];
  var down = false;
  var canvas = null;
  var suppressUntil = 0;

  function on() {
    return window.__shuGestureOn !== false;
  }
  function color() {
    return window.__shuGestureColor || '#9c6b2f';
  }

  function ensureCanvas() {
    if (canvas && canvas.isConnected) return canvas;
    canvas = document.createElement('canvas');
    canvas.id = '__shu_gesture';
    var s = canvas.style;
    s.position = 'fixed';
    s.left = '0';
    s.top = '0';
    s.width = '100%';
    s.height = '100%';
    s.zIndex = '2147483647';
    s.pointerEvents = 'none';
    s.display = 'none';
    (document.body || document.documentElement).appendChild(canvas);
    return canvas;
  }

  function paint() {
    var c = ensureCanvas();
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = Math.max(1, window.innerWidth);
    var h = Math.max(1, window.innerHeight);
    if (c.width !== Math.floor(w * dpr) || c.height !== Math.floor(h * dpr)) {
      c.width = Math.floor(w * dpr);
      c.height = Math.floor(h * dpr);
    }
    var g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (pts.length < 2) return;

    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(0,0,0,0.18)';
    g.lineWidth = 7;
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (var i = 1; i < pts.length; i += 1) g.lineTo(pts[i][0], pts[i][1]);
    g.stroke();

    g.strokeStyle = color();
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (var j = 1; j < pts.length; j += 1) g.lineTo(pts[j][0], pts[j][1]);
    g.stroke();

    g.fillStyle = color();
    g.beginPath();
    g.arc(pts[0][0], pts[0][1], 4.2, 0, Math.PI * 2);
    g.fill();
  }

  function show() {
    var c = ensureCanvas();
    if (c.style.display !== 'block') c.style.display = 'block';
    paint();
  }

  function hide() {
    if (!canvas || !canvas.isConnected) return;
    var g = canvas.getContext('2d');
    if (g) g.clearRect(0, 0, canvas.width, canvas.height);
    canvas.style.display = 'none';
  }

  function dirName(dx, dy) {
    var ax = Math.abs(dx);
    var ay = Math.abs(dy);
    if (ax > ay * 2) return dx > 0 ? 'R' : 'L';
    if (ay > ax * 2) return dy > 0 ? 'D' : 'U';
    var h = dx > 0 ? 'R' : 'L';
    var v = dy > 0 ? 'D' : 'U';
    return ax >= ay ? h + v : v + h;
  }

  function pushPoint(x, y) {
    pts.push([x, y]);
    if (!anchor) {
      anchor = [x, y];
      return;
    }
    var dx = x - anchor[0];
    var dy = y - anchor[1];
    if (Math.sqrt(dx * dx + dy * dy) < STEP) return;
    var d = dirName(dx, dy);
    if (seq[seq.length - 1] !== d) seq.push(d);
    anchor = [x, y];
  }

  var TABLE = [
    ['L', 'back'],
    ['R', 'forward'],
    ['U', 'top'],
    ['D', 'bottom'],
    ['dr', 'closeTab'],
    ['rd', 'closeTab'],
    ['ur', 'newTab'],
    ['ru', 'newTab'],
    ['ud', 'reload'],
    ['du', 'reload'],
    ['lr', 'reopen'],
    ['rl', 'reopen'],
  ];

  function resolve(sequence) {
    // 用户自己定的映射优先：设置里填的 pattern（lr / dr / ud...）压过内置表
    var map = window.__shuGestureMap || null;
    var s = sequence.join('').toLowerCase();
    if (!s) return '';
    if (map) {
      if (map[s]) return map[s];
      var m2 = s.slice(0, 1) + s.slice(-1);
      if (map[m2]) return map[m2];
      var m1 = s.slice(-1);
      if (map[m1]) return map[m1];
    }
    // 只取首尾两段：用户画长一点、中间抖两下，不该判失败
    for (var i = 0; i < TABLE.length; i += 1) if (TABLE[i][0] === s) return TABLE[i][1];
    var two = s.slice(0, 1) + s.slice(-1);
    for (var k = 0; k < TABLE.length; k += 1) if (TABLE[k][0] === two) return TABLE[k][1];
    var one = s.slice(-1);
    for (var m = 0; m < TABLE.length; m += 1) if (TABLE[m][0] === one) return TABLE[m][1];
    return '';
  }

  document.addEventListener(
    'mousedown',
    function (e) {
      if (!on() || e.button !== 2) return;
      down = true;
      pts = [[e.clientX, e.clientY]];
      anchor = [e.clientX, e.clientY];
      seq = [];
    },
    true,
  );

  document.addEventListener(
    'mousemove',
    function (e) {
      if (!down) return;
      pushPoint(e.clientX, e.clientY);
      show();
    },
    true,
  );

  document.addEventListener(
    'mouseup',
    function (e) {
      if (!down || e.button !== 2) return;
      down = false;
      var moved = pts.length > 1;
      var act = moved ? resolve(seq) : '';
      hide();
      if (act === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
      else if (act === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
      else if (act && typeof window.__shuGesture === 'function') {
        suppressUntil = Date.now() + 800;
        try {
          window.__shuGesture(act);
        } catch (err) {
          /* ignore */
        }
      } else if (moved) {
        suppressUntil = Date.now() + 400;
      }
      pts = [];
      seq = [];
      anchor = null;
    },
    true,
  );

  document.addEventListener(
    'contextmenu',
    function (e) {
      if (down || Date.now() < suppressUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );

  window.addEventListener('blur', function () {
    if (down) {
      down = false;
      hide();
    }
  });

  /* ---------------- 超级拖拽：拖链接开新标签，拖文字去搜 ---------------- */
  /*
   * 第一版用 mousedown + mousemove 自己算位移，实机不成立：
   * Chrome 一旦认定要拖，就接管了指针，不再给页面 mousemove/mouseup，
   * 于是「拖完松手」这一步永远等不到。改成顺着原生拖拽走：
   * dragstart 记下来源，dragover 允许放下，drop 里取地址，dragend 收尾。
   */
  var dragSrc = null;

  function dragOn() {
    return window.__shuDragOn !== false;
  }

  function send(kind, value) {
    if (typeof window.__shuDrag !== 'function') return;
    try {
      window.__shuDrag(JSON.stringify({ kind: kind, value: value }));
    } catch (err) {
      /* ignore */
    }
  }

  function closestLink(el) {
    var t = el;
    while (t && t.nodeType === 1) {
      if (t.tagName === 'A' && t.href) return t;
      if (t === document.body) return null;
      t = t.parentNode;
    }
    return null;
  }

  function editable(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return !!(el.isContentEditable || (el.closest && el.closest('[contenteditable=""],[contenteditable="true"]')));
  }

  document.addEventListener(
    'dragstart',
    function (e) {
      if (!dragOn()) return;
      var a = closestLink(e.target);
      var text = '';
      try {
        text = String((window.getSelection && window.getSelection().toString()) || '').trim();
      } catch (err) {
        text = '';
      }
      if (!a && !text) {
        dragSrc = null;
        return;
      }
      dragSrc = a ? { href: String(a.href || '') } : { text: text.slice(0, 300) };
    },
    true,
  );

  document.addEventListener(
    'dragover',
    function (e) {
      if (!dragSrc || !e.dataTransfer) return;
      // 不拦这一下，Chrome 就不认这里是可放区域，drop 根本不会来
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    true,
  );

  document.addEventListener(
    'drop',
    function (e) {
      if (!dragSrc) return;
      var d = dragSrc;
      dragSrc = null;
      // 拖进输入框是想粘贴，不是想搜索
      if (editable(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (d.href) send('link', d.href);
      else if (d.text) send('text', d.text);
    },
    true,
  );

  document.addEventListener(
    'dragend',
    function () {
      dragSrc = null;
    },
    true,
  );

  return 1;
})();
