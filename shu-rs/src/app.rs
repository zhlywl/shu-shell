use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::{Rc, Weak};
use serde_json::{json, Value};
use webview2_com::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use windows::core::{Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::Win32::UI::Shell::*;
use crate::{adblock::AdBlock, bookmarks::BookmarkStore, ext, net, profiles, scripts, security, settings::Settings, shot, util};

pub type Shared = Rc<RefCell<AppInner>>;
pub type WeakShared = Weak<RefCell<AppInner>>;

pub const SHELL_MARGIN: i32 = 0;
pub const START_URL_BASE: &str = "https://app.shu.local/start.html";
pub const NAV_URL_BASE: &str = "https://app.shu.local/nav.html";
pub const ERROR_URL_BASE: &str = "https://app.shu.local/error.html";
pub const INDEX_URL: &str = "https://app.shu.local/index.html";

pub struct Tab {
    pub id: u64,
    pub core: String,
    pub incognito: bool,
    pub title: String,
    pub url: String,
    pub requested_url: String,
    pub controller: Option<ICoreWebView2Controller>,
    pub wv: Option<ICoreWebView2>,
    pub host_hwnd: HWND,
    pub loading: bool,
    pub zoom: f64,
    pub user_muted: bool,
    pub playing_audio: bool,
    pub suspended: bool,
    pub error_reason: String,
    pub error_code: String,
    pub http_ok: bool,
    pub http_target: String,
    pub http_note: String,
    pub sniffed: Vec<SniffItem>,
    pub created_ms: u64,
    pub last_active_ms: u64,
    pub reading_mode: bool,
    pub shot_count: u64,
}

#[derive(Clone, Debug)]
pub struct SniffItem {
    pub url: String,
    pub kind: String,
    pub content_type: String,
    pub ts: u64,
}

pub struct DownloadItem {
    pub id: u64,
    pub url: String,
    pub filename: String,
    pub path: String,
    pub total: i64,
    pub received: i64,
    pub state: String,
    pub op: Option<ICoreWebView2DownloadOperation>,
}

pub struct ExtItem {
    pub folder: String,
    pub name: String,
    pub version: String,
    pub enabled: bool,
    pub handles: HashMap<String, ICoreWebView2BrowserExtension>,
}

pub struct AppInner {
    pub muted_by_app: HashSet<u64>,
    pub hwnd: HWND,
    pub user_data: PathBuf,
    pub ui_dir: PathBuf,
    pub log_dir: PathBuf,
    pub shell_controller: Option<ICoreWebView2Controller>,
    pub shell_host_hwnd: HWND,
    pub retired_hosts: Vec<(HWND, u64)>,
    pub layout_pending: bool,
    pub deferred_ctrl_close: Vec<ICoreWebView2Controller>,
    pub shell_wv: Option<ICoreWebView2>,
    pub shell_ready: bool,
    pub tabs: Vec<Tab>,
    pub active_tab: u64,
    pub closed_stack: Vec<(String, String)>,
    pub history: Vec<(String, String, u64)>,
    pub settings: Settings,
    pub bookmarks: BookmarkStore,
    pub adblock: AdBlock,
    pub envs: HashMap<String, ICoreWebView2Environment>,
    pub pending_cookie_src: HashMap<u64, (ICoreWebView2, ICoreWebView2Controller)>,
    pub env_creating: HashSet<String>,
    pub env_cbs: HashMap<String, Vec<Box<dyn Fn(&ICoreWebView2Environment)>>>,
    pub ext_ready_for_env: HashSet<String>,
    pub exts: Vec<ExtItem>,
    pub downloads: Vec<DownloadItem>,
    pub view_rect: (i32, i32, i32, i32), // 相对主窗口客户区像素
    pub overlay_mode: String,           // "" 正常浏览；"settings"/"warn"/"readerModal" 时隐藏网页 WebView，保证弹窗不被遮挡
    pub find_open: bool,
    pub dock_mode: String,              // "" / "downloads" / "sniff" / "history" / "security"
    pub night: bool,
    pub hidden_to_tray: bool,
    pub tray_ok: bool,
    pub tray_hicon: Option<isize>,
    pub win_hicon: Option<isize>,
    pub taskbar_created_msg: u32,
    pub allow_once_nav: HashMap<u64, String>,
    pub events: Vec<String>,
    pub charity_cache: Option<Value>,
    pub last_clear_seq: u64,
    pub last_clear_done_ms: u64,
    pub last_clear_summary: String,
    pub last_clear_failed: usize,
    pub boss_key_registered: bool,
    pub boss_vk: u32,
    pub boss_mods: u32,
    pub boss_combo: String,
    pub selftest_mode: bool,
    pub exiting: bool,
    pub shortcuts_count: u64,
    pub fullscreen_video: bool,
    pub f11_mode: bool,
    pub maximized: bool,
}

pub fn app_log(app: &AppInner, msg: &str) {
    util::write_log(&app.log_dir, msg);
}

pub fn record_event(app: &mut AppInner, name: &str) {
    let line = format!("{} {}", util::now_ms(), name);
    if app.events.len() > 1500 {
        app.events.drain(0..500);
    }
    app.events.push(line);
}

pub fn take_pwstr_local(p: PWSTR) -> String {
    unsafe { take_pwstr(p) }
}

pub fn wv_source(wv: &ICoreWebView2) -> String {
    unsafe {
        let mut p = PWSTR::null();
        if wv.Source(&mut p).is_ok() {
            take_pwstr(p)
        } else {
            String::new()
        }
    }
}

pub fn map_virtual_host(wv: &ICoreWebView2, ui_dir: &Path) {
    unsafe {
        if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
            let host = util::to_wide("app.shu.local");
            let folder = util::to_wide(&ui_dir.to_string_lossy());
            let _ = wv3.SetVirtualHostNameToFolderMapping(
                PCWSTR(host.as_ptr()),
                PCWSTR(folder.as_ptr()),
                COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW,
            );
        }
    }
}

pub fn start_page_url(core: &str, preset: &str, night: bool) -> String {
    format!(
        "{}?ver=2.0.0&core={}&ui={}&theme={}",
        START_URL_BASE,
        core,
        preset,
        if night { "dark" } else { "light" }
    )
}

pub fn preferred_home_url(core: &str, preset: &str, night: bool, home_style: &str) -> String {
    if home_style == "nav" {
        format!("{}?ver=2.0.0&core={}&ui={}&theme={}", NAV_URL_BASE, core, preset, if night { "dark" } else { "light" })
    } else {
        start_page_url(core, preset, night)
    }
}

pub fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

pub fn error_page_url(orig_url: &str, status: i32, reason: &str, code_name: &str) -> String {
    format!(
        "{}?url={}&status={}&reason={}&code={}",
        ERROR_URL_BASE,
        urlencode(orig_url),
        status,
        urlencode(reason),
        urlencode(code_name)
    )
}

pub fn error_reason_info(status: i32) -> (&'static str, &'static str) {
    // 对应 COREWEBVIEW2_WEB_ERROR_STATUS 枚举值
    match status {
        13 => ("域名解析失败（DNS 找不到这个网址，请检查网址拼写或网络 DNS）", "ERR_NAME_NOT_RESOLVED"),
        11 => ("网络连接已断开，请检查网线或 Wi-Fi 连接", "ERR_INTERNET_DISCONNECTED"),
        2 => ("加密证书已过期（已超过有效期，系统时间或对方证书有误）", "ERR_CERT_DATE_INVALID"),
        1 => ("证书域名与访问地址不一致（域名可能被冒用）", "ERR_CERT_COMMON_NAME_INVALID"),
        3 | 5 => ("加密证书不受信任（自签名证书、内网证书或证书链不完整）", "ERR_CERT_AUTHORITY_INVALID"),
        4 => ("加密证书已被吊销", "ERR_CERT_REVOKED"),
        7 => ("连接超时（对方服务器响应太慢或网络拥堵）", "ERR_CONNECTION_TIMED_OUT"),
        12 | 6 => ("无法连接到服务器（端口未开放、服务器已停止或网络路由中断）", "ERR_CONNECTION_REFUSED"),
        9 | 10 => ("连接被对方中断或重置（若是 https 站点，可尝试改用 http 访问）", "ERR_CONNECTION_RESET"),
        8 => ("服务器返回了空白或格式错误的响应", "ERR_INVALID_SERVER_RESPONSE"),
        15 => ("网页跳转链失败（重定向过多或跳转地址无效）", "ERR_REDIRECT_FAILED"),
        17 | 18 => ("需要登录凭据（服务器或代理要求身份验证）", "ERR_AUTH_REQUIRED"),
        16 => ("网络或加密协议异常，无法完成访问（可尝试改用 http 或切换内核）", "ERR_NETWORK"),
        _ => ("无法连接到服务器（连接被拒绝、端口不可达或网络中断）", "ERR_CONNECTION_FAILED"),
    }
}

