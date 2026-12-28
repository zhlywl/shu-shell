# 枢浏览器 Rust 原生版（shu-rs 2.0.0）

这是「枢浏览器」的 **Rust 原生重构版**（不是 Electron）：外壳使用 Rust + Win32 原生窗口与自绘 HTML 外壳（WebView2 渲染外壳 UI），网页渲染使用系统 Microsoft Edge WebView2 多 Profile 环境。

- **Windows 便携包下载**：见仓库右侧 Releases（标签 `rust-v2.0.0`），下载后完整解压双击 `枢浏览器.exe` 运行。
- **与经典 Electron 版关系**：仓库根目录是旧 Electron 版工程，本目录 `shu-rs/` 是完全独立的 Rust 工程，不依赖 Node/Electron 打包。
- **详细功能说明**：见本目录 `使用说明.txt`。
- **自检报告**：见 `docs/自检报告-2.0.0.md`（本地实测 24/24 通过）。
- **交接与开发规范**：见 `HANDOFF.md`。

## 本机编译（Windows 10/11 x64）
依赖：Rust stable MSVC 工具链、Visual Studio Build Tools（C++ 桌面开发组件，含 MSVC linker 与 Windows SDK）、系统 WebView2 Runtime。

```powershell
cd shu-rs
cargo build --release
```

编译成功后，将 `target/release/shu-rs.exe` 改名为 `枢浏览器.exe`，并与 `WebView2Loader.dll`（位于 cargo 缓存 `webview2-com-sys-*/x64/WebView2Loader.dll`）、`使用说明.txt` 放在同一目录即可运行；也可直接运行：

```powershell
./scripts/restore-icons.ps1
./scripts/package-portable.ps1
```

`package-portable.ps1` 会自动寻找 `WebView2Loader.dll` 并输出带 SHA256 校验文件的便携 zip 到 `release-out/`。

## 全量自检（24 项自动化 GUI + 后端实测）

```powershell
$env:SHU_SELFTEST_OUT = "E:\temp\shu-selftest-out"
./target/release/shu-rs.exe --selftest --user-data=E:\temp\shu-selftest-ud
```

通过标准：`status.json` 为 `done=true, passed=24, failed=0` 且进程退出码为 `0`。
