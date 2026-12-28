#![windows_subsystem = "windows"]

mod adblock;
mod app;
mod bookmarks;
mod events;
mod ext;
mod net;
mod profiles;
mod rpc;
mod scripts;
mod security;
mod settings;
mod shot;
mod util;
mod win32ui;
mod selftest;

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::cell::RefCell;
use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::HiDpi::*;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use webview2_com::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use app::*;
use settings::Settings;

fn extract_ui_assets(ui_dir: &Path) {
    let _ = std::fs::create_dir_all(ui_dir);
    let text_files: [(&str, &str); 6] = [
        ("index.html", include_str!("../ui/index.html")),
        ("style.css", include_str!("../ui/style.css")),
        ("app.js", include_str!("../ui/app.js")),
        ("start.html", include_str!("../ui/start.html")),
        ("error.html", include_str!("../ui/error.html")),
        ("nav.html", include_str!("../ui/nav.html")),
    ];
    for (name, content) in text_files {
        let p = ui_dir.join(name);
        let need = std::fs::read_to_string(&p).map(|old| old != content).unwrap_or(true);
        if need {
            let _ = std::fs::write(&p, content.as_bytes());
        }
    }
    let ico_files: [(&str, &[u8]); 6] = [
        ("logo.ico", include_bytes!("../ui/logo.ico")),
        ("preset-ink.ico", include_bytes!("../ui/preset-ink.ico")),
        ("preset-brass.ico", include_bytes!("../ui/preset-brass.ico")),
        ("preset-moss.ico", include_bytes!("../ui/preset-moss.ico")),
        ("preset-wine.ico", include_bytes!("../ui/preset-wine.ico")),
        ("preset-sakura.ico", include_bytes!("../ui/preset-sakura.ico")),
    ];
    for (name, data) in ico_files {
        let p = ui_dir.join(name);
        if !p.exists() {
            let _ = std::fs::write(&p, data);
        }
    }
}

fn install_panic_logger() {
    std::panic::set_hook(Box::new(|info| {
        let msg = info.payload().downcast_ref::<&str>().map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "unknown".into());
        let loc = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let bt = std::backtrace::Backtrace::force_capture();
        let txt = format!("PANIC at {}: {}\nBT:\n{}\n", loc, msg, bt);
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("shu-rs-panic.log")).and_then(|mut f| { use std::io::Write; f.write_all(txt.as_bytes()) });
    }));
}
fn main() {
    install_panic_logger();
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let _ = SetCurrentProcessExplicitAppUserModelID(windows::core::w!("ShuBrowser.Rust.Native"));
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let is_selftest = args.iter().any(|a| a == "--selftest");
    let allow_multi = is_selftest || args.iter().any(|a| a == "--allow-multi");

    let custom_ud = args.iter().find_map(|a| a.strip_prefix("--user-data=").map(PathBuf::from));
    let user_data = if let Some(d) = custom_ud {
        d
    } else if is_selftest {
        std::env::temp_dir().join(format!("shu-rs-selftest-{}", std::process::id()))
    } else {
        let roaming = std::env::var("APPDATA").unwrap_or_else(|_| "C:\\Users\\Public".to_string());
        PathBuf::from(roaming).join("ShuBrowserRust")
    };
    let _ = std::fs::create_dir_all(&user_data);
    let ui_dir = user_data.join("ui");
    extract_ui_assets(&ui_dir);

    let mut _mutex_keep: Option<HANDLE> = None;
    if !allow_multi {
        let hstr = format!("{:x}", util::fnv1a64(user_data.to_string_lossy().as_bytes()));
        let mname = util::to_wide(&format!("Local\\ShuBrowserRust_Single_{}", hstr));
        unsafe {
            if let Ok(hm) = CreateMutexW(None, true, PCWSTR(mname.as_ptr())) {
                let err = GetLastError();
                if err.0 == 183 {
                    let cname = util::to_wide("ShuBrowserRustWnd");
                    if let Ok(hwnd) = FindWindowW(PCWSTR(cname.as_ptr()), PCWSTR::null()) {
                        ShowWindow(hwnd, SW_SHOW);
                        ShowWindow(hwnd, SW_RESTORE);
                        let _ = SetForegroundWindow(hwnd);
                        PostMessageW(Some(hwnd), win32ui::WM_APP_TRAY, WPARAM(0), LPARAM(WM_LBUTTONUP as isize));
                    }
                    std::process::exit(0);
                }
                _mutex_keep = Some(hm);
            }
        }
    }

    let mut settings = Settings::load(&user_data);
    if is_selftest {
        settings.branding.mode = "day".into();
        settings.branding.ui_preset = "ink".into();
        settings.close_to_tray = false;
    }

    if !is_selftest {
        win32ui::cleanup_old_browser_processes(true);
    }

    let _class_atom = win32ui::register_window_class();
    let hwnd = win32ui::create_main_window(&settings.branding.app_name);
    if hwnd.0.is_null() {
        return;
    }

    unsafe { ShowWindow(hwnd, SW_SHOW); }

    let app: Shared = Rc::new(RefCell::new(AppInner::new(
        hwnd,
        user_data.clone(),
        ui_dir.clone(),
        settings.clone(),
        is_selftest,
    )));
    app.borrow_mut().load_history();

    let icon_path = if !settings.branding.icon_file.is_empty() {
        settings.branding.icon_file.clone()
    } else {
        win32ui::ensure_default_ico_file(&ui_dir).to_string_lossy().to_string()
    };
    let hi = win32ui::load_hicon(&icon_path).unwrap_or_else(|| win32ui::default_window_hicon(&ui_dir));
    app.borrow_mut().win_hicon = Some(hi.0 as isize);
    unsafe {
        SendMessageW(hwnd, WM_SETICON, Some(WPARAM(1)), Some(LPARAM(hi.0 as isize)));
        SendMessageW(hwnd, WM_SETICON, Some(WPARAM(0)), Some(LPARAM(hi.0 as isize)));
    }

    win32ui::set_main_app(&app);
    win32ui::install_tray(&app);
    unsafe {
        SetTimer(Some(hwnd), 2, 5000, None);
        SetTimer(Some(hwnd), 3, 30000, None);
    }
    if !settings.boss_key.is_empty() {
        win32ui::register_boss_key(&app, &settings.boss_key);
    }

    init_shell(&app);

    if is_selftest {
        let pr = app.borrow().settings.branding.ui_preset.clone();
        create_tab(&app, &start_page_url("speed", &pr, false), Some("speed"), false, true);
        selftest::schedule_start(&app);
    } else {
        let initial_url = args.iter().find_map(|a| a.strip_prefix("--url=").map(|s| s.to_string()));
        if let Some(u) = initial_url {
            create_tab(&app, &u, None, false, true);
        } else if !settings.start_pages.is_empty() {
            for (i, u) in settings.start_pages.iter().enumerate() {
                create_tab(&app, u, None, false, i == 0);
            }
        } else {
            let c = settings.default_core.clone();
            let u = preferred_home_url(&c, &settings.branding.ui_preset, settings.branding.mode == "night", &settings.home_style);
            create_tab(&app, &u, Some(&c), false, true);
        }
    }

    run_message_loop();

    unsafe {
        CoUninitialize();
    }
}

