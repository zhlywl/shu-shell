# 枢浏览器 shu-rs 交接文档（WorkBuddy / 后续开发者必读）

## 单一写入者与磁盘交接规则
- 同一时刻只允许一个执行者写本目录与运行 `shu-rs.exe`；交接前原执行者必须停止自检与测试进程（`Get-Process shu-rs` 为空）并列出未提交改动。
- 本机工程路径（用户 Windows）：`C:\Users\zhly\Doubao\chats\2026-12-13\new-chat\shu-rs`；GitHub 路径：`zhlywl/shu-shell` 仓库 `shu-rs/` 目录。
- 不要在未跑全量自检并 100% 通过前打包或发布；不交付存疑残次品。

## 编译（本机）
1. `node --check ui/app.js`
2. 加载 `.\scripts\env.ps1`（本机 MSVC/Rust 环境变量），执行 `cargo build --release`。
3. 产物默认在 `E:\cargo-target\shu-rs\release\shu-rs.exe`（由本地 `.cargo/config.toml` 指定 target-dir；GitHub CI 无此文件，默认 `target/release`）。

## 全量自检基线（当前 24 项）
- 运行：`$env:SHU_SELFTEST_OUT='<全新目录>'; Start-Process <exe> -ArgumentList '--selftest',"--user-data=<全新目录>" -PassThru`
- 全量约 105 秒，正常通过时退出码 0，`status.json` 为 `done:true, passed:24, failed:0`，报告 `selftest-report.json`（键 `items`）与本目录 `自检报告-明细.txt`。
- 截图用 `grab()` 内置 `force_foreground` + 临时 `HWND_TOPMOST`，避免豆包桌面端/WorkBuddy 窗口遮挡证据截图；跑完后仍需人工抽查关键截图。
- 报告字段（`selftest-report.json` → `items[]`）：`name/method/criteria/pass/actual/ms`。

## 关键架构约束（禁止回退）
- 正常浏览时激活标签宿主 `host_hwnd` 在 Shell 之上（`tab_above_shell_z`）；`overlay_mode` 非空时隐藏标签并把 Shell 置顶（清除浏览数据弹窗利用这一点避免被网页盖住）。
- 跨核切换旧控制器 `defer_close_controller` + 退役 HWND 延时回收，防 AV/RefCell 重入。
- 截图 `save_screen_bmp` 使用 `SRCCOPY | CAPTUREBLT` 且 `biHeight` 为负。
- 默认 `close_to_tray=false`、托盘常驻、隐藏自动静音、窗口不可见自动恢复看门狗。
- 兼容核/老标准核是 WebView2 的 UA 与独立 Profile 适配，非 Trident 二进制，文档不得夸大。

## 2.0.0 当前功能状态
- 四剖面手动切换 + 极速核标注「提示用谷歌浏览器/Chrome 打开就用此核」、8 套外壳主题、白天/夜间网页反色、紧凑书签栏 32px。
- 可选大图标网址导航主页：`ui/nav.html`（URL `https://app.shu.local/nav.html`），`settings.home_style` 默认 `classic`；`nav_layout` 支持 `url_search / hot / only_search / only_url`（另空白页模式页内处理）；`shuPage` 命令 `navGetState/navSetLayout/navSetEngine/navSetTiles/navResetTiles/navSearch/navUseClassic`。
- 清除缓存与浏览数据：`rpc "clearBrowsingData"`（`cacheOnly:true` 或 `kinds:["cache","history","cookies","siteData","downloads"]`，`range:hour|today|all`），`AppInner.last_clear_seq/last_clear_done_ms/last_clear_summary/last_clear_failed` 供测试等待异步完成；`rpc "openClearDataModal"` 通知 Shell 打开 `#clearDataModal`；`win32ui` 的 `clearData`（Ctrl+Shift+Delete）映射到打开弹窗。
- 报错页附近信息：`ui/error.html` 中 `window.__shuCharityResult` 仅在 `geoFailed=false` 且城市非空时显示 `#nearbyRightCard`；失败或 9 秒超时调用 `applyNearbyVisibility(false)` 隐藏右卡并将 `.err-two-col` 改单块居中。`events.rs` 主归属地接口失败自动尝试 `https://ipwho.is/`。