impl AppInner {
    pub fn new(
        hwnd: HWND,
        user_data: PathBuf,
        ui_dir: PathBuf,
        settings: Settings,
        selftest_mode: bool,
    ) -> Self {
        let log_dir = user_data.clone();
        let night = settings.branding.mode == "night";
        let adblock = AdBlock::new();
        let mut s = Self {
            hwnd,
            user_data: user_data.clone(),
            ui_dir,
            log_dir,
            shell_controller: None,
            shell_host_hwnd: HWND::default(),
            retired_hosts: Vec::new(),
            layout_pending: false,
            deferred_ctrl_close: Vec::new(),
            shell_wv: None,
            shell_ready: false,
            tabs: Vec::new(),
            active_tab: 0,
            closed_stack: Vec::new(),
            history: Vec::new(),
            settings,
            bookmarks: BookmarkStore::load(&user_data),
            adblock,
            envs: HashMap::new(),
            pending_cookie_src: HashMap::new(),
            env_creating: HashSet::new(),
            env_cbs: HashMap::new(),
            ext_ready_for_env: HashSet::new(),
            exts: Vec::new(),
            downloads: Vec::new(),
            view_rect: (16, 160, 1200, 720),
            overlay_mode: String::new(),
            find_open: false,
            dock_mode: String::new(),
            night,
            hidden_to_tray: false,
            tray_ok: false,
            tray_hicon: None,
            win_hicon: None,
            taskbar_created_msg: 0,
            allow_once_nav: HashMap::new(),
            events: Vec::new(),
            charity_cache: None,
            last_clear_seq: 0,
            last_clear_done_ms: 0,
            last_clear_summary: String::new(),
            last_clear_failed: 0,
            boss_key_registered: false,
            boss_vk: 0,
            boss_mods: 0,
            boss_combo: String::new(),
            muted_by_app: HashSet::new(),
            selftest_mode,
            exiting: false,
            shortcuts_count: 0,
            fullscreen_video: false,
            f11_mode: false,
            maximized: false,
        };
        let custom = s.settings.adblock_custom.clone();
        let subs = s.settings.adblock_sub_content.clone();
        s.adblock.load_from_settings(s.settings.adblock, &custom, &subs);
        // 预载已安装扩展信息（读取 manifest 获取名字）
        let ext_root = user_data.join("extensions");
        let mut loaded = Vec::new();
        for folder in s.settings.installed_extensions.clone() {
            let p = PathBuf::from(&folder);
            if p.join("manifest.json").exists() {
                if let Ok(txt) = std::fs::read_to_string(p.join("manifest.json")) {
                    if let Ok(m) = serde_json::from_str::<Value>(&txt) {
                        loaded.push((folder.clone(), m["name"].as_str().unwrap_or("扩展").to_string(), m["version"].as_str().unwrap_or("").to_string()));
                    }
                }
            }
        }
        for (folder, name, version) in loaded {
            s.exts.push(ExtItem { folder, name, version, enabled: true, handles: HashMap::new() });
        }
        let _ = ext_root;
        s.muted_by_app = HashSet::new();
        s
    }

    pub fn push_history(&mut self, title: &str, url: &str) {
        if url.starts_with("https://app.shu.local") || url.starts_with("data:") || url.is_empty() {
            return;
        }
        self.history.retain(|(_, u, _)| u != url);
        self.history.insert(0, (title.to_string(), url.to_string(), util::now_ms()));
        self.history.truncate(1500);
        let p = self.user_data.join("history.json");
        if let Ok(j) = serde_json::to_string(&self.history) {
            let _ = util::write_text_atomic(&p, &j);
        }
    }

    pub fn load_history(&mut self) {
        let p = self.user_data.join("history.json");
        if let Some(s) = util::read_text(&p) {
            if let Ok(v) = serde_json::from_str::<Vec<(String, String, u64)>>(&s) {
                self.history = v;
            }
        }
    }

    pub fn active_tab_id(&self) -> u64 {
        self.active_tab
    }

    pub fn active_tab_ref(&self) -> Option<&Tab> {
        self.tabs.iter().find(|t| t.id == self.active_tab)
    }

    pub fn active_wv(&self) -> Option<ICoreWebView2> {
        self.active_tab_ref().and_then(|t| t.wv.clone())
    }

    pub fn save_settings(&self) {
        self.settings.save(&self.user_data);
    }

    pub fn shell_post(&self, value: &Value) {
        if let Some(wv) = &self.shell_wv {
            let s = value.to_string();
            let w = util::to_wide(&s);
            unsafe {
                let _ = wv.PostWebMessageAsJson(PCWSTR(w.as_ptr()));
            }
        }
    }

    pub fn push_event(&self, name: &str, data: Value) {
        self.shell_post(&json!({ "__shuEvent": true, "name": name, "data": data }));
    }
}

pub fn with_app<F: FnOnce(&mut AppInner) -> R, R>(app: &Shared, f: F) -> R {
    f(&mut *app.borrow_mut())
}
pub fn read_app<F: FnOnce(&AppInner) -> R, R>(app: &Shared, f: F) -> R {
    f(&app.borrow())
}

pub fn wv_exec(wv: &ICoreWebView2, script: &str) {
    unsafe {
        let sw = util::to_wide(script);
        let handler = ExecuteScriptCompletedHandler::create(Box::new(|_err, _res| Ok(())));
        let _ = wv.ExecuteScript(PCWSTR(sw.as_ptr()), &handler);
    }
}

pub fn wv_exec_with<F: Fn(String) + 'static>(wv: &ICoreWebView2, script: &str, cb: F) {
    unsafe {
        let sw = util::to_wide(script);
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |_err, res| {
            cb(res);
            Ok(())
        }));
        let _ = wv.ExecuteScript(PCWSTR(sw.as_ptr()), &handler);
    }
}

pub fn wv_cdp_with<F: Fn(String) + 'static>(wv: &ICoreWebView2, method: &str, params: &str, cb: F) {
    unsafe {
        let m = util::to_wide(method);
        let p = util::to_wide(params);
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |_err, res| {
            cb(res);
            Ok(())
        }));
        let _ = wv.CallDevToolsProtocolMethod(PCWSTR(m.as_ptr()), PCWSTR(p.as_ptr()), &handler);
    }
}

pub fn cdp_capture_tab(app: &Shared, tab_id: u64, x: f64, y: f64, w: f64, h: f64, tag: &str) {
    let wv_opt = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).and_then(|t| t.wv.clone()));
    let user_data = read_app(app, |b| b.user_data.clone());
    let Some(wv) = wv_opt else {
        read_app(app, |_| ());
        crate::app::push_shot_error(app, "标签不存在");
        return;
    };
    let dir = user_data.join("screenshots");
    let _ = std::fs::create_dir_all(&dir);
    let params = shot::cdp_capture_params(x, y, w, h);
    let app_c = app.clone();
    let tag_s = tag.to_string();
    wv_cdp_with(&wv, "Page.captureScreenshot", &params, move |res| {
        match shot::decode_png_from_cdp(&res) {
            Ok(png) => {
                let fname = format!("shu-{}-{}.png", tag_s, util::stamp_for_file());
                let path = dir.join(&fname);
                match std::fs::write(&path, &png) {
                    Ok(_) => {
                        with_app(&app_c, |b| {
                            record_event(b, &format!("shot:saved:{}", path.to_string_lossy()));
                            if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                                t.shot_count += 1;
                            }
                            b.push_event("shotDone", json!({"path": path.to_string_lossy(), "w": w, "h": h}));
                        });
                    }
                    Err(e) => push_shot_error(&app_c, &format!("写截图文件失败: {}", e)),
                }
            }
            Err(e) => push_shot_error(&app_c, &e),
        }
    });
}

