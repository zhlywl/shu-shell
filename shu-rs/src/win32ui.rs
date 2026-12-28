use serde_json::json;
use webview2_com::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use windows::core::{GUID, Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Dwm::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::Diagnostics::ToolHelp::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Controls::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use crate::app::*;
use crate::{rpc, util};

pub const WM_APP_TRAY: u32 = WM_APP + 1;
const BOSS_HOTKEY_ID: i32 = 9001;
const TIMER_WATCHDOG: usize = 2;
const TIMER_TABS: usize = 3;

thread_local! {
    static MAIN_APP: RefCell<Option<Shared>> = const { RefCell::new(None) };
}

pub fn set_main_app(app: &Shared) {
    MAIN_APP.with(|m| *m.borrow_mut() = Some(app.clone()));
}
pub fn get_main_app() -> Option<Shared> {
    MAIN_APP.with(|m| m.borrow().clone())
}

static DEFAULT_HICON: OnceLock<isize> = OnceLock::new();

/// 从内存中的 PNG-in-ICO 提取图标：写入临时 ico 后 LoadImage 加载最稳，同时返回供 .lnk 使用的 ico 路径
pub fn ensure_default_ico_file(ui_dir: &Path) -> PathBuf {
    let p = ui_dir.join("logo.ico");
    if !p.exists() {
        let _ = std::fs::create_dir_all(ui_dir);
        let _ = std::fs::write(&p, include_bytes!("../ui/logo.ico"));
    }
    p
}

pub fn load_hicon(path: &str) -> Option<HICON> {
    unsafe {
        if path.is_empty() {
            return None;
        }
        if path.to_lowercase().ends_with(".ico") {
            let w = util::to_wide(path);
            if let Ok(h) = LoadImageW(None, PCWSTR(w.as_ptr()), IMAGE_ICON, 32, 32, LR_LOADFROMFILE) {
                let hi = HICON(h.0);
                if !hi.is_invalid() {
                    return Some(hi);
                }
            }
            // 大图标
            if let Ok(h) = LoadImageW(None, PCWSTR(w.as_ptr()), IMAGE_ICON, 256, 256, LR_LOADFROMFILE) {
                let hi = HICON(h.0);
                if !hi.is_invalid() { return Some(hi); }
            }
            return None;
        }
        if path.to_lowercase().ends_with(".exe") || path.to_lowercase().ends_with(".dll") {
            let w = util::to_wide(path);
            let mut large = HICON::default();
            let mut small = HICON::default();
            ExtractIconExW(PCWSTR(w.as_ptr()), 0, Some(&mut large), Some(&mut small), 1);
            if !small.is_invalid() {
                return Some(small);
            }
            if !large.is_invalid() {
                return Some(large);
            }
        }
        None
    }
}

pub fn default_window_hicon(ui_dir: &Path) -> HICON {
    let p = ensure_default_ico_file(ui_dir);
    load_hicon(&p.to_string_lossy()).unwrap_or_default()
}

pub fn apply_branding(app: &Shared, icon_changed: bool) {
    let (hwnd, title, icon_file, ui_dir, preset) = read_app(app, |b| (
        b.hwnd,
        b.settings.branding.app_name.clone(),
        b.settings.branding.icon_file.clone(),
        b.ui_dir.clone(),
        b.settings.branding.ui_preset.clone(),
    ));
    let wtitle = util::to_wide(&title);
    unsafe {
        let _ = SetWindowTextW(hwnd, PCWSTR(wtitle.as_ptr()));
    }
    if icon_changed {
        let custom_hi = load_hicon(&icon_file);
        let hi = custom_hi.unwrap_or_else(|| default_window_hicon(&ui_dir));
        let hi_isize = hi.0 as isize;
        with_app(app, |b| {
            b.win_hicon = Some(hi_isize);
            b.tray_hicon = Some(hi_isize);
        });
        unsafe {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(1)), Some(LPARAM(hi_isize)));
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(0)), Some(LPARAM(hi_isize)));
        }
    }
    // 刷新托盘图标与提示
    refresh_tray(app);
    read_app(app, |b| b.push_event("branding", json!({"appName": title, "iconFile": icon_file, "uiPreset": preset})));
}

fn make_notify_data(hwnd: HWND, hicon: HICON, tip: &str) -> NOTIFYICONDATAW {
    let mut nid = NOTIFYICONDATAW::default();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid.uCallbackMessage = WM_APP_TRAY;
    nid.hIcon = hicon;
    let t: Vec<u16> = tip.encode_utf16().take(126).collect();
    for (i, c) in t.into_iter().enumerate() {
        nid.szTip[i] = c;
    }
    nid
}

