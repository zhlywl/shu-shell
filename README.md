# 枢浏览器 / shu-shell

> **🦀 Rust 原生重构版 2.0.0 已上架（推荐）**：全新代码位于 [`shu-rs/`](./shu-rs) 子目录（Rust Win32 + WebView2，无 Electron 打包壳，便携 zip 不到 1 MB），本地全量自检 24/24 通过。
> - 直接下载 Windows x64 便携版：Release [`rust-v2.0.0`](https://github.com/zhlywl/shu-shell/releases/tag/rust-v2.0.0)（`shu-browser-2.0.0-rust-win-x64-portable.zip`，解压即用）。
> - 本地编译、四核说明、全量自检与 WorkBuddy 交接文档见 [`shu-rs/README.md`](./shu-rs/README.md)、[`shu-rs/HANDOFF.md`](./shu-rs/HANDOFF.md) 与 [`shu-rs/docs/自检报告-2.0.0.md`](./shu-rs/docs/自检报告-2.0.0.md)。
> - 以下为原 Electron 版（1.x）工程说明，源码保留在仓库根目录。

一个 Windows 桌面上跑的**多剖面浏览器壳**。参考手机端 Via 的思路：不把内核打进安装包，而是复用系统已有的渲染引擎，在壳这一层做模式切换、判定、缓存与加速。

> 这不是又一个 Chromium 分支。它是跑在 Electron 之上的浏览器外壳，所有"快"都来自壳这一层的调度方式，而不是改内核。

## 它解决什么问题

真实的网页世界不是一种标准：

- 现代站点（React/Vue 那一套）在 Blink 上最好
- 政企老系统按 IE11 写，UA 一换就白屏
- 更老的按 IE8 写，连 `addEventListener` 都没有
- 长文阅读页需要的是去掉侧栏的正文

手动切 UA 谁都会烦。这里做的是：**给定一个网址，自动判定它该在哪个剖面里跑，判定一次写进规则库，第二次同域直接 0ms 命中。**

四档剖面：

| 剖面 | 引擎 | UA | 会话分区 |
| --- | --- | --- | --- |
| 极速核 | Blink | 原样 | `persist:shu-core` |
| 兼容核 | Blink | IE11 | `persist:shu-compat` |
| 老标准核 | Blink | IE8 | `persist:shu-legacy` |
| 阅读核 | Blink + 正文提取 | 原样 | `persist:shu-read` |

## 核心设计

一句话：**所有会让人等的地方，都提前到用户还没等待的时候做；所有会让主线程卡的地方，都搬到不占主线程的地方。**

### 判定：证据 × 否决，不是加权求和

四个信号各有自己的量纲（白屏采样率、正文长度、节点数、表单可用性），加起来会互相淹没。所以评分是乘法：

```
score = 证据(文本 28 + body 18 + 节点 18 + 像素 22 + 表单 14) × Π 否决项
```

白屏、IE 告示、乱码、横向溢出这类"看到就不对"的特征，每个都会把分数按比例压下去。白屏 14 分、IE 告示 11 分、乱码 13 分、正常长文 77 分——判定不必精确到小数点，只要能把"坏的"压在及格线下。

判定一次写规则（30 天 TTL），同域第二次 0ms。

### 缓存：拦主文档，交付字节

`webRequest` 改 `Cache-Control` 在 Electron 里是死路（试过，已删）。真正可行的是 CDP `Fetch` 域拦主文档：命中新鲜副本就 `fulfillRequest` 直接把字节交回去，响应阶段 `getResponseBody` 存盘。

回访 476ms → 16ms。子资源同一套存储，图片单独一层（≤512KB，2000 份 / 200MB LRU）。

### 冻结与丢弃：把"开着的标签"和"在跑的标签"分开

- `Page.setWebLifecycleState = frozen` 真冻结后台页：95.6/86.8 周期 → 61.6/56.9
- 超过 `maxLiveTabs`（默认 10）卸掉最久未用的后台标签进程，切回按 URL 重载
- 13 个活视图 → 6，17 进程 → 10，1877MB → 1128MB（−40%）

### 预载与预连接

- **预载**：地址栏停手 260ms 就开始下这个页面，回车时直接接管；代价大，所以有开关
- **预连接**：敲出域名 140ms 就握手（DNS + TCP + TLS），只握手不下内容；代价小，每次都发

两者独立开关。预连接省的是首字节前的两个往返，国内容器 20–60ms，跨境 150–300ms。

### 广告拦截：三层，且只走 O(1) 路径

不学 uBlock 把十万条规则编译成正则逐条跑——那省下的带宽会赔进 CPU。

1. 内置广告域名表（后缀精确匹配）
2. 明确的广告路径（`/ads/`、`/adserver/` 这类）
3. 订阅规则（ABP 文本压成"域名后缀集合 + 路径片段集合"）

匹配成本从 2.3µs 一路压：

- 视频分片（`.ts/.m4s/...`）第一条正则就放行，**29.7×**（一集 600 分片 1.40ms → 0.047ms）
- 元素隐藏（`##`）不跑 JS，拼成一张 CSS 交给 `insertCSS`，由 Blink 的 C++ 样式引擎匹配
- 订阅更新走 `If-None-Match` / `If-Modified-Since`，304 就不重下不重解析（anti-AD 2.1MB：9236ms → 262ms，**35×**）

例外规则 `@@` 严格优先于一切拦截，包括内置表——这是用户救回误杀站点的最后手段。

### 规则解析搬出主线程

2MB 网表在主线程解析要一百多毫秒，这期间窗口点不动。丢进 `worker_threads`：

| 样本 | 同步解析 / 最大停顿 | worker 解析 / 最大停顿 |
| --- | --- | --- |
| 0.48 MB | 76ms / **36ms** | 133ms / **6ms** |
| 1.00 MB | 121ms / **81ms** | 167ms / **8ms** |

总耗时略长，但主线程几乎不停顿。

## 功能清单

- 四档剖面按钮，一键手动切换（手动优先于自动判定）
- 自动判定 + 规则库（可编辑、可看命中次数、30 天 TTL）
- 启动页可设多个（上限 12），依次打开
- 收藏栏（`Ctrl`/中键新标签打开）
- 下载：统一内置下载条，不弹系统另存为；下载目录可在设置里改
- 下载保护：识别"高速下载/下载器/一键安装"这类诱导按钮并隐藏，原位换成绿色「普通下载」
- 广告拦截：三层规则 + 可订阅（内置 anti-AD / EasyList China / EasyPrivacy）+ 元素隐藏 + 不拦名单 + **拦截台账**（每条拦了什么、因为哪条规则）+ **试一条网址**
- 工具箱八件：查看源码、强制刷新、无图模式、深色、缩放、快照、清缓存、导出规则
- 外观：五套配色预设 + 自定义三色 + Logo 字
- 首页「常去」：按 `次数 × 7天半衰期衰减` 排序，不是朴素计数
- 二级页面默认同窗新标签，不弹新窗口
- 扩展：`.crx`（Chrome / Edge）与 `.xpi`（Firefox）直接装入，MV2 / MV3 / Firefox 三种后台形态都跑得起来
- 鼠标手势（12 条内置 + 可自定义映射）、快捷键、超级拖拽（拖链接开新标签 / 拖文字去搜）
- 页内查找 `Ctrl+F`、双击或中键关标签、标签右键菜单（关闭其他/右侧、静音、复制地址）
- 书签管理与导入导出（吃 Chrome / Edge / Firefox / 搜狗 / QQ / 360 的 HTML）
- 截图（可视区 / 整页）、代理（跟随系统 / 直连 / 自定义）、老板键
- 启动恢复：上次的标签自动接回来（`restoreSession`，可关；URL 序列不变就不写盘）
- 无痕标签 `Ctrl+Shift+N`：走内存分区 `ghost`，Cookie / 缓存 / 本地存储全在内存，
  关掉即焚；这类标签同时**不读写网页本地副本**，磁盘上不留痕
- 清除痕迹 `Ctrl+Shift+Delete`：四套分区缓存 + Cookie/存储、网页副本、快照、使用记录，逐项报数
- 标签悬停预览：停 0.4 秒出缩略图，缩到 420 宽再编码，30 秒内不重复截，只在标签栏生效
- 资源嗅探（1.10.0，默认关）：工具箱里列出当前页已经加载出来的明文流（mp4 / webm / mp3 / m4a / m3u8），
  直链交给下载条，m3u8 先读清单再按顺序合并分片；检测到 EME 加密或 `#EXT-X-KEY` 的资源一律不提供下载，
  DASH（.mpd）只登记不给下——**只嗅明文、不碰 DRM、不做解密**

### 1.10.0 资源嗅探怎么做的

| 层 | 做法 | 为什么这么做 |
| --- | --- | --- |
| 网络事件 | 每条 guest 单独走 CDP `Network.responseReceived` | `session.webRequest` 是按会话广播的，拿不到标签身份，多标签同时播就分不清归属 |
| 归类 | mime 优先、扩展名兜底，判 video / audio / hls / dash | 有些站点 mime 写 `application/octet-stream`，只看 mime 会漏 |
| 加密判定 | 页面侧 EME 探针 + m3u8 的 `#EXT-X-KEY` 检查 | DRM 不是"下载下来就能播"，给按钮等于骗人；写死在代码里，不靠界面自觉 |
| 探针落地时机 | `Page.addScriptToEvaluateOnNewDocument`（首个脚本之前） | 播放器常在解析阶段就问密钥系统，等到 dom-ready 再包 `requestMediaKeySystemAccess` 已经晚了 |
| 下载 | 直链走已有下载接管；HLS 顺序取片写单一 `.ts`，失败删半截文件 | 一个可播的单文件比一堆分片有用；半截文件比没有更糟 |
| 开销 | 默认关；关着不挂 Network 域、不注入探针 | 不用的功能不该占一次调试连接 |

已知边界：标签的**第一次**导航可能赶不上"首个脚本之前"的注入（webview 已开始加载才轮到主进程挂钩），
这时页面在解析阶段同步调 EME 会漏判；播放器在点击播放后再问密钥（绝大多数站点如此）都能抓到。

## 跑起来

```bash
npm install
npm start
```

Windows 便携版构建：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-win.ps1
```

脚本会复制 `node_modules/electron/dist` → 删 `default_app.asar` → 塞 `resources/app` → 改名 `枢浏览器.exe`。产物在 `dist/`。

## 测试

没有单测框架，全部是"起真窗口 + 真导航 + 读真数字"的端到端脚本。先起壳：

```bash
# Linux 无头
xvfb-run -a -s "-screen 0 1440x900x24" ./node_modules/electron/dist/electron . \
  --no-sandbox --user-data-dir=/tmp/prof --remote-debugging-port=9333
```

再跑慢速源与各套验收：

```bash
node test/slow.js 28124 400          # 400ms 延迟的本地慢站

node test/ttl-check.js 9333          # 文档缓存回访
node test/v11-check.js 9333 28124    # 剖面按钮/外观
node test/v12-check.js 9333 28124    # 收藏栏/下载条/下载保护
node test/subs-check.js 9333 28124   # 订阅
node test/hits-check.js 9333 28124   # 拦截台账
node test/cos-check.js 9333 28124    # 元素隐藏/媒体放行
node test/cond-check.js 9333         # 304 增量更新
node test/exc-check.js 9333          # ABP 例外
node test/pre-check.js 9333          # 预连接
```

微基准：

```bash
node test/bench-match.js    # 匹配成本
node test/bench-block.js    # 解析时的主线程停顿
```

## 目录

```
main.js              主进程：分区、判定、缓存、拦截、下载、IPC
preload.js           contextBridge 暴露的 window.shu
engine/
  probe.js           像素/文本/表单探针与评分
  rules.js           域名规则库
  docstore.js        主文档与子资源字节缓存
  adblock.js         三层拦截 + 台账
  adbsub.js          ABP 解析 + 元素隐藏 + 例外
  parse-worker.js    规则解析 worker
  guard.js           下载诱导按钮清理
  usage.js           常去站点（时间衰减）
  settings.js        设置读写与校验
renderer/
  index.html         壳界面
  app.js             标签、模式、缓存调度
  start.html         起始页
docs/ARCHITECTURE.md 设计与踩坑全记录（十八节）
test/                端到端验收脚本与本地慢速源
scripts/             Windows 打包
```

## 已知边界

- **不是三内核**。PC 上没有第三个能嵌的独立内核；"兼容/老标准"两个剖面是 Blink + UA 隔离，不是真的 IE。真双核（WebView2 + `IWebBrowser2`）留了 `open:ie` 接缝，没做。
- **缓存是明文的**。文档缓存把页面正文落盘（含搜索页、含登录态页面的 HTML）。介意的话把该域名 TTL 设 0，或整体关掉。
- **100 倍要说清楚是哪一段**。换内核变不出 100 倍；能做到的是把等待从关键路径上挪走（回访 476ms → 16ms、热路径匹配 29.7×、订阅更新 35×）。这些数字都能在 `test/` 里复现，不能复现的我不写。
- 便携版解压即用，没做安装包与自动更新。

## 许可

自用项目，未选许可证。要用请开 issue 说一声。