pub fn push_shot_error(app: &Shared, msg: &str) {
    read_app(app, |b| b.push_event("toast", json!({"text": format!("截图失败：{}", msg)})));
}

/// 对激活页或指定标签执行自定义框选截图（返回结果通过 shotDone 事件推送）
pub fn start_custom_screenshot(app: &Shared, tab_id: Option<u64>) {
    let tid = tab_id.unwrap_or_else(|| read_app(app, |b| b.active_tab));
    let wv_opt = read_app(app, |b| b.tabs.iter().find(|t| t.id == tid).and_then(|t| t.wv.clone()));
    if let Some(wv) = wv_opt {
        read_app(app, |b| b.push_event("toast", json!({"text": "请在网页上按住左键框选区域（Esc 取消）"})));
        wv_exec(&wv, shot::custom_area_picker_script());
    }
}

pub fn start_long_screenshot(app: &Shared, tab_id: Option<u64>) {
    let tid = tab_id.unwrap_or_else(|| read_app(app, |b| b.active_tab));
    let wv_opt = read_app(app, |b| b.tabs.iter().find(|t| t.id == tid).and_then(|t| t.wv.clone()));
    if let Some(wv) = wv_opt {
        // 确保截图范围覆盖整页，开启 captureBeyondViewport 即可
        read_app(app, |b| b.push_event("toast", json!({"text": "长截图：先点击起点，再滚动到结束位置点击（Esc 取消）"})));
        wv_exec(&wv, shot::long_area_picker_script());
    }
}

pub fn capture_long_with_metrics(app: &Shared, tab_id: u64, top: f64, bottom: f64) {
    let wv_opt = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).and_then(|t| t.wv.clone()));
    let Some(wv) = wv_opt else { return };
    let app_c = app.clone();
    wv_cdp_with(&wv, "Page.getLayoutMetrics", "{}", move |res| {
        let v: Value = serde_json::from_str(&res).unwrap_or_default();
        let width = v.get("cssContentSize").or_else(|| v.get("contentSize")).and_then(|s| s.get("width")).and_then(|x| x.as_f64()).unwrap_or(1280.0);
        let top = top.max(0.0);
        let bottom = bottom.max(top + 20.0);
        cdp_capture_tab(&app_c, tab_id, 0.0, top, width, bottom - top, "long");
    });
}

/// 切换标签页（负责唤醒后台休眠标签、更新视图与界面）
pub fn activate_tab(app: &Shared, tab_id: u64) {
    with_app(app, |b| {
        b.active_tab = tab_id;
        b.overlay_mode = String::new();
        b.fullscreen_video = false;
        for t in b.tabs.iter_mut() {
            if t.id == tab_id {
                t.last_active_ms = util::now_ms();
                t.suspended = false;
                if let Some(wv) = &t.wv {
                    unsafe {
                        if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
                            let _ = wv3.Resume();
                        }
                    }
                }
            }
        }
        layout_webviews_inner(b);
    });
    push_shell_state(app);
}

pub fn push_shell_state(app: &Shared) {
    let payload = read_app(app, |b| {
        let tabs: Vec<Value> = b.tabs.iter().map(|t| {
            json!({
                "id": t.id,
                "title": if t.title.is_empty() { t.core_title_label() } else { t.title.clone() },
                "url": t.url,
                "core": t.core,
                "coreLabel": profiles::core_label(&t.core),
                "loading": t.loading,
                "incognito": t.incognito,
                "muted": t.user_muted,
                "audio": t.playing_audio,
                "isActive": t.id == b.active_tab,
            })
        }).collect();
        let active_downloads = b.downloads.iter().filter(|d| d.state == "in_progress").count();
        let active_sniff = b.active_tab_ref().map(|t| t.sniffed.len()).unwrap_or(0);
        let (core, zoom, http_bar) = match b.active_tab_ref() {
            Some(t) => (profiles::normalize_core(&t.core).to_string(), t.zoom, if t.http_ok && t.error_reason.len() > 0 { json!({"show": true, "target": t.http_target, "msg": t.http_note, "reason": t.error_reason}) } else { json!({"show": false}) }),
            None => ("speed".to_string(), 1.0, json!({"show": false})),
        };
        json!({
            "tabs": tabs,
            "activeTab": b.active_tab,
            "night": b.night,
            "uiPreset": b.settings.branding.ui_preset,
            "appName": b.settings.branding.app_name,
            "logoText": b.settings.branding.logo_text,
            "bookmarksBar": b.settings.bookmarks_bar,
            "bookmarks": b.bookmarks.items.iter().map(|bk| json!({"id": bk.id, "title": bk.title, "url": bk.url, "folder": bk.folder})).collect::<Vec<_>>(),
            "adblockBlocked": b.adblock.blocked_total,
            "adblockEnabled": b.adblock.enabled,
            "activeDownloads": active_downloads,
            "activeSniff": active_sniff,
            "downloads": b.downloads.iter().rev().take(100).map(|d| json!({
                "id": d.id, "filename": d.filename, "path": d.path, "url": d.url, "total": d.total, "received": d.received, "state": d.state
            })).collect::<Vec<_>>(),
            "sniffed": b.active_tab_ref().map(|t| t.sniffed.iter().map(|s| json!({"url": s.url, "kind": s.kind, "ct": s.content_type, "ts": s.ts})).collect::<Vec<_>>()).unwrap_or_default(),
            "history": b.history.iter().take(150).map(|(t, u, ts)| json!({"title": t, "url": u, "ts": ts})).collect::<Vec<_>>(),
            "dock": b.dock_mode,
            "findOpen": b.find_open,
            "overlay": b.overlay_mode,
            "core": core,
            "zoom": zoom,
            "httpBar": http_bar,
            "muted": b.active_tab_ref().map(|t| t.user_muted).unwrap_or(false),
        })
    });
    read_app(app, |b| b.shell_post(&json!({ "__shuEvent": true, "name": "state", "data": payload })));
}

impl Tab {
    pub fn core_title_label(&self) -> String {
        format!("新标签页 · {}", profiles::core_label(&self.core))
    }
}


pub fn reap_retired_hosts(app: &Shared) {
    let now = util::now_ms();
    let old: Vec<HWND> = with_app(app, |b| {
        let mut keep = Vec::new();
        let mut out = Vec::new();
        for (h, ts) in b.retired_hosts.drain(..) {
            if now.saturating_sub(ts) > 8000 { out.push(h); } else { keep.push((h, ts)); }
        }
        b.retired_hosts = keep;
        out
    });
    for h in old { destroy_hwnd_safe(h); }
}


pub const WM_APP_CLOSE_CTRL: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 0x78;

/// 绝不在 WebView2 事件/完成回调栈内直接 Close Controller，投递消息回主消息循环空闲上下文再关闭。
pub fn defer_close_controller(app: &Shared, c: ICoreWebView2Controller) {
    let hwnd = with_app(app, |b| { b.deferred_ctrl_close.push(c); b.hwnd });
    unsafe {
        let _ = windows::Win32::UI::WindowsAndMessaging::PostMessageW(
            Some(hwnd), WM_APP_CLOSE_CTRL, windows::Win32::Foundation::WPARAM(0), windows::Win32::Foundation::LPARAM(0)
        );
    }
}

pub fn flush_deferred_closes(app: &Shared) {
    let list: Vec<ICoreWebView2Controller> = with_app(app, |b| b.deferred_ctrl_close.drain(..).collect());
    for c in list { unsafe { let _ = c.Close(); } }
}

pub const WM_APP_RELAYOUT: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 0x77;