pub fn install_tray(app: &Shared) {
    let (hwnd, icon_file, ui_dir, tip, hicon_opt) = read_app(app, |b| (
        b.hwnd,
        b.settings.branding.icon_file.clone(),
        b.ui_dir.clone(),
        format!("{}（双击恢复窗口）", b.settings.branding.app_name),
        b.win_hicon.map(|v| HICON(v as *mut _)),
    ));
    let hi = hicon_opt.unwrap_or_else(|| {
        let h = load_hicon(&icon_file).unwrap_or_else(|| default_window_hicon(&ui_dir));
        with_app(app, |b| b.win_hicon = Some(h.0 as isize));
        h
    });
    unsafe {
        let mut nid = make_notify_data(hwnd, hi, &tip);
        let ok = Shell_NotifyIconW(NIM_ADD, &nid);
        with_app(app, |b| {
            b.tray_ok = ok.as_bool();
            b.tray_hicon = Some(hi.0 as isize);
        });
        let task_msg = RegisterWindowMessageW(PCWSTR(windows::core::w!("TaskbarCreated").as_ptr()));
        with_app(app, |b| b.taskbar_created_msg = task_msg);
    }
}

pub fn refresh_tray(app: &Shared) {
    let (hwnd, tray_ok, hicon_isize, tip) = read_app(app, |b| (
        b.hwnd,
        b.tray_ok,
        b.tray_hicon,
        format!("{}", b.settings.branding.app_name)
    ));
    if !tray_ok {
        install_tray(app);
        return;
    }
    let hi = HICON(hicon_isize.unwrap_or(0) as *mut _);
    unsafe {
        let mut nid = make_notify_data(hwnd, hi, &tip);
        Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

pub fn remove_tray(app: &Shared) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = 1;
        Shell_NotifyIconW(NIM_DELETE, &nid);
    }
    with_app(app, |b| b.tray_ok = false);
}

pub fn hide_to_tray(app: &Shared) {
    let tray_ok = read_app(app, |b| b.tray_ok);
    if !tray_ok {
        // 托盘不可用绝不隐藏成无主孤儿：退回到最小化到任务栏（图标始终在）
        unsafe { ShowWindow(read_app(app, |b| b.hwnd), SW_MINIMIZE); }
        with_app(app, |b| record_event(b, "hide:minimize_fallback"));
        return;
    }
    let hwnd = read_app(app, |b| b.hwnd);
    let mute_when_hidden = read_app(app, |b| b.settings.mute_when_hidden);
    with_app(app, |b| {
        b.hidden_to_tray = true;
        if mute_when_hidden {
            b.muted_by_app.clear();
            for t in b.tabs.iter() {
                if !t.user_muted {
                    b.muted_by_app.insert(t.id);
                }
            }
        }
        record_event(b, "hide:to_tray");
    });
    unsafe { ShowWindow(hwnd, SW_HIDE); }
    if mute_when_hidden {
        let ids: Vec<u64> = read_app(app, |b| b.muted_by_app.iter().copied().collect());
        for id in ids {
            let wv = read_app(app, |b| b.tabs.iter().find(|t| t.id == id).and_then(|t| t.wv.clone()));
            if let Some(wv) = wv {
                unsafe { if let Ok(wv8) = wv.cast::<ICoreWebView2_8>() { let _ = wv8.SetIsMuted(true); } }
            }
        }
    }
    // 气泡提示告诉用户浏览器在哪（5 秒）
    unsafe {
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_INFO;
        nid.dwInfoFlags = NIIF_INFO;
        nid.Anonymous.uTimeout = 5000;
        let t = util::to_wide("枢浏览器已最小化到托盘（已自动静音）");
        for (i, c) in t.into_iter().take(255).enumerate() { nid.szInfo[i] = c; }
        let title = util::to_wide("浏览器还在右下角托盘里");
        for (i, c) in title.into_iter().take(63).enumerate() { nid.szInfoTitle[i] = c; }
        Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

pub fn show_from_tray(app: &Shared) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        ShowWindow(hwnd, SW_SHOW);
        ShowWindow(hwnd, SW_RESTORE);
        let _ = SetForegroundWindow(hwnd);
        bring_top(hwnd);
    }
    let ids: Vec<(u64, bool)> = with_app(app, |b| {
        let mut v = Vec::new();
        for t in &b.tabs {
            if b.muted_by_app.contains(&t.id) {
                v.push((t.id, false));
            } else if t.user_muted {
                v.push((t.id, true));
            }
        }
        b.muted_by_app.clear();
        b.hidden_to_tray = false;
        record_event(b, "tray:restore");
        v
    });
    for (id, target_mute) in ids {
        let wv = read_app(app, |b| b.tabs.iter().find(|t| t.id == id).and_then(|t| t.wv.clone()));
        if let Some(wv) = wv {
            unsafe { if let Ok(wv8) = wv.cast::<ICoreWebView2_8>() { let _ = wv8.SetIsMuted(target_mute); } }
        }
    }
}

