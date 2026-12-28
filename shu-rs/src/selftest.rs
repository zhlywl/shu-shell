#![allow(dead_code, unused_variables, unused_must_use)]
use crate::app::*;
use crate::util;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::OnceLock;
use std::task::{Context, Poll, Wake, Waker};
use std::time::{Duration, Instant};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::ExecuteScriptCompletedHandler;
use windows::core::PCWSTR;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

pub const ST_TIMER_ID: usize = 777;
const RES_MAP_CAP: usize = 4096;

thread_local! {
    static RES_MAP: RefCell<HashMap<u64, String>> = RefCell::new(HashMap::new());
    static TOK_SEQ: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
}

// ---------- 定时器驱动的轻量协程（每次 poll 返回 Pending，回到正常 GetMessageW 循环，零嵌套消息泵） ----------
struct YieldOnce(bool);
impl Future for YieldOnce {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.0 { Poll::Ready(()) } else { self.0 = true; cx.waker().wake_by_ref(); Poll::Pending }
    }
}
async fn yield_once() { YieldOnce(false).await }

async fn sleep_a(ms: u64) {
    let end = Instant::now() + Duration::from_millis(ms);
    let mut n = 0u32;
    while Instant::now() < end {
        n += 1;
        if n % 100 == 1 { dbg_step(&format!("sleep_a({}) iter {} left_ms={}", ms, n, end.saturating_duration_since(Instant::now()).as_millis())); }
        yield_once().await;
    }
}

async fn wait_until_a<F: FnMut() -> bool>(timeout_ms: u64, mut cond: F) -> bool {
    let end = Instant::now() + Duration::from_millis(timeout_ms);
    let mut n = 0u32;
    while Instant::now() < end {
        n += 1;
        if n % 100 == 1 { dbg_step(&format!("wait_until_a({}) iter {} left_ms={}", timeout_ms, n, end.saturating_duration_since(Instant::now()).as_millis())); }
        if cond() { dbg_step(&format!("wait_until_a({}) DONE true at iter {}", timeout_ms, n)); return true; }
        yield_once().await;
    }
    dbg_step(&format!("wait_until_a({}) DONE false timeout after {} iters", timeout_ms, n));
    cond()
}

struct NoopW;
impl Wake for NoopW {
    fn wake(self: std::sync::Arc<Self>) {}
    fn wake_by_ref(self: &std::sync::Arc<Self>) {}
}
fn noop_waker() -> Waker { Waker::from(std::sync::Arc::new(NoopW)) }

thread_local! {
    static TEST_FUT: RefCell<Option<Pin<Box<dyn Future<Output = ()>>>>> = const { RefCell::new(None) };
}

fn util_wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
fn tab_above_shell_z(app: &Shared) -> bool {
    let (main, tab_host, shell_host, ov) = read_app(app, |b| {
        (b.hwnd, b.active_tab_ref().map(|t| t.host_hwnd).unwrap_or_default(), b.shell_host_hwnd, b.overlay_mode.clone())
    });
    if tab_host.0 == std::ptr::null_mut() || shell_host.0 == std::ptr::null_mut() { return false; }
    unsafe {
        let mut cur = windows::Win32::UI::WindowsAndMessaging::GetWindow(main, windows::Win32::UI::WindowsAndMessaging::GW_CHILD).unwrap_or_default();
        let mut order: Vec<HWND> = Vec::new();
        for _ in 0..32 {
            if cur.0 == std::ptr::null_mut() { break; }
            order.push(cur);
            cur = windows::Win32::UI::WindowsAndMessaging::GetWindow(cur, windows::Win32::UI::WindowsAndMessaging::GW_HWNDNEXT).unwrap_or_default();
        }
        let ti = order.iter().position(|h| *h == tab_host);
        let si = order.iter().position(|h| *h == shell_host);
        match (ti, si) {
            (Some(a), Some(b)) if ov.is_empty() => a < b,
            (Some(a), Some(b)) => b < a,
            _ => false,
        }
    }
}

fn dbg_step(_msg: &str) {}


fn start_eval(wv: &ICoreWebView2, js: &str) -> u64 {
    let tok = TOK_SEQ.with(|c| { let v = c.get(); c.set(v + 1); v });
    RES_MAP.with(|r| { let mut m = r.borrow_mut(); if m.len() > RES_MAP_CAP { m.clear(); } });
    unsafe {
        let code = util_wide(js);
        let _ = wv.ExecuteScript(PCWSTR(code.as_ptr()), &ExecuteScriptCompletedHandler::create(Box::new(move |err, res| {
            let val = match err {
                Ok(()) => res,
                Err(e) => format!("\"JSERR:{}\"", e.message()),
            };
            RES_MAP.with(|r| { r.borrow_mut().insert(tok, val); });
            Ok(())
        })));
    }
    tok
}

fn decode_js_val(raw: &str) -> Value {
    let v: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    if let Value::String(s) = &v {
        if let Ok(inner) = serde_json::from_str::<Value>(s) {
            if !inner.is_null() { return inner; }
        }
    }
    v
}

async fn eval_a(wv: ICoreWebView2, js: &str) -> Value {
    let tok = start_eval(&wv, js);
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(s) = RES_MAP.with(|r| r.borrow_mut().remove(&tok)) { return decode_js_val(&s); }
        if Instant::now() > deadline { return Value::Null; }
        yield_once().await;
    }
}

async fn shell_val(app: &Shared, js: &str) -> Value {
    let wv = read_app(app, |b| b.shell_wv.clone());
    match wv { Some(w) => eval_a(w, js).await, None => Value::Null }
}
async fn tab_val(app: &Shared, js: &str) -> Value {
    let wv = read_app(app, |b| b.active_wv());
    match wv { Some(w) => eval_a(w, js).await, None => Value::Null }
}
async fn tab_exec(app: &Shared, js: &str) { let _ = tab_val(app, js).await; }
async fn shell_exec(app: &Shared, js: &str) { let _ = shell_val(app, js).await; }

fn active_url(app: &Shared) -> String {
    read_app(app, |b| b.active_tab_ref().map(|t| {
        let ws = t.wv.as_ref().map(wv_source).unwrap_or_default();
        if ws.starts_with("http") { ws } else { t.url.clone() }
    }).unwrap_or_default())
}
fn active_wv_source(app: &Shared) -> String {
    read_app(app, |b| b.active_tab_ref().and_then(|t| t.wv.as_ref()).map(wv_source).unwrap_or_default())
}
async fn wait_wv_url_contains(app: &Shared, sub: &str, timeout_ms: u64) -> bool {
    wait_until_a(timeout_ms, || active_wv_source(app).contains(sub)).await
}
async fn wait_core_ready(app: &Shared, core: &str) -> bool {
    wait_until_a(30000, || read_app(app, |b| b.active_tab_ref().map(|t| t.core == core && t.wv.is_some() && t.controller.is_some()).unwrap_or(false))).await
}
fn shu_set_dock_empty(app: &Shared) {
    with_app(app, |b| b.dock_mode.clear());
    push_shell_state(app);
}
fn hex_to_rgb_str(hex: &str) -> String {
    let s = hex.trim_start_matches('#');
    format!("rgb({}, {}, {})", u8::from_str_radix(&s[0..2], 16).unwrap_or(0), u8::from_str_radix(&s[2..4], 16).unwrap_or(0), u8::from_str_radix(&s[4..6], 16).unwrap_or(0))
}

// ---------------- 崩溃 minidump（若真实原生异常则保留证据） ----------------
#[repr(C)]
struct MiniDumpExceptionInfo { thread_id: u32, exception_ptrs: *mut std::ffi::c_void, client_ptrs: i32 }
#[link(name = "kernel32")]
extern "system" {
    fn SetUnhandledExceptionFilter(f: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn GetCurrentProcess() -> isize;
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentThreadId() -> u32;
    fn CreateFileW(name: *const u16, access: u32, share: u32, sa: *mut std::ffi::c_void, disp: u32, flags: u32, templ: isize) -> isize;
}
#[link(name = "dbghelp")]
extern "system" {
    fn MiniDumpWriteDump(h_proc: isize, pid: u32, h_file: isize, dump_type: u32, ex_info: *const MiniDumpExceptionInfo, user_stream: *const std::ffi::c_void, cb: *const std::ffi::c_void) -> i32;
}
unsafe extern "system" fn crash_filter(info: *mut std::ffi::c_void) -> i32 {
    let out = OUT_DIR_GLOBAL.get().cloned().unwrap_or_else(|| PathBuf::from(".")).join("crash.dmp");
    let wp = util_wide(&out.to_string_lossy());
    let hf = CreateFileW(wp.as_ptr(), 0x40000000, 0, std::ptr::null_mut(), 2, 0x80, 0);
    if hf != -1 && hf != 0 {
        let mei = MiniDumpExceptionInfo { thread_id: GetCurrentThreadId(), exception_ptrs: info, client_ptrs: 0 };
        let _ = MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), hf, 0x2, &mei, std::ptr::null(), std::ptr::null());
    }
    std::process::exit(0xC0000005u32 as i32);
}

static OUT_DIR_GLOBAL: OnceLock<PathBuf> = OnceLock::new();

// ---------------- 本地离线测试靶站 ----------------
fn write_http_resp(stream: &mut TcpStream, status: &str, ct: &str, extra_hdrs: &str, body: &[u8]) {
    let hdr = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\n{}\r\n",
        status, ct, body.len(), extra_hdrs
    );
    let _ = stream.write_all(hdr.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}
fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
fn handle_main_client(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(4)));
    let mut buf = vec![0u8; 16384];
    let mut got = Vec::new();
    loop {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                got.extend_from_slice(&buf[..n]);
                if got.windows(4).any(|w| w == b"\r\n\r\n") || got.len() > 16384 { break; }
            }
        }
    }
    let text = String::from_utf8_lossy(&got).to_string();
    let first_line = text.lines().next().unwrap_or("");
    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
    let ua = text.lines().find_map(|l| {
        if l.to_ascii_lowercase().starts_with("user-agent:") { Some(l[11..].trim().to_string()) } else { None }
    }).unwrap_or_default();

    if path.starts_with("/ua") {
        let html = format!("<!doctype html><html><head><meta charset='utf-8'><title>UA检测页</title></head><body style='background:#fff;color:#000'><h3>UA</h3><pre id='ua'>{}</pre></body></html>", html_esc(&ua));
        write_http_resp(&mut stream, "200 OK", "text/html; charset=utf-8", "", html.as_bytes());
    } else if path.starts_with("/long") {
        let html = r#"<!doctype html><html><head><meta charset="utf-8"><title>长页与媒体嗅探测试</title></head>
<body style="margin:0;background:#ffffff;color:#111;">
<div style="height:40px;font-size:20px;padding:12px;background:#e2e8f0;">长截图顶部 TOP-BANNER</div>
<video id="v" src="/media.mp4" muted preload="auto" style="width:320px;height:40px;"></video>
<div id="tall" style="height:6000px;background:repeating-linear-gradient(180deg,#ffffff 0px,#ffffff 98px,#bfdbfe 98px,#bfdbfe 100px);padding:40px 20px;">
<h1 style="color:#111;">长页面测试正文区域</h1>
</div>
<script>fetch('/live.m3u8').then(function(r){return r.text()}).catch(function(){});</script>
</body></html>"#;
        write_http_resp(&mut stream, "200 OK", "text/html; charset=utf-8", "", html.as_bytes());
    } else if path.starts_with("/media.mp4") {
        let mut bytes = vec![0u8; 8192];
        bytes[4..8].copy_from_slice(b"ftyp");
        write_http_resp(&mut stream, "200 OK", "video/mp4", "", &bytes);
    } else if path.starts_with("/live.m3u8") {
        write_http_resp(&mut stream, "200 OK", "application/vnd.apple.mpegurl", "", b"#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg0.ts\n#EXT-X-ENDLIST\n");
    } else if path.starts_with("/download") {
        let bytes: Vec<u8> = (0..262144u32).map(|i| (i % 251) as u8).collect();
        write_http_resp(&mut stream, "200 OK", "application/octet-stream", "Content-Disposition: attachment; filename=\"shu-dl-test.bin\"\r\n", &bytes);
    } else if path.starts_with("/secgood") {
        write_http_resp(&mut stream, "200 OK", "text/html", "X-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'self'\r\n", b"<html><body>sec</body></html>");
    } else {
        let html = r#"<!doctype html><html><head><meta charset="utf-8"><title>白天基准页</title></head>
<body style="background:#ffffff;color:#111111;margin:0;padding:20px;font-family:sans-serif;">
<h1 id="whiteTitle" style="color:#111111;">白天基准页：文字与底色对照</h1>
<p style="color:#222222;">这一段用于验证夜间模式反色与切回白天后无黑色残留。</p>
<a id="dlLink" href="/download" download>下载测试文件</a>
</body></html>"#;
        write_http_resp(&mut stream, "200 OK", "text/html; charset=utf-8", "", html.as_bytes());
    }
}
fn handle_dual_client(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(4)));
    let mut first = [0u8; 1];
    if stream.peek(&mut first).unwrap_or(0) == 0 { let _ = stream.read(&mut first); }
    if first[0] == 0x16 {
        let _ = stream.shutdown(std::net::Shutdown::Both);
        return;
    }
    let mut buf = [0u8; 2048];
    let _ = stream.read(&mut buf);
    let html = "<!doctype html><html><head><meta charset='utf-8'><title>HTTP兜底页</title></head><body style='background:#fff;color:#111'><h1 id='httpOkTitle'>HTTP 兜底成功</h1><p id='httpMark'>PLAIN_HTTP_OK</p></body></html>";
    write_http_resp(&mut stream, "200 OK", "text/html; charset=utf-8", "", html.as_bytes());
}
fn start_servers() -> (u16, u16) {
    let l1 = TcpListener::bind("127.0.0.1:0").unwrap();
    let p1 = l1.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l1.incoming() {
            if let Ok(st) = s { std::thread::spawn(move || handle_main_client(st)); }
        }
    });
    let l2 = TcpListener::bind("127.0.0.1:0").unwrap();
    let p2 = l2.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l2.incoming() {
            if let Ok(st) = s { std::thread::spawn(move || handle_dual_client(st)); }
        }
    });
    (p1, p2)
}