pub fn create_host_child(parent: HWND) -> HWND {
    unsafe {
        let cls = util::to_wide("Static");
        let h = CreateWindowExW(
            windows::Win32::UI::WindowsAndMessaging::WINDOW_EX_STYLE(0),
            PCWSTR(cls.as_ptr()),
            PCWSTR::null(),
            WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
            0, 0, 200, 200,
            Some(parent), None, None, None,
        ).unwrap_or_default();
        ShowWindow(h, SW_SHOW);
        h
    }
}
pub fn destroy_hwnd_safe(h: HWND) {
    if !h.is_invalid() && h.0 != std::ptr::null_mut() {
        unsafe { let _ = windows::Win32::UI::WindowsAndMessaging::DestroyWindow(h); }
    }
}

/// 只投递异步重排消息，绝不在持有 AppInner 借用时执行 SetWindowPos/ShowWindow 等同步 Win32 调用（防 RefCell 重入 panic）。
pub fn layout_webviews_inner(b: &mut AppInner) {
    if b.layout_pending { return; }
    b.layout_pending = true;
    unsafe {
        let _ = windows::Win32::UI::WindowsAndMessaging::PostMessageW(
            Some(b.hwnd), WM_APP_RELAYOUT, windows::Win32::Foundation::WPARAM(0), windows::Win32::Foundation::LPARAM(0)
        );
    }
}

/// 在无 AppInner 借用状态下快照所需句柄与控制器，随后在借用外执行所有同步窗口与 WebView2 几何调整。
pub fn layout_webviews(app: &Shared) {
    unsafe {
        struct TabGeo { ctrl: Option<ICoreWebView2Controller>, host: HWND, show: bool, r: RECT }
        let (hwnd, shell_host, shell_ctrl, w_rect, tabs_snap, layout_ok) = with_app(app, |b| {
            b.layout_pending = false;
            let mut rc = RECT::default();
            let _ = GetClientRect(b.hwnd, &mut rc);
            let ww = (rc.right - rc.left).max(200);
            let wh = (rc.bottom - rc.top).max(120);
            let sm = SHELL_MARGIN;
            let hide_for_overlay = !b.overlay_mode.is_empty();
            let tvec: Vec<TabGeo> = b.tabs.iter().map(|t| {
                let show = t.id == b.active_tab && !hide_for_overlay;
                let r = if b.fullscreen_video || b.f11_mode {
                    RECT { left: 0, top: 0, right: ww, bottom: wh }
                } else {
                    RECT {
                        left: b.view_rect.0, top: b.view_rect.1,
                        right: (b.view_rect.0 + b.view_rect.2).min(ww - sm).max(b.view_rect.0 + 20),
                        bottom: (b.view_rect.1 + b.view_rect.3).min(wh - sm).max(b.view_rect.1 + 20),
                    }
                };
                TabGeo { ctrl: t.controller.clone(), host: t.host_hwnd, show, r }
            }).collect();
            (b.hwnd, b.shell_host_hwnd, b.shell_controller.clone(), (ww, wh), tvec, true)
        });
        let _ = layout_ok;
        let (ww, wh) = w_rect;
        let sm = SHELL_MARGIN;
        if !shell_host.is_invalid() && shell_host.0 != std::ptr::null_mut() {
            let sw = (ww - 2 * sm).max(50);
            let sh = (wh - 2 * sm).max(50);
            let _ = SetWindowPos(shell_host, None, sm, sm, sw, sh, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
        if let Some(sc) = shell_ctrl {
            let sw = (ww - 2 * sm).max(50);
            let sh = (wh - 2 * sm).max(50);
            let _ = sc.SetBounds(RECT { left: 0, top: 0, right: sw, bottom: sh });
            let _ = sc.SetIsVisible(true);
        }
        let overlay_open = tabs_snap.iter().all(|tg| !tg.show);
        if overlay_open {
            // 设置/书签等覆盖层打开时，Shell 宿主必须压在标签网页之上
            if !shell_host.is_invalid() && shell_host.0 != std::ptr::null_mut() {
                let sw = (ww - 2 * sm).max(50);
                let sh = (wh - 2 * sm).max(50);
                let _ = SetWindowPos(shell_host, Some(HWND_TOP), sm, sm, sw, sh, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
        }
        for tg in tabs_snap {
            let has_host = !tg.host.is_invalid() && tg.host.0 != std::ptr::null_mut();
            if tg.show {
                let w = (tg.r.right - tg.r.left).max(20);
                let h = (tg.r.bottom - tg.r.top).max(20);
                if has_host {
                    // 关键：激活标签宿主必须显式置于 Shell 宿主之上，否则被 Shell #workspace 不透明白底完全遮住（白屏）
                    let _ = SetWindowPos(tg.host, Some(HWND_TOP), tg.r.left, tg.r.top, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                }
                if let Some(ctrl) = tg.ctrl {
                    let _ = ctrl.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h });
                    let _ = ctrl.SetIsVisible(true);
                }
            } else {
                if let Some(ctrl) = tg.ctrl {
                    let _ = ctrl.SetIsVisible(false);
                }
                if has_host {
                    let _ = ShowWindow(tg.host, SW_HIDE);
                }
            }
        }
        let _ = hwnd;
    }
}

pub fn ensure_profile_env(app: &Shared, key: &str, cb: impl Fn(&ICoreWebView2Environment) + 'static) {
    let existing = read_app(app, |b| b.envs.get(key).cloned());
    if let Some(env) = existing {
        cb(&env);
        return;
    }
    let mut start_create = false;
    with_app(app, |b| {
        b.env_cbs.entry(key.to_string()).or_default().push(Box::new(move |env| cb(env)));
        if !b.env_creating.contains(key) {
            b.env_creating.insert(key.to_string());
            start_create = true;
        }
    });
    if !start_create {
        return;
    }
    let dir = match key {
        "core" => read_app(app, |b| b.user_data.join("profiles").join("core")),
        "compat" => read_app(app, |b| b.user_data.join("profiles").join("compat")),
        "legacy" => read_app(app, |b| b.user_data.join("profiles").join("legacy")),
        _ => read_app(app, |b| b.user_data.join("profiles").join("incognito_tmp")),
    };
    let _ = std::fs::create_dir_all(&dir);
    let extra_args = read_app(app, |b| b.settings.extra_browser_args());
    let mut opts = webview2_com::CoreWebView2EnvironmentOptions::default();
    unsafe {
        opts.set_are_browser_extensions_enabled(true);
        if !extra_args.trim().is_empty() {
            opts.set_additional_browser_arguments(extra_args.clone());
        }
        if key == "incognito" {
            opts.set_exclusive_user_data_folder_access(false);
        }
    }
    let com_opts: ICoreWebView2EnvironmentOptions = opts.into();
    let ud_w = util::to_wide(&dir.to_string_lossy());
    let key_s = key.to_string();
    let app_c = app.clone();
    let app_err = app.clone();
    let key_err = key_s.clone();
    unsafe {
        let res = CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            PCWSTR(ud_w.as_ptr()),
            Some(&com_opts),
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |err, env_opt| {
                err?;
                let Some(env) = env_opt else { return Ok(()); };
                let callbacks = with_app(&app_c, |b| {
                    b.envs.insert(key_s.clone(), env.clone());
                    b.env_creating.remove(&key_s);
                    b.env_cbs.remove(&key_s).unwrap_or_default()
                });
                for c in &callbacks {
                    c(&env);
                }
                Ok(())
            })),
        );
        if let Err(e) = res {
            with_app(&app_err, |b| {
                b.env_creating.remove(&key_err);
                b.env_cbs.remove(&key_err);
                app_log(b, &format!("环境创建失败 {}: {}", key_err, e.message()));
            });
        }
    }
}

pub fn choose_core_for(app: &AppInner, url: &str, explicit: Option<&str>) -> String {
    if let Some(c) = explicit {
        if !c.is_empty() {
            return profiles::normalize_core(c).to_string();
        }
    }
    if let Some(host) = url::Url::parse(url).ok().and_then(|u| u.host_str().map(|s| s.to_lowercase())) {
        for (dom, c) in &app.settings.domain_cores {
            if util::domain_matches(&host, dom) {
                return profiles::normalize_core(c).to_string();
            }
        }
    }
    profiles::normalize_core(&app.settings.default_core).to_string()
}