unsafe fn bring_top(hwnd: HWND) {
    // 短暂置顶层绕过前台焦点限制，随即恢复普通层
    let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
    let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
}

pub fn request_window_close(app: &Shared) {
    let close_to_tray = read_app(app, |b| b.settings.close_to_tray);
    if close_to_tray {
        hide_to_tray(app);
    } else {
        exit_clean(app);
    }
}

pub fn exit_clean(app: &Shared) {
    let (hwnd, ctrls, shell_ctrl) = with_app(app, |b| {
        if b.exiting {
            return (b.hwnd, vec![], None);
        }
        b.exiting = true;
        record_event(b, "exit:clean");
        let mut cs: Vec<ICoreWebView2Controller> = b.tabs.iter_mut().filter_map(|t| t.controller.take()).collect();
        for t in b.tabs.iter_mut() {
            t.wv.take();
        }
        (b.hwnd, cs.drain(..).collect::<Vec<_>>(), b.shell_controller.take())
    });
    for c in ctrls {
        unsafe { let _ = c.Close(); }
    }
    if let Some(sc) = shell_ctrl {
        unsafe { let _ = sc.Close(); }
    }
    remove_tray(app);
    unsafe {
        DestroyWindow(hwnd);
    }
    std::process::exit(0);
}

pub fn start_window_drag(app: &Shared) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        ReleaseCapture();
        SendMessageW(hwnd, WM_NCLBUTTONDOWN, Some(WPARAM(HTCAPTION as usize)), Some(LPARAM(0)));
    }
}

pub fn toggle_maximize(app: &Shared) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        if IsZoomed(hwnd).as_bool() {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_MAXIMIZE);
        }
    }
}

pub fn toggle_fullscreen(app: &Shared) {
    let (now_f11, hwnd) = with_app(app, |b| {
        b.f11_mode = !b.f11_mode;
        (b.f11_mode, b.hwnd)
    });
    read_app(app, |b| b.push_event("f11Mode", json!({"on": now_f11})));
    layout_webviews(app);
    unsafe { ShowWindow(hwnd, if now_f11 { SW_MAXIMIZE } else { SW_RESTORE }); }
}

pub fn register_boss_key(app: &Shared, combo: &str) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        let _ = UnregisterHotKey(Some(hwnd), BOSS_HOTKEY_ID);
    }
    let (mods, vk) = parse_hotkey_combo(combo);
    if vk == 0 || mods.0 == 0 {
        // 只允许带修饰键的组合键当老板键（避免误触普通键）
        with_app(app, |b| {
            b.boss_key_registered = false;
            b.boss_combo.clear();
        });
        return;
    }
    let res = unsafe { RegisterHotKey(Some(hwnd), BOSS_HOTKEY_ID, mods, vk) };
    with_app(app, |b| {
        b.boss_key_registered = res.is_ok();
        b.boss_combo = if res.is_ok() { combo.to_string() } else { String::new() };
        b.boss_vk = vk;
        b.boss_mods = mods.0;
    });
}

fn parse_hotkey_combo(combo: &str) -> (HOT_KEY_MODIFIERS, u32) {
    let mut mods = HOT_KEY_MODIFIERS(0);
    let mut vk = 0u32;
    for part in combo.split('+') {
        let p = part.trim().to_lowercase();
        match p.as_str() {
            "ctrl" | "control" => mods |= MOD_CONTROL,
            "alt" => mods |= MOD_ALT,
            "shift" => mods |= MOD_SHIFT,
            "win" => mods |= MOD_WIN,
            "backtick" | "`" => vk = VK_OEM_3.0 as u32,
            "space" => vk = VK_SPACE.0 as u32,
            s if s.len() == 1 => {
                let ch = s.chars().next().unwrap().to_ascii_uppercase() as u8;
                if ch.is_ascii_alphanumeric() {
                    vk = ch as u32;
                }
            }
            s if s.starts_with('f') => {
                if let Ok(n) = s[1..].parse::<u32>() {
                    if (1..=12).contains(&n) { vk = (0x70 + n - 1) as u32; }
                }
            }
            _ => {}
        }
    }
    if vk != 0 { mods |= MOD_NOREPEAT; }
    (mods, vk)
}

pub fn toggle_boss_hide(app: &Shared) {
    let hidden = read_app(app, |b| b.hidden_to_tray);
    if hidden {
        show_from_tray(app);
    } else {
        // 老板键：最小化或隐藏到托盘时强制静音所有标签
        hide_to_tray(app);
    }
}