fn run_message_loop() {
    unsafe {
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

fn init_shell(app: &Shared) {
    let (parent_hwnd, ud, extra_args) = read_app(app, |b| (b.hwnd, b.user_data.join("shell_env"), b.settings.extra_browser_args()));
    let hwnd = crate::app::create_host_child(parent_hwnd);
    with_app(app, |b| { b.shell_host_hwnd = hwnd; });
    let mut opts = webview2_com::CoreWebView2EnvironmentOptions::default();
    unsafe {
        opts.set_are_browser_extensions_enabled(false);
        if !extra_args.trim().is_empty() {
            opts.set_additional_browser_arguments(extra_args);
        }
    }
    let com_opts: ICoreWebView2EnvironmentOptions = opts.into();
    let ud_w = util::to_wide(&ud.to_string_lossy());
    let app_c = app.clone();
    unsafe {
        let _ = CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            PCWSTR(ud_w.as_ptr()),
            Some(&com_opts),
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |err, env_opt| {
                err?;
                let Some(env) = env_opt else { return Ok(()); };
                let app_c2 = app_c.clone();
                let _ = env.CreateCoreWebView2Controller(
                    hwnd,
                    &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |err2, ctrl_opt| {
                        err2?;
                        let Some(ctrl) = ctrl_opt else { return Ok(()); };
                        let wv = ctrl.CoreWebView2()?;
                        if let Ok(settings) = wv.Settings() {
                            let _ = settings.SetIsScriptEnabled(true);
                            let _ = settings.SetIsWebMessageEnabled(true);
                            let _ = settings.SetIsZoomControlEnabled(false);
                            let _ = settings.SetIsStatusBarEnabled(false);
                            if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() { let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false); }
                        }
                        map_virtual_host(&wv, &read_app(&app_c2, |b| b.ui_dir.clone()));
                        set_controller_bg(&ctrl, read_app(&app_c2, |b| b.night));
                        crate::events::attach_shell_events(&app_c2, &ctrl, &wv);

                        with_app(&app_c2, |b| {
                            b.shell_controller = Some(ctrl.clone());
                            b.shell_wv = Some(wv.clone());
                        });
                        layout_webviews(&app_c2);
                        unsafe {
                            let s = util::to_wide(INDEX_URL);
                            let _ = wv.Navigate(PCWSTR(s.as_ptr()));
                        }
                        Ok(())
                    })),
                );
                Ok(())
            })),
        );
    }
}