pub fn normalize_nav_input(app: &AppInner, input: &str) -> String {
    let t = input.trim();
    if t.is_empty() {
        return preferred_home_url(&app.settings.default_core, &app.settings.branding.ui_preset, app.night, &app.settings.home_style);
    }
    if t == "shu://home" || t == "about:blank#shu" || t == "newtab" {
        return preferred_home_url(&app.settings.default_core, &app.settings.branding.ui_preset, app.night, &app.settings.home_style);
    }
    if t.starts_with("https://") || t.starts_with("http://") || t.starts_with("file://") || t.starts_with("data:") {
        return t.to_string();
    }
    // 域名样式：含点且无空格 -> 默认 https
    if !t.contains(' ') && (t.contains('.') || t.starts_with("localhost")) && !t.starts_with("localhost/") {
        return format!("https://{}", t);
    }
    if t.starts_with("localhost") || t.parse::<std::net::Ipv4Addr>().is_ok() {
        return format!("http://{}", t);
    }
    format!("{}{}", app.settings.search_engine, urlencode(t))
}

pub fn create_tab(app: &Shared, url: &str, core: Option<&str>, incognito: bool, activate: bool) -> u64 {
    let host_hwnd = create_host_child(read_app(app, |b| b.hwnd));
    let (tab_id, nav_url, core_final, env_key) = {
        let mut b = app.borrow_mut();
        let core_final = choose_core_for(&b, url, core);
        let nav_url = if url.trim().is_empty() {
            preferred_home_url(&core_final, &b.settings.branding.ui_preset, b.night, &b.settings.home_style)
        } else {
            normalize_nav_input(&b, url)
        };
        let tab_id = util::now_ms().wrapping_mul(31) ^ util::next_seq().wrapping_mul(7919);
        let tab_id = tab_id | 1;
        let env_key = profiles::env_key_for_core(&core_final, incognito);
        b.tabs.push(Tab {
            id: tab_id,
            core: core_final.clone(),
            incognito,
            title: format!("新标签页 · {}", profiles::core_label(&core_final)),
            url: nav_url.clone(),
            requested_url: nav_url.clone(),
            controller: None,
            wv: None,
            host_hwnd,
            loading: true,
            zoom: 1.0,
            user_muted: false,
            playing_audio: false,
            suspended: false,
            error_reason: String::new(),
            error_code: String::new(),
            http_ok: false,
            http_target: String::new(),
            http_note: String::new(),
            sniffed: Vec::new(),
            created_ms: util::now_ms(),
            last_active_ms: util::now_ms(),
            reading_mode: false,
            shot_count: 0,
        });
        if activate || b.tabs.len() == 1 {
            b.active_tab = tab_id;
        }
        (tab_id, nav_url, core_final, env_key)
    };

    let app_c = app.clone();
    let url_for_cb = nav_url.clone();
    ensure_profile_env(app, &env_key, move |env| {
        create_tab_webview_on_env(&app_c, tab_id, env.clone(), &url_for_cb);
    });
    push_shell_state(app);
    tab_id
}

pub fn create_tab_webview_on_env(app: &Shared, tab_id: u64, env: ICoreWebView2Environment, initial_url: &str) {
    let (core, new_host) = read_app(app, |b| {
        let t = b.tabs.iter().find(|t| t.id == tab_id);
        (t.map(|t| t.core.clone()).unwrap_or_else(|| "speed".into()), t.map(|t| t.host_hwnd).unwrap_or_default())
    });
    if new_host.is_invalid() || new_host.0 == std::ptr::null_mut() { return; }
    let app_c = app.clone();
    let initial = initial_url.to_string();
    unsafe {
        let _ = env.CreateCoreWebView2Controller(
            new_host,
            &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |err, ctrl_opt| {
                err?;
                let Some(ctrl) = ctrl_opt else { return Ok(()); };
                let wv = ctrl.CoreWebView2()?;
                // 清理同标签旧的 controller（切核重建时会用到）；若切核期间又切到别的内核，丢弃过期回调
                let core_cb = core.clone();
                with_app(&app_c, |b| app_log(b, &format!("on_ctrl_ready core={} stale_check", core_cb)));
    let (old_ctrl, stale, target_nav) = with_app(&app_c, |b| {
                    if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                        if t.core != core_cb {
                            return (None, true, String::new());
                        }
                        let old = t.controller.take();
                        let tgt = if !t.requested_url.is_empty() && t.requested_url != initial { t.requested_url.clone() } else { initial.clone() };
                        t.controller = Some(ctrl.clone());
                        t.wv = Some(wv.clone());
                        t.url = tgt.clone();
                        t.requested_url = tgt.clone();
                        t.loading = true;
                        (old, false, tgt)
                    } else {
                        (None, true, String::new())
                    }
                });
                if stale {
                    defer_close_controller(&app_c, ctrl);
                    return Ok(());
                }
                if let Some(oc) = old_ctrl {
                    defer_close_controller(&app_c, oc);
                }

                // 基础设置与 UA
                if let Ok(settings) = wv.Settings() {
                    let _ = settings.SetIsScriptEnabled(true);
                    let _ = settings.SetIsWebMessageEnabled(true);
                    let _ = settings.SetAreDevToolsEnabled(true);
                    let _ = settings.SetAreDefaultScriptDialogsEnabled(true);
                    let _ = settings.SetIsZoomControlEnabled(false); // Ctrl+滚轮也走壳层统一缩放
                    let _ = settings.SetIsStatusBarEnabled(false);
                    if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() { let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false); }
                    if let Ok(s2) = settings.cast::<ICoreWebView2Settings2>() {
                        let ua = util::to_wide(profiles::ua_for_core(&core));
                        let _ = s2.SetUserAgent(PCWSTR(ua.as_ptr()));
                    }
                }
                map_virtual_host(&wv, &read_app(&app_c, |b| b.ui_dir.clone()));
                // 过滤器：广告拦截与嗅探需要在所有请求上回调
                let star = util::to_wide("*");
                let _ = wv.AddWebResourceRequestedFilter(PCWSTR(star.as_ptr()), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);

                crate::events::attach_tab_events(&app_c, tab_id, &ctrl, &wv);
                crate::app::register_extensions_for_tab(&app_c, tab_id, &wv);

                let night = read_app(&app_c, |b| b.night);
                set_controller_bg(&ctrl, night);

                // 手势脚本按设置决定是否注入
                let gestures = read_app(&app_c, |b| b.settings.gestures);
                if gestures {
                    let gj = util::to_wide(crate::scripts::gesture_bootstrap_js());
                    let _ = wv.AddScriptToExecuteOnDocumentCreated(PCWSTR(gj.as_ptr()), &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(|_, _| Ok(()))));
                }

                finish_nav_or_migrate(&app_c, tab_id, &wv, &initial, &target_nav);
                layout_webviews(&app_c);
                push_shell_state(&app_c);
                if read_app(&app_c, |b| b.active_tab == tab_id && b.overlay_mode.is_empty()) {
                    let _ = ctrl.MoveFocus(webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
                Ok(())
            })),
        );
    }
}

pub fn set_controller_bg(ctrl: &ICoreWebView2Controller, night: bool) {
    unsafe {
        if let Ok(c2) = ctrl.cast::<ICoreWebView2Controller2>() {
            let color = if night {
                COREWEBVIEW2_COLOR { A: 255, R: 18, G: 20, B: 23 }
            } else {
                COREWEBVIEW2_COLOR { A: 255, R: 255, G: 255, B: 255 }
            };
            let _ = c2.SetDefaultBackgroundColor(color);
        }
    }
}


pub fn close_tab(app: &Shared, tab_id: u64) {
    close_tab_safe(app, tab_id);
}