pub fn create_desktop_shortcut(
    app: &Shared,
    name: &str,
    icon_file: &str,
    dir_override: Option<PathBuf>,
) -> std::result::Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let work_dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let dir = match dir_override {
        Some(d) => d,
        None => unsafe {
            let p = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).map_err(|e| e.message().to_string())?;
            let s = util::take_pwstr(p);
            PathBuf::from(s)
        },
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let clean_name = util::safe_filename(name);
    let lnk_path = dir.join(format!("{}.lnk", clean_name));

    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| format!("创建 IShellLink 失败: {}", e.message()))?;
        let target_w = util::to_wide(&exe.to_string_lossy());
        link.SetPath(PCWSTR(target_w.as_ptr())).map_err(|e| e.message().to_string())?;
        let wd_w = util::to_wide(&work_dir.to_string_lossy());
        let _ = link.SetWorkingDirectory(PCWSTR(wd_w.as_ptr()));
        let desc_w = util::to_wide(&format!("{} 桌面快捷方式", name));
        let _ = link.SetDescription(PCWSTR(desc_w.as_ptr()));

        // 图标优先级：用户指定 icon > 程序自带 logo.ico > exe 图标
        let icon_use = if !icon_file.is_empty() && Path::new(icon_file).exists() {
            icon_file.to_string()
        } else {
            let ico = read_app(app, |b| ensure_default_ico_file(&b.ui_dir));
            ico.to_string_lossy().to_string()
        };
        let icon_w = util::to_wide(&icon_use);
        let _ = link.SetIconLocation(PCWSTR(icon_w.as_ptr()), 0);

        let pf: IPersistFile = link.cast().map_err(|e| e.message().to_string())?;
        let lnk_w = util::to_wide(&lnk_path.to_string_lossy());
        pf.Save(PCWSTR(lnk_w.as_ptr()), true).map_err(|e| format!("保存快捷方式失败: {}", e.message()))?;
    }
    with_app(app, |b| record_event(b, &format!("shortcut:created:{}", lnk_path.to_string_lossy())));
    Ok(lnk_path)
}

/// 读取 .lnk 的 Target 与 IconLocation（自检核实快捷方式内容）
pub fn read_shortcut_info(lnk: &Path) -> std::result::Result<(String, String), String> {
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.message().to_string())?;
        let pf: IPersistFile = link.cast().map_err(|e| e.message().to_string())?;
        let w = util::to_wide(&lnk.to_string_lossy());
        pf.Load(PCWSTR(w.as_ptr()), STGM_READ).map_err(|e| e.message().to_string())?;
        let mut buf = [0u16; 1024];
        link.GetPath(&mut buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32).map_err(|e| e.message().to_string())?;
        let n = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        let target = String::from_utf16_lossy(&buf[..n]);
        let mut ic = [0u16; 1024];
        let mut idx = 0i32;
        link.GetIconLocation(&mut ic, &mut idx).map_err(|e| e.message().to_string())?;
        let ni = ic.iter().position(|c| *c == 0).unwrap_or(ic.len());
        Ok((target, String::from_utf16_lossy(&ic[..ni])))
    }
}

pub fn show_tray_menu(app: &Shared) {
    let hwnd = read_app(app, |b| b.hwnd);
    unsafe {
        let hmenu = CreatePopupMenu().unwrap_or_default();
        if hmenu.is_invalid() { return; }
        let _ = AppendMenuW(hmenu, MF_STRING, 1001, PCWSTR(windows::core::w!("显示主窗口").as_ptr()));
        let _ = AppendMenuW(hmenu, MF_STRING, 1002, PCWSTR(windows::core::w!("新建标签页").as_ptr()));
        let _ = AppendMenuW(hmenu, MF_STRING, 1003, PCWSTR(windows::core::w!("白天 / 夜间模式切换").as_ptr()));
        let _ = AppendMenuW(hmenu, MF_STRING, 1004, PCWSTR(windows::core::w!("全部标签静音 / 取消静音").as_ptr()));
        let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, PCWSTR::null());
        let _ = AppendMenuW(hmenu, MF_STRING, 1009, PCWSTR(windows::core::w!("退出枢浏览器").as_ptr()));
        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let _ = SetForegroundWindow(hwnd);
        let cmd = TrackPopupMenu(hmenu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, Some(0), hwnd, None);
        DestroyMenu(hmenu);
        match cmd.0 as u32 {
            1001 => show_from_tray(app),
            1002 => {
                show_from_tray(app);
                create_tab(app, "", None, false, true);
            }
            1003 => {
                let cur_night = read_app(app, |b| b.night);
                apply_theme(app, None, Some(if cur_night { "day" } else { "night" }));
            }
            1004 => {
                let mute = !read_app(app, |b| b.tabs.iter().all(|t| t.user_muted));
                let ids: Vec<u64> = read_app(app, |b| b.tabs.iter().map(|t| t.id).collect());
                for id in ids {
                    crate::rpc::set_tab_mute(app, id, mute);
                }
            }
            1009 => exit_clean(app),
            _ => {}
        }
    }
}