// ---------------- 截图辅助 ----------------
unsafe fn save_screen_bmp(hwnd: HWND, path: &Path) -> Result<(), String> {
    let mut rc = RECT::default();
    GetWindowRect(hwnd, &mut rc).map_err(|e| e.message().to_string())?;
    let w = (rc.right - rc.left).max(64);
    let h = (rc.bottom - rc.top).max(64);
    let hdc_scr = GetDC(None);
    if hdc_scr.is_invalid() { return Err("GetDC 失败".into()); }
    let hdc_mem = CreateCompatibleDC(Some(hdc_scr));
    let hbm = CreateCompatibleBitmap(hdc_scr, w, h);
    let old = SelectObject(hdc_mem, HGDIOBJ(hbm.0));
    let _ = BitBlt(hdc_mem, 0, 0, w, h, Some(hdc_scr), rc.left, rc.top, SRCCOPY | windows::Win32::Graphics::Gdi::CAPTUREBLT);
    let row_bytes = ((w * 3 + 3) / 4) * 4;
    let mut px = vec![0u8; (row_bytes * h) as usize];
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1,
            biBitCount: 24, biCompression: BI_RGB.0, ..Default::default()
        }, ..Default::default()
    };
    let got = GetDIBits(hdc_mem, hbm, 0, h as u32, Some(px.as_mut_ptr() as *mut std::ffi::c_void), &mut bmi, DIB_RGB_COLORS);
    SelectObject(hdc_mem, old);
    let _ = DeleteObject(HGDIOBJ(hbm.0));
    let _ = DeleteDC(hdc_mem);
    ReleaseDC(None, hdc_scr);
    if got == 0 { return Err("GetDIBits 失败".into()); }
    let file_size = 14 + 40 + px.len() as u32;
    let mut out = Vec::with_capacity(file_size as usize);
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&file_size.to_le_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&54u32.to_le_bytes());
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&(-h).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&24u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(px.len() as u32).to_le_bytes());
    out.extend_from_slice(&[0; 16]);
    out.extend_from_slice(&px);
    std::fs::write(path, &out).map_err(|e| e.to_string())
}
fn force_foreground(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::*;
    unsafe {
        let cur_tid = GetCurrentThreadId();
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.is_invalid() && !fg.0.is_null() { GetWindowThreadProcessId(fg, None) } else { 0 };
        let tgt_tid = GetWindowThreadProcessId(hwnd, None);
        if fg_tid != 0 { let _ = AttachThreadInput(fg_tid, cur_tid, true); }
        if tgt_tid != 0 && tgt_tid != cur_tid { let _ = AttachThreadInput(tgt_tid, cur_tid, true); }
        let _ = ShowWindow(hwnd, SW_RESTORE);
        let _ = SetForegroundWindow(hwnd);
        let _ = BringWindowToTop(hwnd);
        let _ = SetActiveWindow(hwnd);
        if tgt_tid != 0 && tgt_tid != cur_tid { let _ = AttachThreadInput(tgt_tid, cur_tid, false); }
        if fg_tid != 0 { let _ = AttachThreadInput(fg_tid, cur_tid, false); }
    }
}