pub fn close_tab_safe(app: &Shared, tab_id: u64) {
    let mut close_list: Vec<ICoreWebView2Controller> = Vec::new();
    let removed: Option<Option<u64>> = with_app(app, |b| {
        let idx = b.tabs.iter().position(|t| t.id == tab_id)?;
        if let Some((_, oc)) = b.pending_cookie_src.remove(&tab_id) { close_list.push(oc); }
        let mut t = b.tabs.remove(idx);
        if !t.incognito && !t.url.starts_with("https://app.shu.local") && t.url.starts_with("http") {
            b.closed_stack.push((t.url.clone(), t.core.clone()));
            if b.closed_stack.len() > 25 {
                b.closed_stack.remove(0);
            }
        }
        let next_active = if b.active_tab == tab_id {
            if b.tabs.is_empty() {
                b.active_tab = 0;
                None
            } else {
                let pick = b.tabs[idx.min(b.tabs.len() - 1)].id;
                b.active_tab = pick;
                Some(pick)
            }
        } else {
            Some(b.active_tab)
        };
        let ctl = t.controller.take();
        let _ = t.wv.take();
        b.retired_hosts.push((t.host_hwnd, util::now_ms()));
        if let Some(c) = ctl { close_list.push(c); }
        layout_webviews_inner(b);
        Some(next_active)
    });
    for c in close_list { unsafe { let _ = c.Close(); } }
    if removed.is_none() {
        return;
    }
    record_event_pub(app, "tab:close");
    if let Some(next) = removed {
        if let Some(nid) = next {
            activate_tab(app, nid);
        } else {
            let (c, pr, nt, hs) = read_app(app, |b| (b.settings.default_core.clone(), b.settings.branding.ui_preset.clone(), b.night, b.settings.home_style.clone()));
            create_tab(app, &preferred_home_url(&c, &pr, nt, &hs), Some(&c), false, true);
        }
    }
    push_shell_state(app);
}

pub fn record_event_pub(app: &Shared, name: &str) {
    with_app(app, |b| record_event(b, name));
}

pub fn reopen_closed_tab(app: &Shared) {
    let last = with_app(app, |b| b.closed_stack.pop());
    if let Some((url, core)) = last {
        create_tab(app, &url, Some(&core), false, true);
    }
}

pub fn navigate_tab(app: &Shared, tab_id: u64, input: &str) {
    let nav = read_app(app, |b| normalize_nav_input(b, input));
    let wv = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).and_then(|t| t.wv.clone()));
    if let Some(wv) = wv {
        with_app(app, |b| {
            if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                t.requested_url = nav.clone();
                t.url = nav.clone();
                t.http_ok = false;
                t.http_target.clear();
                if !nav.contains("/error.html") {
                    t.error_reason.clear();
                    t.error_code.clear();
                    t.http_note.clear();
                }
                t.loading = true;
            }
        });
        unsafe {
            let w = util::to_wide(&nav);
            let _ = wv.Navigate(PCWSTR(w.as_ptr()));
        }
        push_shell_state(app);
    } else {
        with_app(app, |b| {
            if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                t.requested_url = nav.clone();
                t.url = nav.clone();
                t.http_ok = false;
                t.http_target.clear();
                if !nav.contains("/error.html") {
                    t.error_reason.clear();
                    t.error_code.clear();
                    t.http_note.clear();
                }
                t.loading = true;
            }
        });
        push_shell_state(app);
    }
}

pub fn switch_tab_core(app: &Shared, tab_id: u64, new_core: &str, remember_domain: bool) {
    let nc = profiles::normalize_core(new_core).to_string();
    let cur = read_app(app, |b| {
        b.tabs.iter().find(|t| t.id == tab_id).map(|t| (t.core.clone(), t.incognito, t.url.clone()))
    });
    let Some((old_core, incognito, old_url)) = cur else { return };
    let final_url = if old_url.starts_with(START_URL_BASE) || old_url.starts_with(NAV_URL_BASE) {
        let (pr, nt, hs) = read_app(app, |b| (b.settings.branding.ui_preset.clone(), b.night, b.settings.home_style.clone()));
        preferred_home_url(&nc, &pr, nt, &hs)
    } else {
        old_url.clone()
    };
    if remember_domain {
        let host = util::host_of(&final_url);
        if !host.is_empty() {
            with_app(app, |b| {
                b.settings.domain_cores.insert(host, nc.clone());
                b.save_settings();
            });
        }
    }
    let has_live_wv = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.wv.is_some()).unwrap_or(false));
    if old_core == nc && has_live_wv {
        return;
    }
    let old_env_key = profiles::env_key_for_core(&old_core, incognito);
    let new_env_key = profiles::env_key_for_core(&nc, incognito);
    let cross_env = old_env_key != new_env_key;
    let old_pair = with_app(app, |b| {
        b.tabs.iter_mut().find(|t| t.id == tab_id).and_then(|t| {
            t.core = nc.clone();
            t.url = final_url.clone();
            t.requested_url = final_url.clone();
            t.loading = true;
            let owv = t.wv.take();
            let octrl = t.controller.take();
            match (owv, octrl) {
                (Some(w), Some(c)) => Some((w, c)),
                _ => None,
            }
        })
    });
    if let Some((ow, oc)) = old_pair {
        if cross_env {
            // 旧控制器先隐藏不关闭，等新标签 CookieManager 就绪、Cookie 复制完成后再关闭
            unsafe {
                let _ = oc.SetIsVisible(false);
            }
            let oh = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.host_hwnd).unwrap_or_default());
            if !oh.is_invalid() && oh.0 != std::ptr::null_mut() { unsafe { let _ = ShowWindow(oh, SW_HIDE); } }
            with_app(app, |b| { b.pending_cookie_src.insert(tab_id, (ow, oc)); });
        } else {
            defer_close_controller(app, oc);
        }
    }
    record_event_pub(app, &format!("core:switch:{}", nc));

    let app_c = app.clone();
    let url_for_cb = final_url.clone();
    ensure_profile_env(app, &new_env_key, move |env| {
        create_tab_webview_on_env(&app_c, tab_id, env.clone(), &url_for_cb);
    });
    push_shell_state(app);
}

pub fn finish_nav_or_migrate(app: &Shared, tab_id: u64, new_wv: &ICoreWebView2, cookie_url: &str, target_nav: &str) {
    let job = with_app(app, |b| b.pending_cookie_src.remove(&tab_id));
    let Some((old_wv, old_ctrl)) = job else {
        let u = util::to_wide(target_nav);
        unsafe { let _ = new_wv.Navigate(PCWSTR(u.as_ptr())); }
        return;
    };
    let tab_exists = read_app(app, |b| b.tabs.iter().any(|t| t.id == tab_id));
    if !tab_exists {
        unsafe { let _ = old_ctrl.Close(); }
        return;
    }
    let src_cm = old_wv.cast::<ICoreWebView2_2>().ok().and_then(|w2| unsafe { w2.CookieManager().ok() });
    let dst_cm = new_wv.cast::<ICoreWebView2_2>().ok().and_then(|w2| unsafe { w2.CookieManager().ok() });
    let (Some(scm), Some(dcm)) = (src_cm, dst_cm) else {
        unsafe { let _ = old_ctrl.Close(); }
        let u = util::to_wide(target_nav);
        unsafe { let _ = new_wv.Navigate(PCWSTR(u.as_ptr())); }
        return;
    };
    let nw = new_wv.clone();
    let app_c = app.clone();
    let nav_s = target_nav.to_string();
    let u_w = util::to_wide(cookie_url);
    unsafe {
        let _ = scm.GetCookies(
            PCWSTR(u_w.as_ptr()),
            &GetCookiesCompletedHandler::create(Box::new(move |_err, list_opt| {
                if let Some(list) = list_opt {
                    let mut n: u32 = 0;
                    if list.Count(&mut n).is_ok() {
                        for i in 0..n {
                            if let Ok(ck) = list.GetValueAtIndex(i) {
                                if let Ok(new_ck) = dcm.CopyCookie(&ck) {
                                    let _ = dcm.AddOrUpdateCookie(&new_ck);
                                }
                            }
                        }
                    }
                }
                defer_close_controller(&app_c, old_ctrl);
                let uw = util::to_wide(&nav_s);
                let _ = nw.Navigate(PCWSTR(uw.as_ptr()));
                Ok(())
            })),
        );
    }
}