pub fn perform_gesture(app: &Shared, seq: &str) {
    if !read_app(app, |b| b.settings.gestures) {
        return;
    }
    with_app(app, |b| record_event(b, &format!("gesture:{}", seq)));
    let wv = read_app(app, |b| b.active_wv());
    match seq {
        "L" => { if let Some(w) = wv { unsafe { let _ = w.GoBack(); } } }
        "R" => { if let Some(w) = wv { unsafe { let _ = w.GoForward(); } } }
        "U" => { if let Some(w) = wv { wv_exec(&w, "window.scrollTo({top:0,behavior:'smooth'});"); } }
        "D" => { if let Some(w) = wv { wv_exec(&w, "window.scrollTo({top:document.documentElement.scrollHeight,behavior:'smooth'});"); } }
        "DR" => { let tid = read_app(app, |b| b.active_tab); close_tab_safe(app, tid); }
        "UR" => { create_tab(app, "", None, false, true); }
        "UD" => { if let Some(w) = wv { unsafe { let _ = w.Reload(); } } }
        "LR" => { reopen_closed_tab(app); }
        _ => {}
    }
}

/// 原生 Win32 弹出菜单（浮于所有 WebView 之上，绝不会被子网页遮挡）
pub fn popup_menu(items: &serde_json::Value, x: i32, y: i32) -> u32 {
    unsafe {
        let Ok(hmenu) = CreatePopupMenu() else { return 0; };
        if hmenu.is_invalid() { return 0; }
        if let Some(arr) = items.as_array() {
            for it in arr {
                let label = it["label"].as_str().unwrap_or("").to_string();
                if label == "-" {
                    let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, PCWSTR::null());
                    continue;
                }
                let id = it["id"].as_u64().unwrap_or(0) as usize;
                let mut flags = MF_STRING;
                if it["disabled"].as_bool().unwrap_or(false) { flags |= MF_GRAYED; }
                if it["checked"].as_bool().unwrap_or(false) { flags |= MF_CHECKED; }
                let w = util::to_wide(&label);
                let _ = AppendMenuW(hmenu, flags, id, PCWSTR(w.as_ptr()));
            }
        }
        let hwnd = get_main_app().map(|a| read_app(&a, |b| b.hwnd)).unwrap_or_default();
        let _ = SetForegroundWindow(hwnd);
        let cmd = TrackPopupMenu(hmenu, TPM_RETURNCMD | TPM_RIGHTBUTTON, x, y, Some(0), hwnd, None);
        let r = cmd.0 as u32;
        DestroyMenu(hmenu);
        r
    }
}
pub fn run_browser_action(app: &Shared, name: &str) {
    match name {
        "newTab" => { create_tab(app, "", None, false, true); }
        "newIncognito" => { create_tab(app, "", None, true, true); }
        "closeTab" => { let id = read_app(app, |b| b.active_tab); close_tab_safe(app, id); }
        "reopenClosed" => { reopen_closed_tab(app); }
        "nextTab" => { let _ = rpc::handle_rpc(app, "nextTab", &json!({})); }
        "prevTab" => { let _ = rpc::handle_rpc(app, "nextTab", &json!({"back": true})); }
        "focusOmnibox" => { rpc::focus_omnibox(app); }
        "back" => { if let Some(w) = read_app(app, |b| b.active_wv()) { unsafe { let _ = w.GoBack(); } } }
        "forward" => { if let Some(w) = read_app(app, |b| b.active_wv()) { unsafe { let _ = w.GoForward(); } } }
        "home" => { let _ = rpc::handle_rpc(app, "home", &json!({})); }
        "reload" => { if let Some(w) = read_app(app, |b| b.active_wv()) { unsafe { let _ = w.Reload(); } } }
        "hardReload" => { if let Some(w) = read_app(app, |b| b.active_wv()) { wv_cdp_with(&w, "Page.reload", r#"{"ignoreCache":true}"#, |_| {}); } }
        "find" => { let _ = rpc::handle_rpc(app, "setFind", &json!({"open": true})); }
        "bookmark" => { let _ = rpc::handle_rpc(app, "toggleBookmark", &json!({})); }
        "bookmarkBar" => {
            with_app(app, |b| { b.settings.bookmarks_bar = !b.settings.bookmarks_bar; b.save_settings(); });
            push_shell_state(app);
        }
        "downloads" => { set_dock(app, "downloads"); crate::rpc::refresh_view_rect(app); }
        "history" => { set_dock(app, "history"); crate::rpc::refresh_view_rect(app); }
        "sniff" => { set_dock(app, "sniff"); crate::rpc::refresh_view_rect(app); }
        "customShot" => { start_custom_screenshot(app, None); }
        "longShot" => { start_long_screenshot(app, None); }
        "nightToggle" => {
            let night = read_app(app, |b| b.night);
            apply_theme(app, None, Some(if night { "day" } else { "night" }));
        }
        "zoomIn" => { let _ = rpc::handle_rpc(app, "zoom", &json!({"delta": 0.1})); }
        "zoomOut" => { let _ = rpc::handle_rpc(app, "zoom", &json!({"delta": -0.1})); }
        "zoomReset" => { let _ = rpc::handle_rpc(app, "zoom", &json!({"value": 1.0})); }
        "fullscreen" => { toggle_fullscreen(app); }
        "devtools" => { if let Some(w) = read_app(app, |b| b.active_wv()) { unsafe { let _ = w.OpenDevToolsWindow(); } } }
        "clearData" => { let _ = rpc::handle_rpc(app, "openClearDataModal", &json!({})); }
        "pdf" => { let _ = rpc::handle_rpc(app, "printPdf", &json!({})); }
        _ => {}
    }
}

pub fn handle_accelerator(app: &Shared, args: &ICoreWebView2AcceleratorKeyPressedEventArgs) -> bool {
    unsafe {
        let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
        if args.KeyEventKind(&mut kind).is_err() {
            return false;
        }
        if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
            return false;
        }
        let mut vk: u32 = 0;
        if args.VirtualKey(&mut vk).is_err() {
            return false;
        }
        let ctrl = (GetKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0;
        let shift = (GetKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0;
        let alt = (GetKeyState(VK_MENU.0 as i32) as u16 & 0x8000) != 0;

        let mut action = String::new();
        if ctrl && !alt {
            match vk {
                x if x == ('T' as u32) && !shift => action = "newTab".into(),
                x if x == ('N' as u32) && !shift => action = "newTab".into(),
                x if x == ('N' as u32) && shift => action = "newIncognito".into(),
                x if x == ('W' as u32) => action = "closeTab".into(),
                x if x == ('T' as u32) && shift => action = "reopenClosed".into(),
                x if x == 0x09 && !shift => action = "nextTab".into(), // Tab
                x if x == 0x09 && shift => action = "prevTab".into(),
                x if x == ('L' as u32) => action = "focusOmnibox".into(),
                x if x == ('R' as u32) && !shift => action = "reload".into(),
                x if x == ('R' as u32) && shift => action = "hardReload".into(),
                x if x == ('F' as u32) && !shift => action = "find".into(),
                x if x == ('D' as u32) && !shift => action = "bookmark".into(),
                x if x == ('B' as u32) => action = "bookmarkBar".into(),
                x if x == ('J' as u32) => action = "downloads".into(),
                x if x == ('H' as u32) && !shift => action = "history".into(),
                x if x == 0x2E && shift => action = "clearData".into(), // Delete
                x if x == ('S' as u32) && shift => action = "customShot".into(),
                x if x == ('A' as u32) && shift => action = "longShot".into(),
                x if x == ('P' as u32) && !shift => action = "pdf".into(),
                0xBB | 0x6B => action = "zoomIn".into(),
                0xBD | 0x6D => action = "zoomOut".into(),
                0x30 | 0x60 => action = "zoomReset".into(),
                0x31..=0x38 if !shift => {
                    let idx = vk - 0x31;
                    with_app(app, |b| {
                        if let Some(t) = b.tabs.get(idx as usize) { b.active_tab = t.id; }
                    });
                    activate_tab(app, read_app(app, |b| b.active_tab));
                    with_app(app, |b| { b.shortcuts_count += 1; record_event(b, &format!("shortcut:tabIndex:{}", idx + 1)); });
                    return true;
                }
                0x39 if !shift => {
                    action = "lastTab".into();
                }
                _ => {}
            }
        }
        if alt {
            match vk {
                0x12 | 0x44 => action = "focusOmnibox".into(), // Alt+D
                0x25 => action = "back".into(),                  // Alt+Left
                0x27 => action = "forward".into(),               // Alt+Right
                0x24 => action = "home".into(),                  // Alt+Home
                _ => {}
            }
        }
        match vk {
            0x74 => action = "reload".into(),               // F5
            0x7B => action = "devtools".into(),             // F12
            0x7A => action = "fullscreen".into(),           // F11
            0x76 => action = "focusOmnibox".into(),         // F6
            0xA6 => action = "back".into(),                 // 鼠标侧键后退 / 浏览器后退键
            0xA7 => action = "forward".into(),              // 浏览器前进键
            0x1B => {
                let f11 = read_app(app, |b| b.f11_mode);
                if f11 {
                    action = "fullscreen".into();
                }
            }
            _ => {}
        }

        if action.is_empty() {
            return false;
        }
        if action == "lastTab" {
            let last = read_app(app, |b| b.tabs.last().map(|t| t.id).unwrap_or(0));
            if last != 0 { activate_tab(app, last); }
        } else {
            run_browser_action(app, &action);
        }
        with_app(app, |b| {
            b.shortcuts_count += 1;
            record_event(b, &format!("shortcut:{}", action));
        });
        true
    }
}

pub unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if msg == 0 {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    // TaskbarCreated 动态消息：资源管理器重启后自动重建托盘图标
    let task_msg = get_main_app().map(|a| read_app(&a, |b| b.taskbar_created_msg)).unwrap_or(0);
    if task_msg != 0 && msg == task_msg {
        if let Some(app) = get_main_app() {
            with_app(&app, |b| b.tray_ok = false);
            install_tray(&app);
        }
        return LRESULT(0);
    }

    match msg {
        WM_NCCALCSIZE => {
            if wparam.0 != 0 {
                // 无边框自绘标签栏合并窗口栏：保留原生窗口调整大小边框与任务栏按钮，去掉原生标题栏
                return LRESULT(0);
            }
        }
        WM_CREATE => {
            unsafe {
                let pref = DWM_WINDOW_CORNER_PREFERENCE(DWMWCP_ROUND.0);
                let _ = DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as *const _, 4);
            }
        }
        WM_SIZE => {
            if let Some(app) = get_main_app() {
                with_app(&app, |b| {
                    b.maximized = wparam.0 == 2; // SIZE_MAXIMIZED
                    layout_webviews_inner(b);
                });
                crate::rpc::refresh_view_rect(&app);
            }
            return LRESULT(0);
        }
        WM_KEYDOWN => {
            if let Some(app) = get_main_app() {
                let vk = wparam.0 as u32;
                let ctrl = (GetKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000) != 0;
                let shift = (GetKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0;
                if ctrl {
                    match vk {
                        0x57 => { run_browser_action(&app, "closeTab"); return LRESULT(0); }
                        0x54 => { run_browser_action(&app, if shift { "reopenClosed" } else { "newTab" }); return LRESULT(0); }
                        0x4C => { run_browser_action(&app, "focusOmnibox"); return LRESULT(0); }
                        _ => {}
                    }
                }
            }
        }
        WM_TIMER => {
            if wparam.0 == TIMER_WATCHDOG {
                if let Some(app) = get_main_app() {
                    crate::app::reap_retired_hosts(&app);
                    // 5 秒看门狗：任何「隐藏且无托盘」状态自动拉回，绝不留后台无主程序
                    let need_rescue = with_app(&app, |b| {
                        let vis = IsWindowVisible(b.hwnd).as_bool();
                        let zoomed = IsIconic(b.hwnd).as_bool();
                        if b.hidden_to_tray && !b.tray_ok {
                            true
                        } else if !vis && !zoomed && !b.hidden_to_tray && !b.exiting {
                            true
                        } else {
                            false
                        }
                    });
                    if need_rescue {
                        show_from_tray(&app);
                        with_app(&app, |b| {
                            app_log(b, "watchdog: 窗口处于不可见且无托盘状态，已自动拉回前台");
                            record_event(b, "watchdog:rescue");
                        });
                    }
                    if !read_app(&app, |b| b.tray_ok) {
                        install_tray(&app);
                    }
                }
            } else if wparam.0 == TIMER_TABS {
                if let Some(app) = get_main_app() {
                    // 后台标签 40 秒未激活且没在放声音 -> 冻结省内存
                    let freeze_on = read_app(&app, |b| b.settings.tab_freeze && !b.hidden_to_tray);
                    if freeze_on {
                        let now = util::now_ms();
                        let targets: Vec<ICoreWebView2> = read_app(&app, |b| b.tabs.iter().filter(|t| t.id != b.active_tab && !t.playing_audio && !t.suspended && now.saturating_sub(t.last_active_ms) > 40_000).filter_map(|t| t.wv.clone()).collect());
                        for wv in targets {
                            unsafe {
                                if let Ok(wv3) = wv.cast::<ICoreWebView2_3>() {
                                    let _ = wv3.TrySuspend(&TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(()))));
                                }
                            }
                        }
                    }
                }
            } else if wparam.0 == crate::selftest::ST_TIMER_ID {
                if let Some(app) = get_main_app() {
                    crate::selftest::on_timer_tick(&app);
                }
            }
            return LRESULT(0);
        }
        WM_HOTKEY => {
            if wparam.0 as i32 == BOSS_HOTKEY_ID {
                if let Some(app) = get_main_app() {
                    toggle_boss_hide(&app);
                }
                return LRESULT(0);
            }
        }
        crate::app::WM_APP_CLOSE_CTRL => {
            if let Some(app) = get_main_app() { crate::app::flush_deferred_closes(&app); }
            return LRESULT(0);
        }
        crate::app::WM_APP_RELAYOUT => {
            if let Some(app) = get_main_app() {
                crate::app::layout_webviews(&app);
            }
            return LRESULT(0);
        }
        WM_APP_TRAY => {
            let ev = lparam.0 as u32;
            if let Some(app) = get_main_app() {
                match ev {
                    WM_LBUTTONUP | WM_LBUTTONDBLCLK => show_from_tray(&app),
                    WM_RBUTTONUP | WM_CONTEXTMENU => show_tray_menu(&app),
                    _ => {}
                }
            }
            return LRESULT(0);
        }
        crate::events::WM_APP_HTTP_PROBE => {
            if let Some(app) = get_main_app() {
                crate::events::on_http_probe_result(&app, lparam);
            } else {
                // 主循环前到达的异常保护：释放内存
                if lparam.0 != 0 { drop(Box::from_raw(lparam.0 as *mut crate::events::HttpProbePayload)); }
            }
            return LRESULT(0);
        }
        crate::events::WM_APP_NET_JSON => {
            if let Some(app) = get_main_app() {
                crate::events::on_net_json_result(&app, lparam);
                // 非 charity 的标签在这里转发到业务事件处理（on_net_json_result 已透传 charityData，其余走 handle_bg_event）
            } else if lparam.0 != 0 {
                drop(Box::from_raw(lparam.0 as *mut crate::events::NetJsonPayload));
            }
            return LRESULT(0);
        }
        WM_CLOSE => {
            if let Some(app) = get_main_app() {
                request_window_close(&app);
                return LRESULT(0);
            }
        }
        WM_DESTROY => {
            unsafe { PostQuitMessage(0); }
            return LRESULT(0);
        }
        _ => {}
    }
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

pub fn register_window_class() -> u16 {
    unsafe {
        let hinst = GetModuleHandleW(None).unwrap_or_default();
        let class_name = util::to_wide("ShuBrowserRustWnd");
        let icon = default_window_hicon(Path::new("."));
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW | CS_OWNDC,
            lpfnWndProc: Some(wnd_proc),
            hInstance: HINSTANCE(hinst.0),
            hIcon: icon,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hbrBackground: HBRUSH((COLOR_WINDOW.0 + 1) as *mut _),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            hIconSm: icon,
            ..Default::default()
        };
        RegisterClassExW(&wc)
    }
}

pub fn create_main_window(app_name: &str) -> HWND {
    let class_name = util::to_wide("ShuBrowserRustWnd");
    let title = util::to_wide(app_name);
    unsafe {
        CreateWindowExW(
            WS_EX_APPWINDOW,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title.as_ptr()),
            WS_OVERLAPPEDWINDOW,
            CW_USEDEFAULT, CW_USEDEFAULT, 1360, 860,
            None,
            None,
            GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0)),
            None,
        ).unwrap_or_default()
    }
}