fn grab(app: &Shared, dir: &Path, name: &str) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::*;
    unsafe {
        let hwnd = read_app(app, |b| b.hwnd);
        force_foreground(hwnd);
        // 抓图期间临时置顶，防止豆包桌面端/WorkBuddy 等外部窗口遮挡测试浏览器
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        force_foreground(hwnd);
        std::thread::sleep(Duration::from_millis(260));
        force_foreground(hwnd);
        let ok = save_screen_bmp(hwnd, &dir.join(name)).is_ok();
        let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        ok
    }
}
fn new_shot_files(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).ok().into_iter().flatten().flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().map(|n| n.to_string_lossy().starts_with(prefix)).unwrap_or(false))
        .collect();
    v.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
    v
}
unsafe fn vk_key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT {
        wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: 0,
    } } }
}
unsafe fn send_combo(ctrl: bool, shift: bool, vk: VIRTUAL_KEY) {
    let mut list = Vec::new();
    if ctrl { list.push(vk_key(VK_CONTROL, false)); }
    if shift { list.push(vk_key(VK_SHIFT, false)); }
    list.push(vk_key(vk, false)); list.push(vk_key(vk, true));
    if shift { list.push(vk_key(VK_SHIFT, true)); }
    if ctrl { list.push(vk_key(VK_CONTROL, true)); }
    SendInput(&list, std::mem::size_of::<INPUT>() as i32);
}
fn make_test_ext_zip(path: &Path) -> std::io::Result<()> {
    use std::io::Write as _;
    let f = std::fs::File::create(path)?;
    let mut zw = zip::ZipWriter::new(f);
    let opt = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zw.start_file("manifest.json", opt)?;
    zw.write_all(br#"{"manifest_version":3,"name":"ShuSelfTestExt","version":"1.0.0","content_scripts":[{"matches":["http://*/*","https://*/*"],"js":["content.js"],"run_at":"document_start"}]}"#)?;
    zw.start_file("content.js", opt)?;
    zw.write_all(br#"document.documentElement.setAttribute('data-shu-ext','injected');"#)?;
    zw.finish()?;
    Ok(())
}

struct CaseRec { name: &'static str, method: &'static str, criteria: &'static str, pass: bool, actual: String, ms: u128 }
struct Ctx { out_dir: PathBuf, p1: u16, p2: u16, cases: Vec<CaseRec>, started: Instant }

impl Ctx {
    fn rec(&mut self, app: &Shared, name: &'static str, method: &'static str, criteria: &'static str, t0: Instant, pass: bool, actual: String) {
        self.cases.push(CaseRec { name, method, criteria, pass, actual, ms: t0.elapsed().as_millis() });
        let p = self.cases.iter().filter(|x| x.pass).count();
        let f = self.cases.len() - p;
        write_report_files(&self.out_dir, &self.cases, self.started.elapsed().as_secs_f64(), app);
        write_status(&self.out_dir, false, p, f, app);
    }
}

fn write_status(out_dir: &Path, done: bool, passed: usize, failed: usize, app: &Shared) {
    let _ = std::fs::write(out_dir.join("status.json"), serde_json::to_string_pretty(&json!({
        "done": done, "pid": std::process::id(), "passed": passed, "failed": failed,
        "userData": read_app(app, |b| b.user_data.to_string_lossy().to_string()),
    })).unwrap_or_default());
}
fn write_report_files(out_dir: &Path, cases: &[CaseRec], elapsed_s: f64, app: &Shared) {
    let passed = cases.iter().filter(|c| c.pass).count();
    let failed = cases.len() - passed;
    let mut lines = Vec::new();
    lines.push("枢浏览器 2.0.0（Rust 原生重构版）自动化全量自检报告".to_string());
    lines.push(format!("完成时间戳(ms)：{}  · 统计时刻总耗时：{:.1} 秒  · 已执行项：{} 项  · 通过：{} 项  · 未通过：{} 项", util::now_ms(), elapsed_s, cases.len(), passed, failed));
    lines.push("说明：由真实运行的枢浏览器 2.0.0（Rust Win32 + WebView2）实例自检生成；测试使用本地离线 HTTP 靶站与专用双协议端口，不依赖外网网页可用性。".to_string());
    lines.push("明细字段顺序：检测项名称 → 结论 → 检测方案 → 通过审核标准 → 实测结果。".to_string());
    lines.push(String::new());
    for (i, c) in cases.iter().enumerate() {
        lines.push(format!("【{:02}】{}", i + 1, c.name));
        lines.push(format!("  结论：{}", if c.pass { "通过（✔）" } else { "未通过（✘）" }));
        lines.push(format!("  检测方案：{}", c.method));
        lines.push(format!("  通过标准：{}", c.criteria));
        lines.push(format!("  实测结果：{}（耗时 {:.1}s）", c.actual, c.ms as f64 / 1000.0));
        lines.push(String::new());
    }
    let _ = std::fs::write(out_dir.join("自检报告-明细.txt"), lines.join("\r\n"));
    let arr: Vec<Value> = cases.iter().map(|c| json!({"name": c.name, "method": c.method, "criteria": c.criteria, "pass": c.pass, "actual": c.actual, "ms": c.ms})).collect();
    let _ = std::fs::write(out_dir.join("selftest-report.json"), serde_json::to_string_pretty(&json!({
        "passed": passed, "failed": failed, "elapsedSeconds": elapsed_s, "items": arr
    })).unwrap_or_default());
}

pub fn schedule_start(app: &Shared) {
    let out_dir = std::env::var("SHU_SELFTEST_OUT").map(PathBuf::from).unwrap_or_else(|_| read_app(app, |b| b.user_data.join("selftest_out")));
    let _ = std::fs::create_dir_all(&out_dir);
    let _ = OUT_DIR_GLOBAL.set(out_dir);
    let hwnd_st = read_app(app, |b| b.hwnd);
    let r = unsafe { SetTimer(Some(hwnd_st), ST_TIMER_ID, 25, None) };

}

pub fn on_timer_tick(app: &Shared) {
    static TICK_N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let _tn = TICK_N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    unsafe { SetUnhandledExceptionFilter(crash_filter as *const std::ffi::c_void); }
    let empty = TEST_FUT.with(|f| f.borrow().is_none());
    if empty {
        unsafe {
            let hwnd = read_app(app, |b| b.hwnd);
            ShowWindow(hwnd, SW_RESTORE);
            SetWindowPos(hwnd, Some(HWND_TOPMOST), 40, 20, 1380, 860, SWP_SHOWWINDOW);
        }
        let app_c = app.clone();
        TEST_FUT.with(|f| { *f.borrow_mut() = Some(Box::pin(run_all_async(app_c))); });
    }
    let taken = TEST_FUT.with(|f| f.borrow_mut().take());
    if let Some(mut fut) = taken {
        let waker = noop_waker();
        let mut cx = Context::from_waker(&waker);
        if fut.as_mut().poll(&mut cx).is_pending() {
            TEST_FUT.with(|f| { *f.borrow_mut() = Some(fut); });
        }
    }
}

async fn run_all_async(app: Shared) {
    dbg_step("ENTER run_all_async");
    sleep_a(900).await;
    dbg_step("AFTER initial sleep_a 900");
    let (p1, p2) = start_servers();
    let out_dir = OUT_DIR_GLOBAL.get().cloned().unwrap_or_else(|| PathBuf::from("."));
    let mut c = Ctx { out_dir, p1, p2, cases: Vec::new(), started: Instant::now() };
    let app = &app;

    // ---- 1. 外壳与合并窗口栏 ----
    {
        let t0 = Instant::now();
        let ready = wait_until_a(35000, || read_app(app, |b| b.shell_ready && b.shell_wv.is_some() && b.active_wv().is_some())).await;
        dbg_step(&format!("case1 ready={} shell_ready={} shell_wv={} active_wv={}", ready, read_app(app, |b| b.shell_ready), read_app(app, |b| b.shell_wv.is_some()), read_app(app, |b| b.active_wv().is_some())));
        sleep_a(1500).await;
        dbg_step("case1 after 1500 sleep, calling shell_val");
        let v = shell_val(app, r#"(function(){
          var tb=document.getElementById('topbar'); if(!tb) return JSON.stringify({err:'no topbar'});
          var r1=tb.getBoundingClientRect(), r2=document.getElementById('navbar').getBoundingClientRect(), va=document.getElementById('viewAnchor').getBoundingClientRect();
          return JSON.stringify({h:r1.height, hasTabs:!!tb.querySelector('#tabsBar'), hasWin:!!tb.querySelector('.win-ctrls'), gap:r2.top-r1.bottom, vw:va.width, vh:va.height, appLoaded:typeof window.__shuApp!=='undefined', tabs:document.querySelectorAll('#tabsBar .tab').length, dpr:window.devicePixelRatio||1});
        })()"#).await;
        dbg_step(&format!("case1 shell_val returned {}", v));
        let vr = read_app(app, |b| b.view_rect);
        let h = v["h"].as_f64().unwrap_or(0.0);
        let has_both = v["hasTabs"].as_bool().unwrap_or(false) && v["hasWin"].as_bool().unwrap_or(false);
        let gap = v["gap"].as_f64().unwrap_or(99.0);
        let diff = (v["vw"].as_f64().unwrap_or(0.0) * v["dpr"].as_f64().unwrap_or(1.0) - vr.2 as f64).abs();
        unsafe { SetWindowPos(read_app(app, |b| b.hwnd), Some(HWND_NOTOPMOST), 40, 20, 1380, 860, SWP_SHOWWINDOW); }
        sleep_a(400).await;
        let s_ok = grab(app, &c.out_dir, "01-外壳起始页-白天.bmp");
        dbg_step("case1 after grab, recording");
        let z_ok = tab_above_shell_z(app);
        let pass = ready && v["appLoaded"].as_bool().unwrap_or(false) && (h - 38.0).abs() < 1.5 && has_both && gap.abs() < 2.0 && diff <= 4.0 && s_ok && z_ok;
        c.rec(app, "外壳 Shell 加载与顶部窗口栏/标签栏合并",
            "启动真实窗口，等待 Shell WebView2 加载 index.html 与 app.js；读取 #topbar、#navbar、#viewAnchor 几何属性与 Rust view_rect 物理像素核对，并用 GDI BitBlt 抓整窗截图。",
            "shell_ready=true 且 window.__shuApp 存在；topbar 高约 38px 且内含 #tabsBar 与 .win-ctrls；topbar 与 navbar 间距 <2px；viewAnchor 物理宽度与 Rust view_rect 差值 ≤4px；截图落盘成功。",
            t0, pass, format!("ready={}，__shuApp={}，topbar高={}px，gap={}px，含标签条+窗口按钮={}，viewAnchor物理宽与Rust记录差={}px，整窗截图={}，标签宿主在Shell之上(Z序)={}，标签数={}",
                ready, v["appLoaded"], h, gap, has_both, diff, s_ok, z_ok, v["tabs"]));
    }

    // ---- 2. 起始页极速核提示文案与无自动判定 ----
    {
        let t0 = Instant::now();
        let u = start_page_url("speed", "ink", false);
        navigate_tab(app, read_app(app, |b| b.active_tab), &u);
        let loaded = wait_wv_url_contains(app, "start.html", 15000).await;
        sleep_a(1000).await;
        let v = tab_val(app, r#"JSON.stringify({isStart:location.href.indexOf('start.html')>=0, cards:document.querySelectorAll('.core-card').length, text:document.body.innerText, keyBadge:document.querySelector('#coreCard_speed .core-badge-key')?document.querySelector('#coreCard_speed .core-badge-key').textContent:''})"#).await;
        let txt = v["text"].as_str().unwrap_or("");
        let badge = v["keyBadge"].as_str().unwrap_or("");
        let has_key = badge.contains("谷歌浏览器") && badge.contains("极速核");
        let no_auto = !txt.contains("自动判定");
        let nav_bad = shell_val(app, "document.getElementById('navbar').innerText.indexOf('自动判定')>=0").await.as_bool().unwrap_or(true);
        let pass = loaded && v["isStart"].as_bool().unwrap_or(false) && v["cards"].as_u64() == Some(4) && has_key && no_auto && !nav_bad;
        c.rec(app, "起始页四核简介标注「谷歌浏览器提示→极速核」，无自动判定按钮",
            "读取起始页 .core-card 卡片数量、极速核专属徽标 #coreCard_speed .core-badge-key 文案、正文与顶栏工具栏全文检索「自动判定」。",
            "4 张四核卡片齐全；极速核徽标同时含「谷歌浏览器」与「极速核」；页面与顶栏均无「自动判定」字样或按钮。",
            t0, pass, format!("卡片数={}，极速核徽标='{}'，页面含自动判定={}，顶栏含自动判定={}", v["cards"], badge, !no_auto, nav_bad));
    }

    // ---- 3. 四核切换 UA ----
    {
        let t0 = Instant::now();
        let mut results = Vec::new();
        let mut all_ok = true;
        for (core, expect, reject) in [
            ("speed", "Chrome/", "Electron"),
            ("compat", "Trident/7.0", ""),
            ("legacy", "MSIE 8.0", ""),
            ("read", "Chrome/", "Trident"),
        ] {
            switch_tab_core(app, read_app(app, |b| b.active_tab), core, false);
            let got_core = wait_core_ready(app, core).await;
            sleep_a(400).await;
            let target_u = format!("http://127.0.0.1:{}/ua?c={}", c.p1, core);
            navigate_tab(app, read_app(app, |b| b.active_tab), &target_u);
            let url_ok = wait_wv_url_contains(app, "/ua?c=", 15000).await;
            sleep_a(500).await;
            let mut ua = String::new();
            let dl = Instant::now() + Duration::from_millis(15000);
            while Instant::now() < dl {
                let u = tab_val(app, "document.getElementById('ua')?document.getElementById('ua').textContent:''").await.as_str().unwrap_or("").to_string();
                if u.len() > 10 { ua = u; break; }
                sleep_a(60).await;
            }
            let ok = got_core && url_ok && ua.contains(expect) && (reject.is_empty() || !ua.contains(reject));
            if !ok { all_ok = false; }
            results.push(format!("{}[core={}]UA='{}'{}", core, got_core, ua, if ok { "✓" } else { "✗" }));
        }
        c.rec(app, "四核手动切换身份 UA 实测（极速/兼容 IE11/老标准 IE8/阅读核）",
            "依次 switch_tab_core 切换到四个内核并访问本地 /ua 靶站，靶站把收到的 HTTP User-Agent 请求头原样写进 #ua 元素后读取核对。",
            "speed 与 read 返回 Chrome UA（无 Electron）；compat 返回 Trident/7.0；legacy 返回 MSIE 8.0；标签 core 标记同步。",
            t0, all_ok, results.join(" | "));
    }

    // ---- 4. 跨环境 Cookie 迁移 ----
    {
        let t0 = Instant::now();
        switch_tab_core(app, read_app(app, |b| b.active_tab), "speed", false);
        wait_core_ready(app, "speed").await;
        sleep_a(1000).await;
        let url = format!("http://127.0.0.1:{}/cookie", c.p1);
        navigate_tab(app, read_app(app, |b| b.active_tab), &url);
        wait_wv_url_contains(app, "/cookie", 15000).await;
        sleep_a(1200).await;
        tab_exec(app, "document.cookie='shuLogin=keep98765; path=/'; document.cookie").await;
        let before_ck = tab_val(app, "document.cookie").await.as_str().unwrap_or("").to_string();

        switch_tab_core(app, read_app(app, |b| b.active_tab), "compat", false);
        wait_wv_url_contains(app, "/cookie", 25000).await;
        let mut migrated_ok = false;
        {
            let dl = Instant::now() + Duration::from_millis(20000);
            while Instant::now() < dl {
                let ck = tab_val(app, "document.cookie").await.as_str().unwrap_or("").to_string();
                if ck.contains("shuLogin=keep98765") { migrated_ok = true; break; }
                sleep_a(120).await;
            }
        }
        let ck_compat = tab_val(app, "document.cookie").await.as_str().unwrap_or("").to_string();
        let cur_core = read_app(app, |b| b.active_tab_ref().map(|t| t.core.clone()).unwrap_or_default());

        switch_tab_core(app, read_app(app, |b| b.active_tab), "speed", false);
        wait_wv_url_contains(app, "/cookie", 25000).await;
        sleep_a(1500).await;
        let ck_speed_back = tab_val(app, "document.cookie").await.as_str().unwrap_or("").to_string();
        let pass = before_ck.contains("shuLogin=keep98765") && migrated_ok && cur_core == "compat" && ck_speed_back.contains("shuLogin=keep98765");
        c.rec(app, "跨环境切核 Cookie 迁移（极速核 ⇄ 兼容核独立环境）",
            "在极速核写入 cookie shuLogin=keep98765，切到独立 UserDataFolder 的兼容核后后台复制 Cookie 到新环境再导航，读取 cookie 核对，再切回极速核复查。",
            "切到兼容核后 cookie 含 shuLogin=keep98765；切回极速核后 Cookie 依然保留。",
            t0, pass, format!("初始cookie='{}'，兼容核迁移成功={} cookie='{}'，切回极速核 cookie='{}'", before_ck, migrated_ok, ck_compat, ck_speed_back));
    }

    // ---- 5. 标签生命周期 ----
    {
        let t0 = Instant::now();
        let keep0 = read_app(app, |b| b.active_tab);
        for id in read_app(app, |b| b.tabs.iter().filter(|t| t.id != keep0).map(|t| t.id).collect::<Vec<_>>()) { close_tab_safe(app, id); }
        sleep_a(600).await;
        let n0 = read_app(app, |b| b.tabs.len());
        let _ = crate::rpc::handle_rpc(app, "newTab", &json!({"url": format!("http://127.0.0.1:{}/tab2", c.p1), "core": "speed"}));
        sleep_a(1200).await;
        let n1 = read_app(app, |b| b.tabs.len());
        let second_id = read_app(app, |b| b.active_tab);
        let _ = crate::rpc::handle_rpc(app, "closeTab", &json!({"id": second_id}));
        sleep_a(800).await;
        let n2 = read_app(app, |b| b.tabs.len());
        reopen_closed_tab(app);
        sleep_a(1200).await;
        let n3 = read_app(app, |b| b.tabs.len());
        let only_id = read_app(app, |b| b.active_tab);
        create_tab(app, "", None, false, true);
        sleep_a(1000).await;
        let n4 = read_app(app, |b| b.tabs.len());
        let _ = crate::rpc::handle_rpc(app, "closeOtherTabs", &json!({"id": only_id}));
        sleep_a(800).await;
        let n5 = read_app(app, |b| b.tabs.len());
        let pass = n0 == 1 && n1 == 2 && n2 == 1 && n3 == 2 && n4 == 3 && n5 == 1;
        c.rec(app, "标签生命周期（新建 / 关闭 / 恢复关闭 / 关闭其他标签）",
            "通过 handle_rpc 调用 newTab、closeTab、reopen_closed_tab、closeOtherTabs 并逐个记录标签数。",
            "标签数严格按 1 → 2 → 1 → 2 → 3 → 1 变化，不串标签、不崩溃。",
            t0, pass, format!("标签数序列 {} → {} → {} → {} → {} → {}", n0, n1, n2, n3, n4, n5));
    }

    // ---- 6. 书签栏紧凑锁定 ----
    {
        let t0 = Instant::now();
        with_app(app, |b| { b.settings.bookmarks_bar = true; b.save_settings(); });
        push_shell_state(app);
        sleep_a(500).await;
        let html: String = (1..=45).map(|i| format!("<DT><A HREF=\"https://example{}.com/\">第{}号很长很长的测试收藏夹标题名称显示测试</A>", i, i)).collect::<Vec<_>>().join("\n");
        let full = format!("<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>{}</DL><p>", html);
        let imp = crate::rpc::handle_rpc(app, "importBookmarksHtml", &json!({"html": full}));
        sleep_a(1000).await;
        let v = shell_val(app, r#"(function(){
          var bar=document.getElementById('bookmarksBar'); var items=[...bar.querySelectorAll('.bm-item')];
          var cs=getComputedStyle(bar);
          var maxW=0, maxMR=0; items.forEach(function(it){var r=it.getBoundingClientRect(); maxW=Math.max(maxW,r.width); maxMR=Math.max(maxMR,parseFloat(getComputedStyle(it).marginRight)||0);});
          return JSON.stringify({h:bar.getBoundingClientRect().height, n:items.length, gap:cs.gap, wrap:cs.flexWrap, maxW:maxW, maxMR:maxMR});
        })()"#).await;
        let h = v["h"].as_f64().unwrap_or(0.0);
        let maxw = v["maxW"].as_f64().unwrap_or(999.0);
        let mr = v["maxMR"].as_f64().unwrap_or(999.0);
        let gap = v["gap"].as_str().unwrap_or("");
        let wrap = v["wrap"].as_str().unwrap_or("");
        let pass = h == 32.0 && maxw <= 150.5 && mr == 0.0 && (gap == "0px" || gap == "normal") && wrap == "nowrap" && v["n"].as_u64().unwrap_or(0) >= 40;
        sleep_a(300).await;
        grab(app, &c.out_dir, "02-导入45条书签后紧凑锁定.bmp");
        c.rec(app, "导入新书签后书签栏高度锁定 32px、零间隙、宽度锁定",
            "导入 45 条超长中文标题书签，读取 #bookmarksBar 高度、CSS gap、flex-wrap、子项最大宽度与 margin，并抓图。",
            "栏高精确 32px；flex-wrap=nowrap；子项 margin=0；gap 为 0px 或 normal；单条最大宽度 ≤150px；≥40 条横向排布。",
            t0, pass, format!("import返回={}，栏高={}px，条目数={}，gap={}，flex-wrap={}，单条最大宽度={}px，最大右边距={}px（截图02）",
                imp.map(|x| x.to_string()).unwrap_or_default(), h, v["n"], gap, wrap, maxw, mr));
    }

    // ---- 7. 8 套主题只改外壳 ----
    {
        let t0 = Instant::now();
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/white", c.p1));
        wait_wv_url_contains(app, "/white", 12000).await;
        apply_theme(app, Some("ink"), Some("day"));
        sleep_a(800).await;
        let list = [
            ("brass", "黄铜", "#eae3d3", "#f4efe3"),
            ("ink", "墨蓝", "#d7e2ee", "#e4ecf6"),
            ("moss", "苔绿", "#d9e5d3", "#e6eee2"),
            ("wine", "酒红", "#ecd6db", "#f4e6e9"),
            ("slate", "石墨", "#dadde1", "#e6e8eb"),
            ("sakura", "樱花", "#f4dbe4", "#fbeaf0"),
            ("sky", "天青", "#d3e7f1", "#e3f0f7"),
            ("sand", "暖沙", "#ecdfc9", "#f6ecdb"),
        ];
        let mut detail = Vec::new();
        let mut ok_cnt = 0;
        for (key, cn, top_hex, card_hex) in list {
            apply_theme(app, Some(key), Some("day"));
            sleep_a(350).await;
            let v = shell_val(app, "JSON.stringify({top:getComputedStyle(document.getElementById('topbar')).backgroundColor, bar:getComputedStyle(document.getElementById('navbar')).backgroundColor, dataUi:document.documentElement.dataset.ui})").await;
            let top_ok = v["top"].as_str() == Some(hex_to_rgb_str(top_hex).as_str());
            let bar_ok = v["bar"].as_str() == Some(hex_to_rgb_str(card_hex).as_str());
            let ui_ok = v["dataUi"].as_str() == Some(key);
            if top_ok && bar_ok && ui_ok { ok_cnt += 1; }
            detail.push(format!("{}{}{}", cn, if top_ok && bar_ok && ui_ok { "✓" } else { "✗" }, if !(top_ok && bar_ok && ui_ok) { format!("(顶{}栏{})", v["top"], v["bar"]) } else { String::new() }));
        }
        let web_bg = tab_val(app, "getComputedStyle(document.body).backgroundColor").await.as_str().unwrap_or("").to_string();
        apply_theme(app, Some("wine"), Some("day"));
        sleep_a(500).await;
        grab(app, &c.out_dir, "03-酒红主题外壳实测.bmp");
        apply_theme(app, Some("ink"), Some("day"));
        let pass = ok_cnt == 8 && web_bg == "rgb(255, 255, 255)";
        c.rec(app, "8 套主题配色真实改变浏览器 UI 颜色且不改网页底色",
            "循环设置 8 套 data-ui 预设，在 Shell DOM 读取 #topbar 和 #navbar 计算后的 background-color 与预设色板 RGB 值比对，同时读取网页 body 背景色。",
            "8/8 套顶栏与导航栏背景色精确等于色板 RGB 值且 data-ui 同步；网页 body 背景保持 rgb(255,255,255) 不受配色影响。",
            t0, pass, format!("8 套精确命中 {} / 8：{}；网页背景={}（截图03为酒红主题）", ok_cnt, detail.join("、"), web_bg));
    }

    // ---- 8. 白天/夜间反色与回白 ----
    {
        let t0 = Instant::now();
        apply_theme(app, Some("ink"), Some("day"));
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/nightbase", c.p1));
        wait_wv_url_contains(app, "nightbase", 12000).await;
        apply_theme(app, Some("ink"), Some("day"));
        sleep_a(800).await;
        let day_bg_before = tab_val(app, "getComputedStyle(document.body).backgroundColor").await.as_str().unwrap_or("").to_string();

        apply_theme(app, None, Some("night"));
        sleep_a(1200).await;
        let nv = tab_val(app, "JSON.stringify({has:!!document.getElementById('__shuNightStyle'), f:getComputedStyle(document.documentElement).filter, cs:getComputedStyle(document.documentElement).colorScheme, bg:getComputedStyle(document.body).backgroundColor})").await;
        let nshell = shell_val(app, "JSON.stringify({theme:document.documentElement.dataset.theme, top:getComputedStyle(document.getElementById('topbar')).backgroundColor})").await;
        grab(app, &c.out_dir, "04-夜间模式外壳与网页反色.bmp");

        apply_theme(app, None, Some("day"));
        sleep_a(1200).await;
        let dv = tab_val(app, "JSON.stringify({has:!!document.getElementById('__shuNightStyle'), bg:getComputedStyle(document.body).backgroundColor, fg:getComputedStyle(document.getElementById('whiteTitle')).color, cs:getComputedStyle(document.documentElement).colorScheme})").await;
        let dshell = shell_val(app, "JSON.stringify({theme:document.documentElement.dataset.theme, top:getComputedStyle(document.getElementById('topbar')).backgroundColor})").await;
        grab(app, &c.out_dir, "05-切回白天无黑色残留.bmp");

        let night_ok = nv["has"].as_bool().unwrap_or(false)
            && nv["f"].as_str().unwrap_or("").contains("invert")
            && nv["cs"].as_str() == Some("dark")
            && nshell["theme"].as_str() == Some("dark");
        let day_ok = !dv["has"].as_bool().unwrap_or(true)
            && dv["bg"].as_str() == Some("rgb(255, 255, 255)")
            && dv["fg"].as_str() == Some("rgb(17, 17, 17)")
            && dv["cs"].as_str() != Some("dark")
            && dshell["theme"].as_str() == Some("light")
            && dshell["top"].as_str() == Some("rgb(215, 226, 238)");
        c.rec(app, "白天/夜间模式改网页底色与字色反色，切回白天无黑色块与字体残留",
            "在白色背景深色文字网页上切夜间模式，检查 #__shuNightStyle、html filter invert、color-scheme=dark 与 Shell 深色主题；切回白天复查所有样式与字色彻底恢复。",
            "夜间注入样式存在、filter 含 invert、color-scheme=dark、外壳 dark；切回后样式移除、背景回白、字色回 rgb(17,17,17)、color-scheme 非 dark、外壳回 light。",
            t0, night_ok && day_ok && day_bg_before == "rgb(255, 255, 255)",
            format!("初始白底={}；夜间[注入={}, filter={}, cs={}, 外壳={}, 顶栏={}]；回白天[残留={}, 背景={}, 字色={}, cs={}, 外壳={}, 顶栏={}]（截图04、05）",
                day_bg_before, nv["has"], nv["f"], nv["cs"], nshell["theme"], nshell["top"], dv["has"], dv["bg"], dv["fg"], dv["cs"], dshell["theme"], dshell["top"]));
    }

    // ---- 9. 下载按钮与真实下载 ----
    {
        let t0 = Instant::now();
        shu_set_dock_empty(app);
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/", c.p1));
        wait_wv_url_contains(app, &format!("http://127.0.0.1:{}/", c.p1), 12000).await;
        sleep_a(1000).await;
        let before_w = read_app(app, |b| b.view_rect.2);
        shell_exec(app, "document.getElementById('btnDownloads').click(); 'ok'").await;
        sleep_a(900).await;
        let after_w = read_app(app, |b| b.view_rect.2);
        let dock = read_app(app, |b| b.dock_mode.clone());
        let shrink = before_w - after_w;

        tab_exec(app, "document.getElementById('dlLink').click(); 'clicked'").await;
        let dl_done = wait_until_a(25000, || read_app(app, |b| b.downloads.iter().any(|d| d.filename.contains("shu-dl-test") && d.state == "completed"))).await;
        let dl_info = read_app(app, |b| b.downloads.iter().find(|d| d.filename.contains("shu-dl-test")).map(|d| (d.state.clone(), d.path.clone())));
        let fsz = dl_info.as_ref().map(|x| std::fs::metadata(&x.1).map(|m| m.len()).unwrap_or(0)).unwrap_or(0);
        sleep_a(500).await;
        grab(app, &c.out_dir, "06-地址栏下载按钮与下载列表面板.bmp");
        shell_exec(app, "document.getElementById('btnDownloads').click(); 'ok'").await;
        sleep_a(600).await;
        let dock_after_second = read_app(app, |b| b.dock_mode.clone());

        let dpr = shell_val(app, "window.devicePixelRatio || 1").await.as_f64().unwrap_or(1.25);
        let lo = (360.0 * dpr).round() as i32;
        let hi = (376.0 * dpr).round() as i32;
        let pass = dock == "downloads" && shrink >= lo && shrink <= hi && dl_done && fsz == 262144 && dock_after_second.is_empty();
        c.rec(app, "地址栏右侧下载按钮点开下载列表（停靠收窄网页）+ 真实文件下载落盘",
            "模拟 DOM 点击 #btnDownloads，检查 dock_mode 与 view_rect 宽度变化；点击网页下载链接触发 WebView2 原生 DownloadStarting，核对磁盘文件字节数；再点按钮收起。",
            "下载面板打开且激活网页视口宽度收窄约 368px；下载状态 completed 且文件精确 262144 字节；再点按钮关闭面板。",
            t0, pass, format!("dock={}, viewRect 宽 {}→{}（收窄 {}px）；下载完成={}, 磁盘大小={} 字节；再点后 dock='{}'（截图06）",
                dock, before_w, after_w, shrink, dl_done, fsz, dock_after_second));
    }

    // ---- 10. 资源嗅探 ----
    {
        let t0 = Instant::now();
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/long", c.p1));
        sleep_a(1000).await;
        let found_media = wait_until_a(18000, || read_app(app, |b| b.active_tab_ref().map(|t| t.sniffed.len()).unwrap_or(0)) >= 2).await;
        let (sn_cnt, has_mp4, has_m3u8) = read_app(app, |b| b.active_tab_ref().map(|t| {
            (t.sniffed.len(), t.sniffed.iter().any(|s| s.content_type.contains("mp4") || s.url.split('?').next().unwrap_or("").ends_with(".mp4") || s.kind == "视频"), t.sniffed.iter().any(|s| s.kind.contains("m3u8") || s.kind.contains("直播")))
        }).unwrap_or((0, false, false)));
        shell_exec(app, "document.getElementById('btnSniff').click(); 'ok'").await;
        sleep_a(900).await;
        let dock_dom = shell_val(app, "JSON.stringify({disp:getComputedStyle(document.getElementById('dockPanel')).display, items:document.querySelectorAll('#dockBody .sniff-item').length})").await;
        grab(app, &c.out_dir, "07-资源嗅探面板.bmp");

        let u = read_app(app, |b| b.active_tab_ref().and_then(|t| t.sniffed.iter().find(|s| s.url.contains("m3u8")).map(|s| s.url.clone())));
        let mut dl_ok = false;
        if let Some(url) = u {
            let dl_dir = read_app(app, |b| b.settings.download_dir.clone());
            let before_set: std::collections::HashSet<String> = std::fs::read_dir(&dl_dir).ok().into_iter().flatten().flatten().map(|e| e.path().to_string_lossy().to_string()).collect();
            let _ = crate::rpc::handle_rpc(app, "sniffDownload", &json!({"url": url}));
            dl_ok = wait_until_a(15000, || {
                let cur: Vec<String> = std::fs::read_dir(&dl_dir).ok().into_iter().flatten().flatten().map(|e| e.path().to_string_lossy().to_string()).collect();
                cur.iter().any(|p| !before_set.contains(p) && std::fs::metadata(p).map(|m| m.len() > 10).unwrap_or(false))
            }).await;
        }
        shu_set_dock_empty(app);
        let pass = found_media && has_mp4 && has_m3u8 && dock_dom["disp"].as_str() == Some("flex") && dock_dom["items"].as_u64().unwrap_or(0) >= 2 && dl_ok;
        c.rec(app, "资源嗅探（捕获网页 mp4 与 m3u8、面板展示与嗅探下载）",
            "访问含 video(/media.mp4) 与 fetch(/live.m3u8) 的测试页，检查 WebResourceResponseReceived 嗅探写入数量与类型；点击「嗅探」按钮验证面板列表；调用 sniffDownload 下载 m3u8。",
            "嗅探捕获 mp4 与 m3u8 两类；面板打开且列表项 ≥2；嗅探下载真实生成非空文件。",
            t0, pass, format!("条目数={}，含mp4={}，含m3u8={}；面板display={}、列表项={}；m3u8下载落盘={}（截图07）",
                sn_cnt, has_mp4, has_m3u8, dock_dom["disp"], dock_dom["items"], dl_ok));
    }

    // ---- 11. 广告拦截 ----
    {
        let t0 = Instant::now();
        let _ = crate::rpc::handle_rpc(app, "saveCustomRules", &json!({"text": "||custom-ad-test.com^\n@@||allow-custom-test.com^"}));
        let (bi, ad_nor, cust, allow, bing_hit) = read_app(app, |b| {
            let h = "www.bing.com";
            let hit: Vec<String> = b.adblock.domains.iter().filter(|d| crate::util::domain_matches(h, d) || (d.contains('/') && "https://www.bing.com/search?q=test".contains(d.as_str()))).cloned().collect();
            (b.adblock.is_blocked("https://doubleclick.net/ads/ad.js"), !b.adblock.is_blocked("https://www.bing.com/search?q=test"), b.adblock.is_blocked("https://custom-ad-test.com/banner.js"), !b.adblock.is_blocked("https://allow-custom-test.com/app.js"), hit)
        });
        let _ = crate::rpc::handle_rpc(app, "saveCustomRules", &json!({"text": ""}));
        c.rec(app, "广告拦截与自定义规则库",
            "保存拦截规则 ||custom-ad-test.com^ 与白名单 @@||allow-custom-test.com^，用 AdBlock::is_blocked 验证生效，随后清空规则。",
            "doubleclick.net 被拦截、bing.com 不误拦；自定义规则域名被拦截、白名单域名放行。",
            t0, bi && ad_nor && cust && allow, format!("doubleclick拦截={}，bing不误拦={}，自定义拦截={}，白名单放行={}（bing命中规则={:?}）", bi, ad_nor, cust, allow, bing_hit));
    }

    // ---- 12. 自定义框选截图 ----
    {
        let t0 = Instant::now();
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/long?shot=1", c.p1));
        wait_wv_url_contains(app, "shot=1", 12000).await;
        sleep_a(1500).await;
        let dir = read_app(app, |b| b.user_data.join("screenshots"));
        let pre_cnt = new_shot_files(&dir, "shu-area-").len();
        start_custom_screenshot(app, None);
        let mut overlay_ready = false;
        {
            let dl = Instant::now() + Duration::from_millis(10000);
            while Instant::now() < dl {
                if tab_val(app, "!!document.getElementById('__shuShotOverlay')").await.as_bool().unwrap_or(false) { overlay_ready = true; break; }
                sleep_a(60).await;
            }
        }
        if overlay_ready {
            tab_exec(app, r#"(function(){
              var ov=document.getElementById('__shuShotOverlay');
              ov.dispatchEvent(new MouseEvent('mousedown',{clientX:40,clientY:50,button:0,bubbles:true}));
              ov.dispatchEvent(new MouseEvent('mousemove',{clientX:440,clientY:330,button:0,bubbles:true}));
              ov.dispatchEvent(new MouseEvent('mouseup',{clientX:440,clientY:330,button:0,bubbles:true}));
              return 'ok';
            })()"#).await;
        }
        let saved = wait_until_a(15000, || new_shot_files(&dir, "shu-area-").len() > pre_cnt).await;
        let files = new_shot_files(&dir, "shu-area-");
        let cleaned = tab_val(app, "!window.__shuShotActive").await.as_bool().unwrap_or(false);
        let sz_opt = if saved { files.last().and_then(|p| std::fs::read(p).ok()).and_then(|b| crate::shot::png_size(&b)) } else { None };
        let dpr_real = shell_val(app, "window.devicePixelRatio || 1").await.as_f64().unwrap_or(1.25);
        let (ok, msg) = match (sz_opt, files.last()) {
            (Some((w, h)), Some(last)) => {
                let _ = std::fs::copy(last, c.out_dir.join("08-自定义框选截图产物.png"));
                let dpr = dpr_real;
                let exp_w = 400.0 * dpr; let exp_h = 280.0 * dpr;
                let rw = (w as f64 - exp_w).abs() / exp_w;
                let rh = (h as f64 - exp_h).abs() / exp_h;
                (rw < 0.06 && rh < 0.06 && cleaned, format!("浮层注入={}, 拖拽后浮层清理={}, PNG 物理像素={}×{}（框选400×280 CSS px × DPR {} = {}×{}）", overlay_ready, cleaned, w, h, dpr, exp_w, exp_h))
            }
            _ => (false, format!("自定义截图未生成有效 PNG（saved={}，overlay={}）", saved, overlay_ready)),
        };
        c.rec(app, "自定义框选截图（用户框选浮层与区域 PNG 精确输出）",
            "调用 startCustomShot 注入 #__shuShotOverlay，确认浮层出现后模拟按下(40,50)、移动(440,330)、松开(440,330)，触发截图脚本真实 postMessage 与 CDP captureScreenshot。",
            "框选浮层注入成功，抬起后清理，生成 PNG 尺寸与 400×280 误差 <12%。",
            t0, ok, msg);
    }

    // ---- 13. 长截图自选起止与可视区 ----
    {
        let t0 = Instant::now();
        let dir = read_app(app, |b| b.user_data.join("screenshots"));
        let pre_long = new_shot_files(&dir, "shu-long-").len();
        start_long_screenshot(app, None);
        let mut overlay_ready = false;
        {
            let dl = Instant::now() + Duration::from_millis(10000);
            while Instant::now() < dl {
                if tab_val(app, "!!document.getElementById('__shuLongOverlay')").await.as_bool().unwrap_or(false) { overlay_ready = true; break; }
                sleep_a(60).await;
            }
        }
        let mut step_tip = String::new();
        if overlay_ready {
            tab_exec(app, "var ov=document.getElementById('__shuLongOverlay'); ov.dispatchEvent(new MouseEvent('click',{clientX:100,clientY:30,bubbles:true})); 'f'").await;
            sleep_a(600).await;
            step_tip = tab_val(app, "window.__shuLongActive===true ? (document.documentElement.innerText.indexOf('结束')>=0 ? 'SECOND_STEP_READY' : 'ACTIVE_OTHER_TEXT') : 'CLOSED'").await.as_str().unwrap_or("").to_string();
            tab_exec(app, "window.scrollTo(0,1500); 'scrolled'").await;
            sleep_a(500).await;
            tab_exec(app, "var ov2=document.getElementById('__shuLongOverlay'); if(ov2) ov2.dispatchEvent(new MouseEvent('click',{clientX:100,clientY:900,bubbles:true})); 'end'").await;
        }
        let saved_long = wait_until_a(20000, || new_shot_files(&dir, "shu-long-").len() > pre_long).await;
        let lfiles = new_shot_files(&dir, "shu-long-");
        let lsz = if saved_long { lfiles.last().and_then(|p| std::fs::read(p).ok()).and_then(|b| crate::shot::png_size(&b)) } else { None };

        let pre_view = new_shot_files(&dir, "shu-view-").len();
        let _ = crate::rpc::handle_rpc(app, "captureVisible", &json!({}));
        let saved_view = wait_until_a(12000, || new_shot_files(&dir, "shu-view-").len() > pre_view).await;
        let vfiles = new_shot_files(&dir, "shu-view-");
        let vsz = if saved_view { vfiles.last().and_then(|p| std::fs::read(p).ok()).and_then(|b| crate::shot::png_size(&b)) } else { None };
        if let (Some(lp), Some(vp)) = (lfiles.last(), vfiles.last()) {
            let _ = std::fs::copy(lp, c.out_dir.join("09-长截图自选起止产物.png"));
            let _ = std::fs::copy(vp, c.out_dir.join("10-可视区截图产物.png"));
        }
        let long_ok = matches!(lsz, Some((_, h)) if h >= 1800);
        let view_ok = matches!(vsz, Some((w, h)) if w >= 300 && h >= 200);
        c.rec(app, "截长屏（用户自选起点与结束位置跨屏生成）+ 可视区截图",
            "startLongShot 注入后第一次点击 clientY=30 选起点，确认提示进入选结束位置，滚动 1500px 后第二次点击 clientY=900，读取生成 PNG 高度；再测 captureVisible。",
            "第一次点击后浮层保持开启并提示选结束位置；生成 shu-long PNG 高度 ≥1800px；可视区 PNG 宽 ≥300px。",
            t0, long_ok && view_ok && step_tip == "SECOND_STEP_READY", format!("浮层={}, 第一步后状态='{}'；长截图 PNG 尺寸={:?}；可视区尺寸={:?}（产物09、10）",
                overlay_ready, step_tip, lsz, vsz));
    }

    // ---- 14. https 失败 http 通提示并切换 ----
    {
        let t0 = Instant::now();
        shu_set_dock_empty(app);
        let https_u = format!("https://127.0.0.1:{}/fallbacktest", c.p2);
        navigate_tab(app, read_app(app, |b| b.active_tab), &https_u);
        let got_err = wait_until_a(20000, || read_app(app, |b| b.active_tab_ref().map(|t| !t.error_reason.is_empty()).unwrap_or(false))).await;
        let got_http_ok = wait_until_a(18000, || read_app(app, |b| b.active_tab_ref().map(|t| t.http_ok).unwrap_or(false))).await;
        sleep_a(1200).await;

        let st = read_app(app, |b| b.active_tab_ref().map(|t| (t.url.clone(), t.error_reason.clone(), t.http_ok, t.http_target.clone())).unwrap_or_default());
        let sbar = shell_val(app, "JSON.stringify({disp:getComputedStyle(document.getElementById('httpBar')).display, txt:document.getElementById('httpBarText').textContent, show:window.__shuApp.state().httpBar.show})").await;
        let ep = tab_val(app, "JSON.stringify({isErr:location.href.indexOf('error.html')>=0, reason:document.getElementById('errReason')?document.getElementById('errReason').textContent:''})").await;
        grab(app, &c.out_dir, "11-HTTPS失败HTTP提示条与公益说明页.bmp");

        shell_exec(app, "document.getElementById('btnUseHttp').click(); 'go'").await;
        let mut landed = false;
        {
            let dl = Instant::now() + Duration::from_millis(15000);
            while Instant::now() < dl {
                let m = tab_val(app, "document.getElementById('httpMark')?document.getElementById('httpMark').textContent:''").await.as_str().unwrap_or("").to_string();
                if m == "PLAIN_HTTP_OK" { landed = true; break; }
                sleep_a(100).await;
            }
        }
        let err_cleared = wait_until_a(8000, || read_app(app, |b| b.active_tab_ref().map(|t| t.error_reason.is_empty()).unwrap_or(false))).await;

        let url_kept = st.0.starts_with(&https_u);
        let bar_ok = sbar["disp"].as_str() == Some("flex") && sbar["show"].as_bool().unwrap_or(false) && sbar["txt"].as_str().unwrap_or("").contains("http 能打开");
        let err_page_ok = ep["isErr"].as_bool().unwrap_or(false) && ep["reason"].as_str().unwrap_or("").len() > 5;
        c.rec(app, "https 打不开但 http 可用时提示用户并切换 http（双协议端口实测）",
            "服务端对 https 握手首字节立即断连使 https 失败、对明文 http 返回 200。访问 https 地址后检查 probe_http_fallback、Shell #httpBar 提示条、error.html 原因；点击「改用 http 打开」验证落地页。",
            "报错页不空白且保留原 https 失败网址；http_ok=true 且 httpBar.show=true 琥珀提示条显示；点击后落到 HTTP 页并清除错误态。",
            t0, got_err && got_http_ok && url_kept && bar_ok && err_page_ok && landed && err_cleared,
            format!("https报错={}, http探测成功={}（{}），原https网址保留={}；琥珀条display={} 文案='{}'；页内原因='{}'；切http落地={}、清错误={}（截图11）",
                got_err, got_http_ok, st.3, url_kept, sbar["disp"], sbar["txt"], ep["reason"], landed, err_cleared));
    }

    // ---- 15. 报错页内置公益提醒（离线必显、无走失儿童残留）与「附近信息缺失即移除板块」 ----
    {
        let t0 = Instant::now();
        navigate_tab(app, read_app(app, |b| b.active_tab), "http://127.0.0.1:1/nosuch");
        let err_ok = wait_until_a(10000, || read_app(app, |b| b.active_tab_ref().map(|t| !t.error_reason.is_empty()).unwrap_or(false))).await;
        let loaded_err = wait_until_a(12000, || read_app(app, |b| b.active_tab_ref().and_then(|t| t.wv.as_ref()).map(wv_source).unwrap_or_default()).contains("error.html")).await;
        sleep_a(800).await;

        // 首屏本地公益块立即有内容；点「换一组公益提示」能轮换 4 组不同内容，且全页无走失儿童相关字样
        let welfare_cycle = tab_val(app, r#"(function(){
          if(!window.__shuCharityResult || !document.getElementById('btnNextWelfare')) return JSON.stringify({err:true});
          var titles = [];
          for(var i=0;i<4;i++){
            titles.push(document.getElementById('welfareTitle').textContent + '|' + document.getElementById('welfareBody').innerText.slice(0,18));
            if(i<3) document.getElementById('btnNextWelfare').click();
          }
          var l=document.getElementById('charityLeftCard'), b=document.getElementById('welfareBody'), txt=document.body.innerText;
          return JSON.stringify({
            uniq:new Set(titles).size,
            visible:getComputedStyle(l).display!=='none' && l.getBoundingClientRect().height>80,
            len:b.innerText.length,
            idx:document.getElementById('welfareIdx').textContent,
            noLost:txt.indexOf('走失')<0 && txt.indexOf('宝贝回家')<0 && txt.indexOf('团圆')<0
          });
        })()"#).await;

        // 分支 A：无法同步附近信息（geoFailed=true）→ 右侧附近信息板块必须隐藏，左侧公益块居中
        let fail_res = tab_val(app, r#"(function(){
          window.__shuCharityResult({geoFailed:true, ip:{ok:false}, city:'', items:[]});
          var r=document.getElementById('nearbyRightCard'), w=document.querySelector('.err-two-col'), l=document.getElementById('charityLeftCard');
          return JSON.stringify({nearbyDisp:getComputedStyle(r).display, wrapDisp:getComputedStyle(w).display, charW:l.getBoundingClientRect().width, visible:!l.hidden && l.getBoundingClientRect().height>50, welfareLen:document.getElementById('welfareBody').innerText.length});
        })()"#).await;
        // 分支 A2：返回成功但城市为空 → 同样移除
        let fail_empty_city = tab_val(app, r#"(function(){
          window.__shuCharityResult({geoFailed:false, ip:{ok:true, city:''}, city:'', items:[]});
          return getComputedStyle(document.getElementById('nearbyRightCard')).display;
        })()"#).await;
        grab(app, &c.out_dir, "12b-报错页无附近信息自动隐藏板块.bmp");

        // 分支 B：成功同步到归属地 → 恢复左右两栏布局（左公益提醒、右附近信息）
        let ok_res = tab_val(app, r#"(function(){
          window.__shuCharityResult({geoFailed:false, ip:{ok:true, city:'定西', region:'甘肃'}, city:'定西', items:[]});
          var l=document.getElementById('charityLeftCard'), r=document.getElementById('nearbyRightCard');
          var lr=l.getBoundingClientRect(), rr=r.getBoundingClientRect(), txt=document.body.innerText;
          return JSON.stringify({isErr:location.href.indexOf('error.html')>=0, reason:document.getElementById('errReason').textContent, lLeft:lr.left, rLeft:rr.left, nearbyDisp:getComputedStyle(r).display, nearby:document.getElementById('nearbyStatus').textContent, feedLen:document.getElementById('feedList').innerText.length, welfareLen:document.getElementById('welfareBody').innerText.length, noLost:txt.indexOf('走失')<0 && txt.indexOf('宝贝回家')<0 && txt.indexOf('团圆')<0, badFooter:txt.indexOf('打不开的页面也把话说明白')>=0});
        })()"#).await;
        grab(app, &c.out_dir, "12-彻底打不开公益说明页左右布局.bmp");

        let pass = err_ok && loaded_err
            && welfare_cycle["uniq"].as_u64() == Some(4)
            && welfare_cycle["visible"].as_bool().unwrap_or(false)
            && welfare_cycle["len"].as_u64().unwrap_or(0) > 100
            && welfare_cycle["noLost"].as_bool().unwrap_or(false)
            && fail_res["nearbyDisp"].as_str() == Some("none")
            && fail_res["wrapDisp"].as_str() == Some("block")
            && fail_res["charW"].as_f64().unwrap_or(0.0) > 400.0
            && fail_res["visible"].as_bool().unwrap_or(false)
            && fail_res["welfareLen"].as_u64().unwrap_or(0) > 50
            && fail_empty_city.as_str() == Some("none")
            && ok_res["isErr"].as_bool().unwrap_or(false)
            && ok_res["reason"].as_str().unwrap_or("").chars().count() > 5
            && ok_res["nearbyDisp"].as_str() != Some("none")
            && ok_res["lLeft"].as_f64().unwrap_or(0.0) < ok_res["rLeft"].as_f64().unwrap_or(999999.0)
            && ok_res["nearby"].as_str().unwrap_or("").contains("定西")
            && ok_res["feedLen"].as_u64().unwrap_or(0) > 10
            && ok_res["welfareLen"].as_u64().unwrap_or(0) > 50
            && ok_res["noLost"].as_bool().unwrap_or(false)
            && !ok_res["badFooter"].as_bool().unwrap_or(true);

        c.rec(app, "报错页本地内置公益提醒（可轮换）与附近信息按需显示（走失内容已去除）",
            "进入报错页后直接读本地公益块并连点 3 次「换一组公益提示」验证 4 组内容互不相同；再分别模拟归属地失败/空城市/成功回调检查右侧附近信息显隐与布局；全页检索走失/团圆/宝贝回家字样应为 0。",
            "首屏公益块无需网络即完整显示（>100字）且轮换出 4 组不同内容；同步失败或城市为空时附近信息板块 display:none、公益说明宽 >400px 可见；同步成功时左栏在右栏左侧、两块均显示；页面不含走失儿童残留文案及指定页脚句。",
            t0, pass, format!("进入报错页={}，加载完成={}；内置公益轮换(不同组数={}，首屏可见={}，正文字数={}，组别='{}'，无走失字样={})；同步失败(nearbyDisp={}，容器disp={}，公益宽={}，仍可见={}，公益字数={})，空城市disp={}；同步成功(nearbyDisp={}，lLeft={} < rLeft={}，归属地='{}'，公益字数={}，无走失字样={}，无违规页脚={})（截图12、12b）",
                err_ok, loaded_err, welfare_cycle["uniq"], welfare_cycle["visible"], welfare_cycle["len"], welfare_cycle["idx"], welfare_cycle["noLost"],
                fail_res["nearbyDisp"], fail_res["wrapDisp"], fail_res["charW"], fail_res["visible"], fail_res["welfareLen"], fail_empty_city.as_str().unwrap_or(""),
                ok_res["nearbyDisp"], ok_res["lLeft"], ok_res["rLeft"], ok_res["nearby"], ok_res["welfareLen"], ok_res["noLost"], ok_res["badFooter"]));
    }

    // ---- 16. 网络安全与站点体检 ----
    {
        let t0 = Instant::now();
        let (lv_bad, bad_msg) = crate::security::phishing_check(&format!("http://alipay-login{}.xyz/signin", c.p1 % 97));
        let (lv_ok, _) = crate::security::phishing_check("https://www.icbc.com.cn/");

        set_overlay(app, "settings");
        shell_exec(app, "window.__shuApp.openSettings('privacy')").await;
        sleep_a(1000).await;
        let _ = crate::rpc::handle_rpc(app, "siteCheck", &json!({"url": format!("http://127.0.0.1:{}/secgood", c.p1)}));
        let mut got = false;
        {
            let dl = Instant::now() + Duration::from_millis(16000);
            while Instant::now() < dl {
                if shell_val(app, "window.__shuApp.lastSiteCheck() ? (window.__shuApp.lastSiteCheck().status || window.__shuApp.lastSiteCheck().score || -1) : 0").await.as_i64().unwrap_or(0) != 0 {
                    got = true; break;
                }
                sleep_a(150).await;
            }
        }
        sleep_a(600).await;
        let ui_rows = shell_val(app, "document.querySelectorAll('#siteCheckResultBox table tr').length").await.as_u64().unwrap_or(0);
        let sc = shell_val(app, "JSON.stringify(window.__shuApp.lastSiteCheck())").await;
        grab(app, &c.out_dir, "13-安全防护与站点体检结果.bmp");
        set_overlay(app, "");
        sleep_a(500).await;

        let pass = lv_bad == 2 && lv_ok == 0 && got && ui_rows >= 4 && sc["score"].as_i64().unwrap_or(-1) >= 0;
        c.rec(app, "网络安全防护（钓鱼拦截判定 + 安全响应头体检评级渲染）",
            "调用 phishing_check 检验伪品牌钓鱼域名与正常官网；在设置「隐私与安全防护」调用 siteCheck 体检带安全响应头测试页，等 siteCheckResult 回传并渲染表格。",
            "钓鱼等级=2、官网等级=0；siteCheck 返回完整报告（score 数值、grade 等级），界面表格渲染 ≥4 行检查项。",
            t0, pass, format!("钓鱼等级={}（{}），官网等级={}；体检返回={}（score={} grade={}），界面行数={}（截图13）",
                lv_bad, bad_msg, lv_ok, got, sc["score"], sc["grade"], ui_rows));
    }

    // ---- 17. 设置 11 分类 ----
    {
        let t0 = Instant::now();
        set_overlay(app, "settings");
        sleep_a(300).await;
        let cats = ["general", "appearance", "brand", "tabs", "bookmarks", "privacy", "adblock", "download", "extensions", "toolbox", "about"];
        let mut ok_list = Vec::new();
        for cat in cats {
            shell_exec(app, &format!("window.__shuApp.openSettings('{}')", cat)).await;
            sleep_a(450).await;
            let len = shell_val(app, "document.getElementById('setBody').innerHTML.length").await.as_u64().unwrap_or(0);
            if len > 300 { ok_list.push(cat); }
            if cat == "appearance" {
                sleep_a(300).await;
                grab(app, &c.out_dir, "14-设置外观8主题卡片.bmp");
            }
            if cat == "adblock" {
                grab(app, &c.out_dir, "15-设置规则库内嵌.bmp");
            }
        }
        let _ = shell_val(app, "window.__shuApp.openSettings('appearance')").await;
        sleep_a(500).await;
        let tc_cnt = shell_val(app, "document.querySelectorAll('.theme-card').length").await.as_u64().unwrap_or(0);
        let bad_top = shell_val(app, "[...document.querySelectorAll('#navbar button')].filter(b=>b.textContent.indexOf('规则库')>=0||b.textContent.indexOf('工具箱')>=0||b.textContent.indexOf('自动判定')>=0).length").await.as_u64().unwrap_or(99);
        set_overlay(app, "");
        sleep_a(500).await;
        let pass = ok_list.len() == 11 && tc_cnt == 8 && bad_top == 0;
        c.rec(app, "设置分类（参考 QQ/360 浏览器 11 类），规则库与工具箱融合进设置",
            "依次打开 11 个设置分类检查内容渲染长度，核对主题卡数量，检查顶栏按钮文本无「规则库」「工具箱」「自动判定」。",
            "11/11 分类内容长度 >300；外观 8 张主题卡；顶栏无违规独立按钮。",
            t0, pass, format!("正常分类 {}/11（{:?}），主题卡 {} 张，顶栏违规按钮数={}（截图14、15）", ok_list.len(), ok_list, tc_cnt, bad_top));
    }

    // ---- 18. 开发者面板在原网页下方 ----
    {
        let t0 = Instant::now();
        shell_exec(app, "window.__shuApp.toggleDev(true); 'ok'").await;
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/long?dev=1", c.p1));
        wait_wv_url_contains(app, "dev=1", 12000).await;
        sleep_a(1800).await;
        let v = shell_val(app, "JSON.stringify({disp:getComputedStyle(document.getElementById('devPanel')).display, devTop:document.getElementById('devPanel').getBoundingClientRect().top, vaBottom:document.getElementById('viewAnchor').getBoundingClientRect().bottom, meta:document.getElementById('devMeta').innerText.length})").await;
        grab(app, &c.out_dir, "16-开发者面板网页下方展开.bmp");
        shell_exec(app, "window.__shuApp.toggleDev(false); 'ok'").await;
        let dev_top = v["devTop"].as_f64().unwrap_or(0.0);
        let va_bottom = v["vaBottom"].as_f64().unwrap_or(0.0);
        let pass = v["disp"].as_str() == Some("flex") && dev_top >= va_bottom - 2.0 && v["meta"].as_u64().unwrap_or(0) > 20;
        c.rec(app, "开发者面板在原网页下方显示（不遮原网页）",
            "点击 DEV 打开下方 #devPanel 并导航网页，测量 #devPanel.top 与 #viewAnchor.bottom 关系及元数据填充。",
            "#devPanel display=flex 且 devTop ≥ viewAnchor.bottom - 2px；元数据字数 >20。",
            t0, pass, format!("display={}, devTop={}，viewAnchor.bottom={}（差 {}px），元数据字数={}（截图16）",
                v["disp"], dev_top, va_bottom, dev_top - va_bottom, v["meta"]));
    }

    // ---- 19. 品牌名称/图标自定义与快捷方式 ----
    {
        let t0 = Instant::now();
        let _ = crate::rpc::handle_rpc(app, "updateBranding", &json!({"appName": "枢测试品牌", "logoText": "测", "iconPreset": "wine"}));
        sleep_a(800).await;
        let dir = read_app(app, |b| b.user_data.join("shortcut_test"));
        let icon = read_app(app, |b| b.settings.branding.icon_file.clone());
        let sc = crate::rpc::handle_rpc(app, "createDesktopShortcut", &json!({"name": "枢测试快捷方式", "iconFile": icon, "dir": dir.to_string_lossy()}));
        sleep_a(500).await;
        let lnk = dir.join("枢测试快捷方式.lnk");
        let read_back = crate::win32ui::read_shortcut_info(&lnk);
        let cur_exe = std::env::current_exe().unwrap_or_default();
        let dom_name = shell_val(app, "document.getElementById('brandName').textContent").await.as_str().unwrap_or("").to_string();
        let icon_ok = read_app(app, |b| b.settings.branding.icon_file.contains("preset-wine.ico"));
        let target_ok = read_back.as_ref().map(|(t, _)| std::path::Path::new(t) == cur_exe.as_path()).unwrap_or(false);
        let icon_lnk_ok = read_back.as_ref().map(|(_, ic)| !ic.is_empty() && std::path::Path::new(ic).exists()).unwrap_or(false);
        let _ = crate::rpc::handle_rpc(app, "updateBranding", &json!({"appName": "枢浏览器", "logoText": "", "iconFile": ""}));
        c.rec(app, "浏览器名称、徽标与图标自定义 + 桌面快捷方式生成回读",
            "调用 updateBranding 改 appName 与 iconPreset=wine，读取 #brandName；调用 createDesktopShortcut 生成 .lnk 并用 IShellLinkW 回读目标与图标。",
            "Shell 名称更新；预设 wine 图标持久化；.lnk 回读目标等于当前 exe 且图标路径存在。",
            t0, dom_name == "枢测试品牌" && icon_ok && target_ok && icon_lnk_ok,
            format!("Shell名称='{}'，wine图标={}，快捷方式回读target匹配={}，回读icon有效={}", dom_name, icon_ok, target_ok, icon_lnk_ok));
    }

    // ---- 20. 本地 MV3 扩展安装与注入 ----
    {
        let t0 = Instant::now();
        let zip_path = read_app(app, |b| b.user_data.join("test-ext.zip"));
        let mk = make_test_ext_zip(&zip_path);
        let inst = mk.ok().and_then(|_| crate::rpc::handle_rpc(app, "installExtPath", &json!({"path": zip_path.to_string_lossy()})).ok());
        sleep_a(1500).await;
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/extprobe?r={}", c.p1, util::now_ms()));
        sleep_a(2000).await;
        let mut ext_attr = String::new();
        {
            let dl = Instant::now() + Duration::from_millis(16000);
            while Instant::now() < dl {
                ext_attr = tab_val(app, "document.documentElement.getAttribute('data-shu-ext') || 'NONE'").await.as_str().unwrap_or("").to_string();
                if ext_attr == "injected" { break; }
                sleep_a(200).await;
            }
        }
        let ext_count = read_app(app, |b| b.exts.len());
        c.rec(app, "本地插件安装（Chrome MV3 zip 包解析 + content script 注入执行）",
            "现场打包含 manifest_version:3 content_scripts 的 zip，installExtPath 安装后导航到本地网页，检查根节点 data-shu-ext 属性。",
            "安装成功且已安装扩展数 ≥1；网页根节点属性变为 data-shu-ext='injected'。",
            t0, inst.is_some() && ext_count >= 1 && ext_attr == "injected",
            format!("installExtPath成功={}，已安装扩展数={}，data-shu-ext='{}'", inst.is_some(), ext_count, ext_attr));
    }

    // ---- 21. 通用快捷键 SendInput 实测 ----
    {
        let t0 = Instant::now();
        let keep = read_app(app, |b| b.active_tab);
        for id in read_app(app, |b| b.tabs.iter().filter(|t| t.id != keep).map(|t| t.id).collect::<Vec<_>>()) { close_tab_safe(app, id); }
        sleep_a(500).await;
        let base_n = read_app(app, |b| b.tabs.len());
        let hwnd = read_app(app, |b| b.hwnd);
        force_foreground(hwnd);
        let ctrl = read_app(app, |b| b.active_tab_ref().and_then(|t| t.controller.clone()));
        if let Some(cw) = ctrl { unsafe { let _ = cw.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); } }
        sleep_a(800).await;

        force_foreground(hwnd); sleep_a(200).await;
        unsafe { send_combo(true, false, VK_L); }
        sleep_a(900).await;
        let focus_id = shell_val(app, "document.activeElement && document.activeElement.id").await.as_str().unwrap_or("").to_string();

        let tab_ctrl = read_app(app, |b| b.active_tab_ref().and_then(|t| t.controller.clone()));
        if let Some(cw) = tab_ctrl { unsafe { let _ = cw.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); } }
        sleep_a(400).await;
        force_foreground(hwnd); sleep_a(200).await;
        unsafe { send_combo(true, false, VK_T); }
        sleep_a(1500).await;
        let after_t = read_app(app, |b| b.tabs.len());

        force_foreground(hwnd); sleep_a(200).await;
        unsafe { send_combo(true, false, VK_W); }
        sleep_a(1200).await;
        let after_w = read_app(app, |b| b.tabs.len());
        let vis_after = unsafe { IsWindowVisible(hwnd).as_bool() };

        c.rec(app, "主流通用快捷键与主流浏览器一致（Ctrl+L / Ctrl+T / Ctrl+W 真键盘注入）",
            "焦点置于网页后用 Win32 SendInput 发送 Ctrl+L 读取 Shell 焦点元素；再发 Ctrl+T、Ctrl+W 检查标签数量变化。",
            "Ctrl+L 后 omniInput 获得焦点；Ctrl+T 标签数 +1；Ctrl+W 标签数恢复 base 且主窗口保持可见。",
            t0, focus_id == "omniInput" && after_t == base_n + 1 && after_w == base_n && vis_after,
            format!("Ctrl+L焦点='{}'；标签数 base={} → Ctrl+T后={} → Ctrl+W后={}，窗口可见={}", focus_id, base_n, after_t, after_w, vis_after));
    }

    // ---- 22. 防后台无声无图标 ----
    {
        let t0 = Instant::now();
        let hwnd = read_app(app, |b| b.hwnd);
        let (vis, ex_style, tray_ok, ctt) = unsafe {
            (IsWindowVisible(hwnd).as_bool(), GetWindowLongW(hwnd, GWL_EXSTYLE) as u32, read_app(app, |b| b.tray_ok), read_app(app, |b| b.settings.close_to_tray))
        };
        crate::win32ui::hide_to_tray(app);
        sleep_a(800).await;
        let (hidden1, muted_n) = read_app(app, |b| (b.hidden_to_tray, b.muted_by_app.len()));
        crate::win32ui::show_from_tray(app);
        sleep_a(1000).await;
        let (vis2, hidden2, muted2) = read_app(app, |b| unsafe { (IsWindowVisible(b.hwnd).as_bool(), b.hidden_to_tray, b.muted_by_app.len()) });
        let base_ok = vis && (ex_style & WS_EX_APPWINDOW.0 as u32) != 0 && (ex_style & WS_EX_TOOLWINDOW.0 as u32) == 0 && tray_ok && !ctt;
        let pass = base_ok && hidden1 && muted_n >= 1 && vis2 && !hidden2 && muted2 == 0;
        c.rec(app, "防后台无声无图标（任务栏按钮、托盘图标、隐藏自动静音与恢复）",
            "读取 GWL_EXSTYLE 检查 WS_EX_APPWINDOW、非 TOOLWINDOW、托盘图标已注册且 close_to_tray=false；调 hide_to_tray 验证自动静音后调 show_from_tray 恢复。",
            "任务栏有按钮、托盘图标在、默认彻底退出；隐藏后自动静音集合非空；恢复后可见、解除程序静音。",
            t0, pass, format!("可见={} EX_STYLE={:#x} tray_ok={} close_to_tray={}；隐藏后 hidden={} 静音数={}；恢复后 可见={} hidden={} 剩余静音={}",
                vis, ex_style, tray_ok, ctt, hidden1, muted_n, vis2, hidden2, muted2));
    }

    // ---- 23. 可选大图标网址导航主页（仅网址 / 仅搜索等布局 + 自定义磁贴） ----
    {
        let t0 = Instant::now();
        let (ud, orig_preset) = read_app(app, |b| (b.user_data.clone(), b.settings.branding.ui_preset.clone()));
        let orig_nav_tiles = read_app(app, |b| b.settings.nav_tiles.clone());

        // 1) 设置「常规与启动」里能看到主页样式与导航布局下拉，并包含仅网址/仅搜索
        set_overlay(app, "settings");
        shell_exec(app, "window.__shuApp.openSettings('general'); 'ok'").await;
        sleep_a(600).await;
        let cfg_json = shell_val(app, "JSON.stringify((function(){var h=document.getElementById('cfgHomeStyle'), n=document.getElementById('cfgNavLayout'); if(!h||!n) return {ok:false}; return {ok:true, hs:Array.from(h.options).map(function(o){return o.value;}), nl:Array.from(n.options).map(function(o){return o.value;})};})())").await;
        shell_exec(app, "window.__shuApp.closeSettings(); 'ok'").await;
        set_overlay(app, "");
        sleep_a(400).await;

        // 2) 切到 nav 主页并通过 RPC home 导航进入导航主页
        let _ = crate::rpc::handle_rpc(app, "updateSettings", &json!({"home_style":"nav", "nav_layout":"url_search"}));
        let _ = crate::rpc::handle_rpc(app, "home", &json!({}));
        wait_wv_url_contains(app, "https://app.shu.local/nav.html", 12000).await;
        sleep_a(1500).await;

        let tiles_init = tab_val(app, "document.querySelectorAll('#tileGrid .tile-card').length").await.as_u64().unwrap_or(0);
        let controls_ok = tab_val(app, "(!!document.getElementById('btnLayoutMenu') && !!document.getElementById('btnSkinCenter') && !!document.getElementById('navSearchInput') && !!document.getElementById('navSearchBtn') && !!document.getElementById('weatherLine') && !!document.getElementById('tileAddCard'))").await.as_bool().unwrap_or(false);

        // 打开「页面布局」菜单核对 6 项文本
        tab_exec(app, "document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(400).await;
        let menu_txt = tab_val(app, "document.getElementById('layoutPanel').innerText").await.as_str().unwrap_or("").to_string();
        let menu_has_all = ["自定义桌面", "常用网址", "网址+搜索", "仅搜索", "仅网址", "空白页"].iter().all(|k| menu_txt.contains(k));

        // 切「仅网址」：磁贴显示、搜索隐藏（关闭菜单后抓纯净大图标图）
        tab_exec(app, "document.getElementById('layOpt_only_url').click(); 'ok'").await;
        sleep_a(400).await;
        tab_exec(app, "if(!document.getElementById('layoutPanel').hidden) document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(500).await;
        let only_url_vis = tab_val(app, "JSON.stringify({s:!document.getElementById('searchZone').hidden, t:!document.getElementById('tilesZone').hidden})").await;
        let disk_ou = crate::settings::Settings::load(&ud);
        for _ in 0..20 {
            let wtxt = tab_val(app, "(document.getElementById('weatherLine') && document.getElementById('weatherLine').innerText) || ''").await.as_str().unwrap_or("").to_string();
            if !wtxt.is_empty() && !wtxt.contains("加载中") { break; }
            sleep_a(500).await;
        }
        shell_exec(app, "(function(){var o=document.getElementById('omniInput'); if(o){o.blur(); o.value='';} return 'ok';})()").await;
        sleep_a(150).await;
        grab(app, &c.out_dir, "18-网址导航主页-仅网址大图标.bmp");

        // 切「仅搜索」：搜索显示、磁贴隐藏
        tab_exec(app, "document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(200).await;
        tab_exec(app, "document.getElementById('layOpt_only_search').click(); 'ok'").await;
        sleep_a(400).await;
        tab_exec(app, "if(!document.getElementById('layoutPanel').hidden) document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(500).await;
        let only_search_vis = tab_val(app, "JSON.stringify({s:!document.getElementById('searchZone').hidden, t:!document.getElementById('tilesZone').hidden})").await;
        let disk_os = crate::settings::Settings::load(&ud);
        shell_exec(app, "(function(){var o=document.getElementById('omniInput'); if(o){o.blur(); o.value='';} return 'ok';})()").await;
        sleep_a(150).await;
        grab(app, &c.out_dir, "19-网址导航主页-仅搜索布局.bmp");

        // 恢复「网址+搜索」，并展开布局菜单抓主展示图
        tab_exec(app, "document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(200).await;
        tab_exec(app, "document.getElementById('layOpt_url_search').click(); document.getElementById('layoutPanel').hidden = false; document.getElementById('skinPanel').hidden = true; 'ok'").await;
        sleep_a(500).await;
        shell_exec(app, "(function(){var o=document.getElementById('omniInput'); if(o){o.blur(); o.value='';} return 'ok';})()").await;
        sleep_a(150).await;
        grab(app, &c.out_dir, "20-网址导航主页大图标磁贴与布局菜单.bmp");
        tab_exec(app, "if(!document.getElementById('layoutPanel').hidden) document.getElementById('btnLayoutMenu').click(); 'ok'").await;
        sleep_a(300).await;

        // 测试添加大图标常用网站（走真实弹窗表单）
        tab_exec(app, "(function(){document.getElementById('tileAddCard').click(); document.getElementById('tileNameInp').value='自检测试站'; document.getElementById('tileUrlInp').value='http://127.0.0.1:8888/navmark'; document.getElementById('modalOk').click(); return 'added';})()").await;
        sleep_a(900).await;
        let after_add = crate::settings::Settings::load(&ud);
        let disk_has_added = after_add.nav_tiles.iter().any(|t| t.title == "自检测试站");
        let dom_tiles_after_add = tab_val(app, "document.querySelectorAll('#tileGrid .tile-card').length").await.as_u64().unwrap_or(0);
        shell_exec(app, "(function(){var o=document.getElementById('omniInput'); if(o){o.blur(); o.value='';} return 'ok';})()").await;
        sleep_a(150).await;
        grab(app, &c.out_dir, "21-网址导航主页-添加自定义网站后.bmp");

        // 重新加载页面验证持久化
        navigate_tab(app, read_app(app, |b| b.active_tab), &preferred_home_url("speed", &orig_preset, false, "nav"));
        wait_wv_url_contains(app, "https://app.shu.local/nav.html", 10000).await;
        sleep_a(1800).await;
        let persist_in_dom = tab_val(app, "Array.from(document.querySelectorAll('#tileGrid .tile-name')).some(function(e){return e.textContent==='自检测试站';})").await.as_bool().unwrap_or(false);

        // 恢复默认磁贴并切回经典主页
        tab_exec(app, "if(window.chrome&&chrome.webview) chrome.webview.postMessage({channel:'shuPage',cmd:'navResetTiles'}); 'ok'").await;
        sleep_a(600).await;
        let after_reset = crate::settings::Settings::load(&ud).nav_tiles.len();
        let _ = crate::rpc::handle_rpc(app, "updateSettings", &json!({"home_style":"classic", "nav_layout":"url_search"}));
        with_app(app, |b| { b.settings.nav_tiles = orig_nav_tiles.clone(); b.save_settings(); });
        let _ = crate::rpc::handle_rpc(app, "home", &json!({}));
        wait_wv_url_contains(app, "https://app.shu.local/start.html", 10000).await;
        sleep_a(900).await;
        let final_hs = read_app(app, |b| b.settings.home_style.clone());

        let pass = cfg_json["ok"].as_bool() == Some(true)
            && cfg_json["hs"].to_string().contains("nav")
            && cfg_json["nl"].to_string().contains("only_url")
            && cfg_json["nl"].to_string().contains("only_search")
            && tiles_init >= 12 && controls_ok && menu_has_all
            && only_url_vis["s"].as_bool() == Some(false) && only_url_vis["t"].as_bool() == Some(true) && disk_ou.nav_layout == "only_url"
            && only_search_vis["s"].as_bool() == Some(true) && only_search_vis["t"].as_bool() == Some(false) && disk_os.nav_layout == "only_search"
            && disk_has_added && dom_tiles_after_add as usize == orig_nav_tiles.len() + 1 && persist_in_dom
            && after_reset >= 12 && final_hs == "classic"
            && tab_above_shell_z(app);

        c.rec(app, "可选大图标网址导航主页（自定义大图标网站 + 仅网址/仅搜索等布局 + 设置切换）",
            "在设置「常规与启动」核对主页样式与导航布局下拉；切换 home_style=nav 并用主页命令进入 nav.html；检查页面布局菜单 6 项、仅网址/仅搜索显隐与 settings.json 落盘；通过页面表单弹窗添加自定义网站并刷新验证持久化，再恢复默认磁贴并切回经典主页。",
            "设置页含 classic/nav 与 only_url/only_search 选项；布局菜单含自定义桌面/常用网址/网址+搜索/仅搜索/仅网址/空白页；仅网址=搜索隐藏且磁贴显示，仅搜索=搜索显示且磁贴隐藏且写盘一致；添加网站后落盘且刷新仍在；恢复默认与经典主页成功。",
            t0, pass, format!("初始磁贴数={}，控件齐全={}，菜单6项齐全={}；仅网址(搜索显示={},磁贴显示={},落盘={})，仅搜索(搜索显示={},磁贴显示={},落盘={})；添加后磁贴数={}（落盘含新站={}），刷新后仍在={}，恢复默认后数={}，最终home_style={}（截图18、19、20、21）",
                tiles_init, controls_ok, menu_has_all,
                only_url_vis["s"], only_url_vis["t"], disk_ou.nav_layout,
                only_search_vis["s"], only_search_vis["t"], disk_os.nav_layout,
                dom_tiles_after_add, disk_has_added, persist_in_dom, after_reset, final_hs));
    }

    // ---- 24. 清除缓存/清除浏览数据（工具栏入口 + 弹窗 + 隐私设置入口 + 选择性真实清理） ----
    {
        let t0 = Instant::now();
        let ud = read_app(app, |b| b.user_data.clone());
        set_overlay(app, "");
        navigate_tab(app, read_app(app, |b| b.active_tab), &format!("http://127.0.0.1:{}/nightbase?cachetest=1", c.p1));
        wait_wv_url_contains(app, "cachetest=1", 10000).await;
        sleep_a(1500).await;
        tab_exec(app, "localStorage.setItem('shu_keep_me','yes'); 'ok'").await;
        with_app(app, |b| b.push_history("缓存测试历史条目", "http://example.test/clear-me-item"));

        let btn_vis = shell_val(app, "(function(){var b=document.getElementById('btnClearCache'); return !!b && getComputedStyle(b).display!=='none' && b.getBoundingClientRect().width>30;})()").await.as_bool().unwrap_or(false);

        // A. 点工具栏「清缓存」→ 只清缓存，不动 Cookie/localStorage 与浏览历史
        let seq0 = read_app(app, |b| b.last_clear_seq);
        shell_exec(app, "document.getElementById('btnClearCache').click(); 'ok'").await;
        let done_cache = wait_until_a(15000, || read_app(app, |b| b.last_clear_seq > seq0)).await;
        sleep_a(400).await;
        let ls_after_cache = tab_val(app, "localStorage.getItem('shu_keep_me') || ''").await.as_str().unwrap_or("").to_string();
        let hist_after_cache = read_app(app, |b| b.history.len());
        let fail_after_cache = read_app(app, |b| b.last_clear_failed);

        // B. 打开「清除浏览数据」弹窗检查选项并截图
        let _ = crate::rpc::handle_rpc(app, "openClearDataModal", &json!({}));
        sleep_a(700).await;
        let modal_ui = shell_val(app, "JSON.stringify({disp:getComputedStyle(document.getElementById('clearDataModal')).display, ranges:document.getElementById('cdRange').options.length, checks:document.querySelectorAll('#cdChecks input[type=checkbox]').length})").await;
        shell_exec(app, "document.activeElement && document.activeElement.blur(); 'ok'").await;
        sleep_a(200).await;
        grab(app, &c.out_dir, "23-清除缓存按钮与清除浏览数据弹窗.bmp");

        // 勾「缓存+浏览历史」清除，不勾 Cookie/本地数据 → 历史清空、站点 localStorage 保留
        let seq1 = read_app(app, |b| b.last_clear_seq);
        shell_exec(app, "(function(){document.getElementById('cdCache').checked=true; document.getElementById('cdHistory').checked=true; document.getElementById('cdCookies').checked=false; document.getElementById('cdRange').value='all'; document.getElementById('cdOk').click(); return 'ok';})()").await;
        let done_hist = wait_until_a(15000, || read_app(app, |b| b.last_clear_seq > seq1)).await;
        sleep_a(500).await;
        let hist_cleared = read_app(app, |b| b.history.is_empty()) && !ud.join("history.json").exists();
        let ls_still_kept = tab_val(app, "localStorage.getItem('shu_keep_me') || ''").await.as_str().unwrap_or("").to_string() == "yes";

        // C. 勾选「网站本地数据」清除 → localStorage 被真正清掉（验证不是假清理）
        let seq2 = read_app(app, |b| b.last_clear_seq);
        let _ = crate::rpc::handle_rpc(app, "clearBrowsingData", &json!({"kinds":["siteData"], "range":"all"}));
        let done_site = wait_until_a(15000, || read_app(app, |b| b.last_clear_seq > seq2)).await;
        sleep_a(500).await;
        let ls_after_site = tab_val(app, "localStorage.getItem('shu_keep_me') || ''").await.as_str().unwrap_or("").to_string();

        // D. 设置「隐私与安全防护」里能看到清除缓存入口
        set_overlay(app, "settings");
        shell_exec(app, "window.__shuApp.openSettings('privacy'); 'ok'").await;
        sleep_a(700).await;
        let priv_btns = shell_val(app, "(!!document.getElementById('btnPrivacyClearCache') && !!document.getElementById('btnPrivacyClearData'))").await.as_bool().unwrap_or(false);
        shell_exec(app, "window.__shuApp.closeSettings(); 'ok'").await;
        set_overlay(app, "");
        sleep_a(400).await;

        // 恢复干净主页态
        with_app(app, |b| { b.settings.home_style = "classic".into(); b.save_settings(); });
        let _ = crate::rpc::handle_rpc(app, "home", &json!({}));
        wait_wv_url_contains(app, "https://app.shu.local/start.html", 10000).await;
        sleep_a(800).await;

        let pass = btn_vis && done_cache && fail_after_cache == 0
            && ls_after_cache == "yes" && hist_after_cache > 0
            && modal_ui["disp"].as_str() != Some("none") && modal_ui["ranges"].as_u64() == Some(3) && modal_ui["checks"].as_u64() == Some(5)
            && done_hist && hist_cleared && ls_still_kept
            && done_site && ls_after_site.is_empty()
            && priv_btns && tab_above_shell_z(app);

        c.rec(app, "清除缓存与清除浏览数据（工具栏按钮 + 主菜单 + 快捷键弹窗 + 隐私设置入口 + 按类型清理）",
            "在测试页写入 localStorage 标记并造历史记录；点击工具栏「清缓存」验证只清缓存且不清 Cookie/localStorage 与历史；打开清除浏览数据弹窗勾选缓存+历史清除验证历史落盘清空且 localStorage 保留；再勾选站点本地数据清理验证 localStorage 被真正清掉；最后检查隐私设置入口。",
            "工具栏按钮可见；只清缓存后 localStorage 与历史均保留；弹窗含 3 档时间范围与 5 个勾选项且正常显示；清历史后 history 列表清空且 history.json 删除、localStorage 保留；清本地数据后 localStorage 为空；隐私设置存在两个清理按钮。",
            t0, pass, format!("工具栏按钮={}；一键清缓存完成={}（接口失败={}，localStorage保留={}，历史保留={}条）；弹窗(disp={},时间范围={},勾选项={})；清缓存+历史后 history清空={}（localStorage仍保留={}）；勾站点本地数据后完成={}（localStorage已清空={}）；隐私设置入口={}（截图23）",
                btn_vis, done_cache, fail_after_cache, ls_after_cache == "yes", hist_after_cache,
                modal_ui["disp"], modal_ui["ranges"], modal_ui["checks"],
                hist_cleared, ls_still_kept, done_site, ls_after_site.is_empty(), priv_btns));
    }

    set_overlay(app, "");
    shu_set_dock_empty(app);
    sleep_a(500).await;
    shell_exec(app, "document.activeElement && document.activeElement.blur(); 'ok'").await;
    sleep_a(250).await;
    grab(app, &c.out_dir, "24-最终交付态主界面.bmp");
    let p = c.cases.iter().filter(|x| x.pass).count();
    let f = c.cases.len() - p;
    write_report_files(&c.out_dir, &c.cases, c.started.elapsed().as_secs_f64(), app);
    write_status(&c.out_dir, true, p, f, app);
    crate::win32ui::remove_tray(app);
    std::process::exit(if f == 0 { 0 } else { 2 });
}