impl Tab {
    pub fn core_env_key(&self) -> String {
        profiles::env_key_for_core(&self.core, self.incognito)
    }
}

/// 首次在某 Profile 上注册已安装的扩展（按环境/Profile 一次即可，该 Profile 下所有标签共享）
pub fn register_extensions_for_tab(app: &Shared, tab_id: u64, wv: &ICoreWebView2) {
    let env_key = read_app(app, |b| b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.core_env_key()).unwrap_or_default());
    if env_key.is_empty() || env_key == "incognito" {
        return;
    }
    let need = with_app(app, |b| {
        if b.ext_ready_for_env.contains(&env_key) {
            false
        } else {
            b.ext_ready_for_env.insert(env_key.clone());
            true
        }
    });
    if !need {
        return;
    }
    let Some(p7) = profile7_of_webview(wv) else { return };
    add_all_extensions_to_profile(app, &env_key, &p7);
}

pub fn profile7_of_webview(wv: &ICoreWebView2) -> Option<ICoreWebView2Profile7> {
    unsafe {
        let wv13 = wv.cast::<ICoreWebView2_13>().ok()?;
        let prof = wv13.Profile().ok()?;
        prof.cast::<ICoreWebView2Profile7>().ok()
    }
}

fn add_all_extensions_to_profile(app: &Shared, env_key: &str, p7: &ICoreWebView2Profile7) {
    let items: Vec<(usize, String)> = read_app(app, |b| {
        b.exts.iter().enumerate().filter(|(_, e)| e.enabled).map(|(i, e)| (i, e.folder.clone())).collect()
    });
    for (idx, folder) in items {
        let has_handle = read_app(app, |b| b.exts.get(idx).map(|e| e.handles.contains_key(env_key)).unwrap_or(true));
        if has_handle {
            continue;
        }
        let p7c = p7.clone();
        let app_cl = app.clone();
        let ek = env_key.to_string();
        let folder_w = util::to_wide(&folder);
        unsafe {
            let _ = p7c.AddBrowserExtension(
                PCWSTR(folder_w.as_ptr()),
                &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |err, ext_opt| {
                    err?;
                    if let Some(ext) = ext_opt {
                        let mut id_str = String::new();
                        unsafe {
                            let mut p = PWSTR::null();
                            if ext.Id(&mut p).is_ok() { id_str = take_pwstr(p); }
                        }
                        with_app(&app_cl, |b| {
                            if let Some(item) = b.exts.get_mut(idx) {
                                item.handles.insert(ek.clone(), ext);
                            }
                            record_event(b, &format!("ext:added:{}:{}", ek, id_str));
                            b.push_event("extensionsChanged", json!({}));
                        });
                    } else {
                        with_app(&app_cl, |b| {
                            record_event(b, &format!("ext:add_fail:{}", ek));
                            app_log(b, "扩展安装失败（AddBrowserExtension 返回空）");
                        });
                    }
                    Ok(())
                })),
            );
        }
    }
}

/// 把新装/新启用的扩展推送到所有已创建的内核 Profile
pub fn sync_extensions_to_all_profiles(app: &Shared) {
    let keys: Vec<String> = read_app(app, |b| b.ext_ready_for_env.iter().cloned().collect());
    for k in keys {
        let wv = read_app(app, |b| b.tabs.iter().find(|t| t.core_env_key() == k && t.wv.is_some()).and_then(|t| t.wv.clone()));
        if let Some(wv) = wv {
            if let Some(p7) = profile7_of_webview(&wv) {
                add_all_extensions_to_profile(app, &k, &p7);
            }
        }
    }
}

pub fn toggle_extension(app: &Shared, folder: &str, enable: bool) -> std::result::Result<(), String> {
    let handles: Vec<ICoreWebView2BrowserExtension> = read_app(app, |b| {
        b.exts.iter().find(|e| e.folder == folder).map(|e| e.handles.values().cloned().collect()).unwrap_or_default()
    });
    for h in handles {
        unsafe {
            let _ = h.Enable(enable, &BrowserExtensionEnableCompletedHandler::create(Box::new(move |err| { err?; Ok(()) })));
        }
    }
    with_app(app, |b| {
        if let Some(e) = b.exts.iter_mut().find(|e| e.folder == folder) {
            e.enabled = enable;
            b.save_settings();
        }
    });
    Ok(())
}

pub fn remove_extension(app: &Shared, folder: &str) {
    let handles: Vec<ICoreWebView2BrowserExtension> = with_app(app, |b| {
        if let Some(pos) = b.exts.iter().position(|e| e.folder == folder) {
            let mut e = b.exts.remove(pos);
            b.settings.installed_extensions.retain(|p| p != folder);
            b.save_settings();
            e.handles.drain().map(|(_, h)| h).collect()
        } else {
            vec![]
        }
    });
    for h in handles {
        unsafe {
            let _ = h.Remove(&BrowserExtensionRemoveCompletedHandler::create(Box::new(|_| Ok(()))));
        }
    }
    // 目录删除失败也不影响（下次清理），但尽量清理
    let fp = PathBuf::from(folder);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let _ = std::fs::remove_dir_all(fp);
    });
    with_app(app, |b| b.push_event("extensionsChanged", json!({})));
}

pub fn install_ext_folder(app: &Shared, folder: &Path, name: &str, version: &str) -> String {
    let folder_s = folder.to_string_lossy().to_string();
    let existed = with_app(app, |b| b.exts.iter().any(|e| e.folder == folder_s));
    if !existed {
        with_app(app, |b| {
            b.exts.push(ExtItem { folder: folder_s.clone(), name: name.to_string(), version: version.to_string(), enabled: true, handles: HashMap::new() });
            if !b.settings.installed_extensions.contains(&folder_s) {
                b.settings.installed_extensions.push(folder_s.clone());
                b.save_settings();
            }
            // 标记各环境需要补装这个扩展（保持 ext_ready_for_env 用于初次，补装直接调 sync）
        });
    }
    sync_new_extension_only(app, &folder_s);
    push_shell_state(app);
    folder_s
}

fn sync_new_extension_only(app: &Shared, folder_s: &str) {
    let keys: Vec<String> = read_app(app, |b| b.ext_ready_for_env.iter().cloned().collect());
    for k in keys {
        let wv = read_app(app, |b| b.tabs.iter().find(|t| t.core_env_key() == k && t.wv.is_some()).and_then(|t| t.wv.clone()));
        if let Some(wv) = wv {
            if let Some(p7) = profile7_of_webview(&wv) {
                let has_handle = read_app(app, |b| b.exts.iter().find(|e| e.folder == folder_s).map(|e| e.handles.contains_key(&k)).unwrap_or(true));
                if !has_handle {
                    let f_s = folder_s.to_string();
                    let fw = util::to_wide(&f_s);
                    let kc = k.clone();
                    let app_cl = app.clone();
                    unsafe {
                        let _ = p7.AddBrowserExtension(
                            PCWSTR(fw.as_ptr()),
                            &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |err, ext_opt| {
                                err?;
                                if let Some(ext) = ext_opt {
                                    with_app(&app_cl, |b| {
                                        if let Some(e) = b.exts.iter_mut().find(|e| e.folder == f_s) {
                                            e.handles.insert(kc.clone(), ext);
                                        }
                                        record_event(b, &format!("ext:added:{}:new", kc));
                                        b.push_event("extensionsChanged", json!({}));
                                    });
                                }
                                Ok(())
                            })),
                        );
                    }
                }
            }
        }
    }
}