pub fn cleanup_old_browser_processes(allow_prompt: bool) -> Vec<u32> {
    let cur_pid = std::process::id();
    let mut targets: Vec<u32> = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if let Ok(hsnap) = snap {
            let mut pe = PROCESSENTRY32W::default();
            pe.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(hsnap, &mut pe).is_ok() {
                loop {
                    let name_len = pe.szExeFile.iter().position(|c| *c == 0).unwrap_or(260);
                    let name = String::from_utf16_lossy(&pe.szExeFile[..name_len]).to_lowercase();
                    let pid = pe.th32ProcessID;
                    if pid != cur_pid && (name == "枢浏览器.exe" || name == "shu-rs.exe") {
                        targets.push(pid);
                    }
                    if Process32NextW(hsnap, &mut pe).is_err() {
                        break;
                    }
                }
            }
            CloseHandle(hsnap);
        }
    }
    if targets.is_empty() || !allow_prompt {
        return targets;
    }
    let msg = format!("检测到还有 {} 个旧版/残留的枢浏览器进程在后台运行，可能会放声音却找不到窗口。是否立即结束它们（仅保留当前新启动的窗口）？", targets.len());
    let mw = util::to_wide(&msg);
    let title = util::to_wide("枢浏览器 · 清理后台旧进程");
    let r = unsafe { MessageBoxW(None, PCWSTR(mw.as_ptr()), PCWSTR(title.as_ptr()), MB_YESNO | MB_ICONQUESTION | MB_TOPMOST) };
    if r.0 == 6 { // IDYES = 6
        for pid in &targets {
            unsafe {
                if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, *pid) {
                    let _ = TerminateProcess(h, 1);
                    CloseHandle(h);
                }
            }
        }
    }
    targets
}