pub fn apply_theme(app: &Shared, preset: Option<&str>, mode: Option<&str>) {
    let mut changed_night = false;
    with_app(app, |b| {
        if let Some(p) = preset {
            if is_valid_preset(p) {
                b.settings.branding.ui_preset = p.to_string();
            }
        }
        if let Some(m) = mode {
            let new_night = m == "night";
            if b.night != new_night {
                b.night = new_night;
                changed_night = true;
            }
            b.settings.branding.mode = if new_night { "night".into() } else { "day".into() };
        }
        b.save_settings();
        record_event(b, &format!("theme:{}:{}", b.settings.branding.ui_preset, b.settings.branding.mode));
    });

    // 更新所有 WebView 默认底色 + 页内夜间样式（只改页面底色，配色方案只改外壳 UI）
    let (night, preset_s, accent) = read_app(app, |b| {
        let bg = preset_light_bg(&b.settings.branding.ui_preset, b.night);
        (b.night, b.settings.branding.ui_preset.clone(), bg)
    });
    let wvs: Vec<ICoreWebView2> = read_app(app, |b| {
        b.tabs.iter().filter_map(|t| t.wv.clone()).collect()
    });
    for wv in &wvs {
        if !wv_source(wv).starts_with("https://app.shu.local/") {
            wv_exec(wv, &crate::scripts::night_toggle_js(night));
        }
    }
    let ctrls: Vec<ICoreWebView2Controller> = read_app(app, |b| b.tabs.iter().filter_map(|t| t.controller.clone()).collect());
    for c in ctrls {
        set_controller_bg(&c, night);
    }
    // 同步到外壳 UI 并触发前端立即换色
    let preset_c = preset_s.clone();
    read_app(app, |b| b.push_event("theme", json!({
        "preset": preset_c,
        "night": night,
        "previewBg": accent,
        "fontColor": if night { "#ece6da" } else { "#171a18" }
    })));
    // 若起始页打开，同步刷新主题参数（不重新加载，直接给起始页发消息由页面换色）
    let start_themes = start_page_urls(&wvs);
    for (wv, is_start) in start_themes {
        if is_start {
            wv_exec(&wv, &format!("window.__shuThemeUpdate && window.__shuThemeUpdate('{}', {}, '{}');", preset_s, night, profiles::core_label("speed")));
        }
    }
    push_shell_state(app);
}

fn start_page_urls(wvs: &[ICoreWebView2]) -> Vec<(ICoreWebView2, bool)> {
    wvs.iter().map(|w| (w.clone(), (wv_source(w).starts_with(START_URL_BASE) || wv_source(w).starts_with(NAV_URL_BASE) || wv_source(w).starts_with(ERROR_URL_BASE)))).collect()
}

pub fn nav_state_json(b: &AppInner) -> serde_json::Value {
    let eng = if b.settings.nav_search_engine.trim().is_empty() { b.settings.search_engine.clone() } else { b.settings.nav_search_engine.clone() };
    json!({
        "layout": b.settings.nav_layout,
        "homeStyle": b.settings.home_style,
        "engine": eng,
        "searchEngine": b.settings.search_engine,
        "tiles": b.settings.nav_tiles,
        "preset": b.settings.branding.ui_preset,
        "night": b.night,
        "appName": b.settings.branding.app_name,
    })
}

pub fn push_nav_state_all(app: &Shared) {
    let (wvs, payload) = read_app(app, |b| {
        (b.tabs.iter().filter_map(|t| t.wv.clone()).collect::<Vec<_>>(), nav_state_json(b).to_string())
    });
    let script = format!("window.__shuNavState && window.__shuNavState({});", payload);
    for wv in wvs {
        if wv_source(&wv).starts_with(NAV_URL_BASE) {
            wv_exec(&wv, &script);
        }
    }
}

pub fn is_valid_preset(p: &str) -> bool {
    matches!(p, "brass" | "ink" | "moss" | "wine" | "slate" | "sakura" | "sky" | "sand")
}

pub fn preset_light_bg(preset: &str, night: bool) -> &'static str {
    if night {
        return "#14171a";
    }
    match preset {
        "brass" => "#eae3d3",
        "ink" => "#d7e2ee",
        "moss" => "#d9e5d3",
        "wine" => "#ecd6db",
        "slate" => "#dadde1",
        "sakura" => "#f4dbe4",
        "sky" => "#d3e7f1",
        "sand" => "#ecdfc9",
        _ => "#d7e2ee",
    }
}

pub fn apply_night_to_wv(wv: &ICoreWebView2, night: bool) {
    let src = wv_source(wv);
    if src.starts_with("https://app.shu.local") || src.starts_with("data:") || src.starts_with("chrome:") {
        return;
    }
    wv_exec(wv, &crate::scripts::night_toggle_js(night));
}

pub fn set_dock(app: &Shared, mode: &str) {
    with_app(app, |b| {
        b.dock_mode = if b.dock_mode == mode || mode.is_empty() { String::new() } else { mode.to_string() };
        record_event(b, &format!("dock:{}", if b.dock_mode.is_empty() { "closed" } else { b.dock_mode.as_str() }));
    });
    push_shell_state(app);
    // 等前端 DOM 更新（一帧）后再量取 viewAnchor
}

pub fn set_overlay(app: &Shared, mode: &str) {
    with_app(app, |b| {
        b.overlay_mode = mode.to_string();
        if !mode.is_empty() {
            b.fullscreen_video = false;
        }
        layout_webviews_inner(b);
    });
}

pub fn download_action(app: &Shared, id: u64, action: &str) -> std::result::Result<(), String> {
    let (op, path) = read_app(app, |b| {
        b.downloads.iter().find(|d| d.id == id).map(|d| (d.op.clone(), d.path.clone())).unwrap_or((None, String::new()))
    });
    match action {
        "openFolder" => {
            open_in_explorer_folder(&path);
            return Ok(());
        }
        "open" => {
            if std::path::Path::new(&path).exists() {
                open_path(&path);
                return Ok(());
            } else {
                return Err("文件不存在或尚未下载完成".into());
            }
        }
        "cancel" => {
            if let Some(op) = op {
                unsafe { let _ = op.Cancel(); }
            }
            with_app(app, |b| if let Some(d) = b.downloads.iter_mut().find(|d| d.id == id) { d.state = "canceled".into(); });
            push_shell_state(app);
            return Ok(());
        }
        _ => {}
    }
    let op = op.ok_or("下载句柄不可用（可能已完成或已关闭）")?;
    unsafe {
        match action {
            "pause" => op.Pause().map_err(|e| e.message().to_string())?,
            "resume" => op.Resume().map_err(|e| e.message().to_string())?,
            _ => return Err("未知下载操作".into()),
        }
    }
    Ok(())
}

pub fn open_in_explorer_folder(file_path: &str) {
    if file_path.is_empty() {
        return;
    }
    unsafe {
        let args = format!("/select,\"{}\"", file_path);
        let p = std::path::Path::new(file_path);
        if p.exists() {
            let a_w = util::to_wide(&args);
            let _ = ShellExecuteW(None, PCWSTR::null(), PCWSTR(windows::core::w!("explorer.exe").as_ptr()), PCWSTR(a_w.as_ptr()), PCWSTR::null(), SW_SHOWNORMAL);
        } else {
            let parent = p.parent().map(|x| x.to_string_lossy().to_string()).unwrap_or(file_path.to_string());
            let pw = util::to_wide(&parent);
            let _ = ShellExecuteW(None, PCWSTR::null(), PCWSTR(pw.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
        }
    }
}

pub fn open_path(path: &str) {
    unsafe {
        let pw = util::to_wide(path);
        let _ = ShellExecuteW(None, PCWSTR::null(), PCWSTR(pw.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
}

pub fn unique_download_path(dir: &Path, name: &str) -> PathBuf {
    util::unique_path(dir, name)
}

/// 查询下载文件建议名
pub fn download_suggested_name(op: &ICoreWebView2DownloadOperation, uri: &str) -> String {
    unsafe {
        let mut p = PWSTR::null();
        if op.ResultFilePath(&mut p).is_ok() {
            let s = take_pwstr(p);
            let f = PathBuf::from(s).file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
            if !f.is_empty() {
                return f;
            }
        }
    }
    let u = url::Url::parse(uri).ok();
    let seg = u.as_ref().and_then(|x| x.path_segments().map(|s| s.last().unwrap_or(""))).unwrap_or("");
    if seg.is_empty() {
        "download.bin".to_string()
    } else {
        seg.to_string()
    }
}
