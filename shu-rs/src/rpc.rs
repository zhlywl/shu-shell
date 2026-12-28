use base64::Engine;
use serde_json::{json, Value};
use webview2_com::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use windows::core::{Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use crate::{app::*, ext, net, profiles, scripts, security, shot, util};
use std::path::PathBuf;
use crate::settings;
use crate::events::post_net_json;
use windows::Win32::UI::Shell::*;

fn b_push_pdf_toast(app: &Shared, p: &std::path::Path) {
    read_app(app, |b| b.push_event("toast", json!({"text": format!("PDF 已保存：{}", p.to_string_lossy())})));
}

pub fn handle_shell_message(app: &Shared, v: &Value) {
    if v.get("__shuRpc").and_then(|b| b.as_bool()).unwrap_or(false) {
        let id_val = v.get("id").cloned().unwrap_or(Value::Null);
        let cmd = v.get("cmd").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let args = v.get("args").cloned().unwrap_or(Value::Null);
        let res = handle_rpc(app, &cmd, &args);
        let reply = match res {
            Ok(r) => json!({"__shuRpcRes": true, "id": id_val, "ok": true, "result": r}),
            Err(e) => json!({"__shuRpcRes": true, "id": id_val, "ok": false, "error": e}),
        };
        read_app(app, |b| b.shell_post(&reply));
    }
}

pub fn refresh_view_rect(app: &Shared) {
    let shell_wv = read_app(app, |b| b.shell_wv.clone());
    if let Some(wv) = shell_wv {
        wv_exec(&wv, r#"(function(){var a=document.getElementById('viewAnchor');if(!a)return;var r=a.getBoundingClientRect();chrome.webview.postMessage({__shuViewport:true,x:r.left,y:r.top,w:r.width,h:r.height,dpr:window.devicePixelRatio||1});})()"#);
    }
}

pub fn focus_omnibox(app: &Shared) {
    let (ctrl, wv) = read_app(app, |b| (b.shell_controller.clone(), b.shell_wv.clone()));
    if let Some(c) = ctrl {
        unsafe { let _ = c.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); }
    }
    if let Some(wv) = wv {
        wv_exec(&wv, r#"(function(){var el=document.getElementById('omniInput');if(el){el.focus();el.select();}})()"#);
    }
}


fn local_midnight_ms() -> u64 {
    use windows::Win32::System::SystemInformation::GetLocalTime;
    unsafe {
        let st = GetLocalTime();
        let day_ms = (st.wHour as u64) * 3_600_000 + (st.wMinute as u64) * 60_000 + (st.wSecond as u64) * 1_000;
        crate::util::now_ms().saturating_sub(day_ms)
    }
}

fn clear_inactive_disk_caches(app: &Shared, do_cache: bool) -> usize {
    if !do_cache { return 0; }
    let (ud, env_keys) = read_app(app, |b| (b.user_data.clone(), b.envs.keys().cloned().collect::<std::collections::HashSet<String>>()));
    let pairs = [
        ("core", "core"),
        ("compat", "compat"),
        ("legacy", "legacy"),
        ("incognito_tmp", "incognito"),
    ];
    let mut cleaned = 0usize;
    for (folder, env_key) in pairs {
        // 只清理当前未运行（无 WebView2 环境占用）的配置目录缓存，运行中的走官方 API 清理
        if env_keys.contains(env_key) { continue; }
        let base = ud.join("profiles").join(folder).join("Default");
        for sub in ["Cache", "Code Cache", "GPUCache", "Service Worker\\CacheStorage"] {
            let p = base.join(sub);
            if p.exists() && std::fs::remove_dir_all(&p).is_ok() { cleaned += 1; }
        }
    }
    cleaned
}

fn finish_clear_report(app: &Shared, mut label: String, failed_n: usize, inactive_dirs: usize) {
    let done_ts = crate::util::now_ms();
    with_app(app, |b| {
        b.last_clear_seq = b.last_clear_seq.saturating_add(1);
        b.last_clear_done_ms = done_ts;
        b.last_clear_failed = failed_n;
        if failed_n > 0 {
            label = format!("部分完成（{} 项接口未完成）", failed_n);
        } else {
            label = format!("已清除：{}", label);
        }
        if inactive_dirs > 0 { label.push_str(&format!("（另清理 {} 个闲置内核缓存目录）", inactive_dirs)); }
        b.last_clear_summary = label.clone();
        b.push_event("toast", json!({"text": label}));
        b.push_event("clearDataDone", json!({"text": label, "failed": failed_n}));
    });
    push_shell_state(app);
}

pub fn run_clear_browsing_data(app: &Shared, args: &Value) -> std::result::Result<Value, String> {
    let cache_only = args.get("cacheOnly").and_then(|x| x.as_bool()).unwrap_or(false);
    let want_cache = cache_only || args.get("kinds").and_then(|x| x.as_array()).map(|a| a.iter().any(|v| v.as_str() == Some("cache"))).unwrap_or(true);
    let want_cookies = if cache_only { false } else { args.get("kinds").and_then(|x| x.as_array()).map(|a| a.iter().any(|v| v.as_str() == Some("cookies"))).unwrap_or(false) };
    let want_history = if cache_only { false } else { args.get("kinds").and_then(|x| x.as_array()).map(|a| a.iter().any(|v| v.as_str() == Some("history"))).unwrap_or(true) };
    let want_downloads = !cache_only && args.get("kinds").and_then(|x| x.as_array()).map(|a| a.iter().any(|v| v.as_str() == Some("downloads"))).unwrap_or(false);
    let want_site = !cache_only && args.get("kinds").and_then(|x| x.as_array()).map(|a| a.iter().any(|v| v.as_str() == Some("siteData"))).unwrap_or(false);
    let range = args.get("range").and_then(|x| x.as_str()).unwrap_or("all").to_string();

    // WebView2 浏览数据位掩码（只组合用户勾选的项，绝不默认抹掉 Cookie/密码）
    let mut bits: i32 = 0;
    let mut labels: Vec<&str> = Vec::new();
    if want_cache {
        bits |= 256 | 16; // DISK_CACHE | CACHE_STORAGE
        labels.push("网页缓存");
    }
    if want_cookies {
        bits |= 64; // COOKIES
        labels.push("Cookie");
    }
    if want_history {
        bits |= 4096; // BROWSING_HISTORY
        labels.push("浏览历史");
    }
    if want_downloads {
        bits |= 512; // DOWNLOAD_HISTORY
        labels.push("下载记录");
    }
    if want_site {
        bits |= 32 | 2 | 1; // ALL_DOM_STORAGE | INDEXED_DB | FILE_SYSTEMS
        labels.push("网站本地数据");
    }

    // 清理历史列表（按时间范围过滤）
    let min_ts = if range == "hour" { crate::util::now_ms().saturating_sub(3_600_000) } else if range == "today" { local_midnight_ms() } else { 0 };
    if want_history {
        with_app(app, |b| {
            b.history.retain(|(_, _, ts)| *ts < min_ts);
            let hp = b.user_data.join("history.json");
            if b.history.is_empty() {
                let _ = std::fs::remove_file(&hp);
            } else if let Ok(j) = serde_json::to_string(&b.history) {
                let _ = crate::util::write_text_atomic(&hp, &j);
            }
        });
    }
    if want_downloads {
        with_app(app, |b| {
            if range == "all" { b.downloads.clear(); } else { b.downloads.retain(|_| false); }
        });
    }

    let inactive_dirs = clear_inactive_disk_caches(app, want_cache);

    // 收集所有打开标签涉及的不同 Profile（跨内核环境各自独立清理）
    let mut profs: Vec<ICoreWebView2Profile2> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let wvs: Vec<ICoreWebView2> = read_app(app, |b| b.tabs.iter().filter_map(|t| t.wv.clone()).collect());
    for wv in wvs {
        unsafe {
            if let Ok(wv13) = wv.cast::<ICoreWebView2_13>() {
                if let Ok(prof) = wv13.Profile() {
                    if let Ok(p2) = prof.cast::<ICoreWebView2Profile2>() {
                        let raw = p2.as_raw() as usize;
                        if seen.insert(raw) { profs.push(p2); }
                    }
                }
            }
        }
    }

    let mut base_label = if labels.is_empty() { "所选数据".to_string() } else { labels.join("、") };
    if range != "all" && want_history { base_label.push_str("（按时间范围）"); }

    if profs.is_empty() || bits == 0 {
        finish_clear_report(app, base_label, 0, inactive_dirs);
        return Ok(json!({"ok": true, "profiles": profs.len()}));
    }

    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let pending = Arc::new(AtomicUsize::new(profs.len()));
    let failed = Arc::new(AtomicUsize::new(0));
    let n_profs = profs.len();
    for prof in profs {
        let app_c = app.clone();
        let pend_c = pending.clone();
        let fail_c = failed.clone();
        let lbl_c = base_label.clone();
        let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |res| {
            if res.is_err() { fail_c.fetch_add(1, Ordering::SeqCst); }
            if pend_c.fetch_sub(1, Ordering::SeqCst) == 1 {
                let f = fail_c.load(Ordering::SeqCst);
                finish_clear_report(&app_c, lbl_c, f, inactive_dirs);
            }
            Ok(())
        }));
        let call_ok = unsafe { prof.ClearBrowsingData(COREWEBVIEW2_BROWSING_DATA_KINDS(bits), &handler).is_ok() };
        if !call_ok {
            // 同步立即失败时也要递减计数，避免永远等不到完成回调
            if failed.load(Ordering::SeqCst) < 1000 {
                let f = failed.fetch_add(1, Ordering::SeqCst) + 1;
                if pending.fetch_sub(1, Ordering::SeqCst) == 1 {
                    finish_clear_report(app, base_label.clone(), f, inactive_dirs);
                }
            }
        }
    }
    read_app(app, |b| b.push_event("toast", json!({"text": "正在清理浏览数据…"})));
    Ok(json!({"started": true, "profiles": n_profs}))
}

pub fn handle_rpc(app: &Shared, cmd: &str, args: &Value) -> std::result::Result<Value, String> {
    match cmd {
        "ping" => Ok(json!({"pong": true, "ver": "2.0.0"})),
        "getState" => {
            push_shell_state(app);
            Ok(read_state_json(app))
        }
        "winMin" => {
            unsafe { ShowWindow(read_app(app, |b| b.hwnd), SW_MINIMIZE); }
            Ok(json!(true))
        }
        "winMax" => {
            crate::win32ui::toggle_maximize(app);
            Ok(json!(true))
        }
        "winClose" => {
            crate::win32ui::request_window_close(app);
            Ok(json!(true))
        }
        "winDrag" => {
            crate::win32ui::start_window_drag(app);
            Ok(json!(true))
        }
        "newTab" => {
            let url = args["url"].as_str().unwrap_or("");
            let core = args["core"].as_str().map(|s| s.to_string());
            let inc = args["incognito"].as_bool().unwrap_or(false);
            let activate = args["activate"].as_bool().unwrap_or(true);
            let id = create_tab(app, url, core.as_deref(), inc, activate);
            Ok(json!({"id": id}))
        }
        "closeTab" => {
            let id = args["id"].as_u64().unwrap_or(0);
            let tid = if id == 0 { read_app(app, |b| b.active_tab) } else { id };
            close_tab_safe(app, tid);
            Ok(json!(true))
        }
        "switchTab" => {
            let id = args["id"].as_u64().unwrap_or(0);
            activate_tab(app, id);
            Ok(json!(true))
        }
        "nextTab" => {
            with_app(app, |b| {
                if b.tabs.is_empty() { return; }
                let pos = b.tabs.iter().position(|t| t.id == b.active_tab).unwrap_or(0);
                let len = b.tabs.len();
                let step = if args["back"].as_bool().unwrap_or(false) { len - 1 } else { 1 };
                let next = b.tabs[(pos + step) % len].id;
                b.active_tab = next;
            });
            let id = read_app(app, |b| b.active_tab);
            activate_tab(app, id);
            Ok(json!(true))
        }
        "gotoTabIndex" => {
            let idx = args["index"].as_u64().unwrap_or(0) as usize;
            let last = args["last"].as_bool().unwrap_or(false);
            let id = read_app(app, |b| {
                if last { b.tabs.last().map(|t| t.id) } else { b.tabs.get(idx).map(|t| t.id) }.unwrap_or(0)
            });
            if id != 0 { activate_tab(app, id); }
            Ok(json!(id))
        }
        "switchCore" => {
            let core = args["core"].as_str().unwrap_or("speed");
            let tid = args["tabId"].as_u64().unwrap_or_else(|| read_app(app, |b| b.active_tab));
            let remember = args["remember"].as_bool().unwrap_or(false);
            switch_tab_core(app, tid, core, remember);
            Ok(json!({"core": profiles::normalize_core(core)}))
        }
        "navigate" => {
            let tid = args["tabId"].as_u64().unwrap_or_else(|| read_app(app, |b| b.active_tab));
            let url = args["url"].as_str().unwrap_or("");
            navigate_tab(app, tid, url);
            Ok(json!(true))
        }
        "back" => {
            let wv = active_wv_of(app, args);
            if let Some(wv) = wv { unsafe { let _ = wv.GoBack(); } }
            Ok(json!(true))
        }
        "forward" => {
            let wv = active_wv_of(app, args);
            if let Some(wv) = wv { unsafe { let _ = wv.GoForward(); } }
            Ok(json!(true))
        }
        "reload" => {
            let wv = active_wv_of(app, args);
            if let Some(wv) = wv { unsafe { let _ = wv.Reload(); } }
            Ok(json!(true))
        }
        "hardReload" => {
            let wv = active_wv_of(app, args);
            if let Some(wv) = wv { wv_cdp_with(&wv, "Page.reload", r#"{"ignoreCache":true}"#, |_| {}); }
            Ok(json!(true))
        }
        "stop" => {
            let wv = active_wv_of(app, args);
            if let Some(wv) = wv { unsafe { let _ = wv.Stop(); } }
            Ok(json!(true))
        }
        "home" => {
            let tid = args["tabId"].as_u64().unwrap_or_else(|| read_app(app, |b| b.active_tab));
            let (c, pr, nt, hs) = read_app(app, |b| (b.settings.default_core.clone(), b.settings.branding.ui_preset.clone(), b.night, b.settings.home_style.clone()));
            let u = preferred_home_url(&c, &pr, nt, &hs);
            navigate_tab(app, tid, &u);
            Ok(json!(true))
        }
        "reopenClosed" => {
            reopen_closed_tab(app);
            Ok(json!(true))
        }
        "zoom" => {
            let z = args["value"].as_f64();
            let delta = args["delta"].as_f64().unwrap_or(0.0);
            let new_z = with_app(app, |b| {
                if let Some(t) = b.tabs.iter_mut().find(|t| t.id == b.active_tab) {
                    let nz = if let Some(v) = z { v } else { (t.zoom + delta).max(0.25).min(5.0) };
                    t.zoom = nz;
                    nz
                } else { 1.0 }
            });
            if let Some(ctrl) = read_app(app, |b| b.tabs.iter().find(|t| t.id == b.active_tab).and_then(|t| t.controller.clone())) {
                unsafe { let _ = ctrl.SetZoomFactor(new_z); }
            }
            push_shell_state(app);
            Ok(json!({"zoom": new_z}))
        }
        "setTheme" => {
            apply_theme(app, args["preset"].as_str(), args["mode"].as_str());
            Ok(json!(true))
        }
        "setDock" => {
            set_dock(app, args["mode"].as_str().unwrap_or(""));
            refresh_view_rect(app);
            Ok(json!(true))
        }
        "setFind" => {
            let open = args["open"].as_bool().unwrap_or(false);
            with_app(app, |b| { b.find_open = open; });
            push_shell_state(app);
            refresh_view_rect(app);
            if open {
                let shell_wv = read_app(app, |b| b.shell_wv.clone());
                if let Some(wv) = shell_wv { wv_exec(&wv, r#"document.getElementById('findInput') && document.getElementById('findInput').focus()"#); }
            }
            Ok(json!(true))
        }
        "findInPage" => {
            let q = args["text"].as_str().unwrap_or("").to_string();
            let fwd = args["forward"].as_bool().unwrap_or(true);
            let wv = active_wv_of(app, &Value::Null);
            if let (Some(wv), false) = (wv, q.is_empty()) {
                wv_exec(&wv, &scripts::find_js(&q, fwd));
            }
            Ok(json!(true))
        }
        "findInPageCount" => {
            let q = args["text"].as_str().unwrap_or("").to_string();
            let wv = active_wv_of(app, &Value::Null);
            if let Some(wv) = wv {
                wv_exec(&wv, &scripts::find_js(&q, true));
            }
            Ok(json!(true))
        }
        "setOverlay" => {
            set_overlay(app, args["mode"].as_str().unwrap_or(""));
            refresh_view_rect(app);
            Ok(json!(true))
        }
        "getSettings" => {
            Ok(read_app(app, |b| {
                let mut s = serde_json::to_value(&b.settings).unwrap_or_default();
                s["extensions"] = Value::Array(b.exts.iter().map(|e| json!({
                    "folder": e.folder, "name": e.name, "version": e.version, "enabled": e.enabled,
                    "installed": !e.handles.is_empty(), "id": ext_handle_id(&e.handles)
                })).collect());
                s["adblock"] = json!({"enabled": b.adblock.enabled, "domainCount": b.adblock.domains.len(), "allowCount": b.adblock.allow.len(), "blockedTotal": b.adblock.blocked_total, "subCount": b.settings.adblock_subs.len()});
                s["charityCache"] = b.charity_cache.clone().unwrap_or(Value::Null);
                s
            }))
        }
        "updateSettings" => {
            let patch = args.clone();
            let (old_proxy, old_doh, new_proxy, new_doh) = with_app(app, |b| {
                let op = b.settings.security.proxy_server.clone();
                let od = b.settings.security.doh.clone();
                merge_settings(&mut b.settings, &patch);
                b.save_settings();
                let ab_en = b.settings.adblock;
                let ab_c = b.settings.adblock_custom.clone();
                let subs = b.settings.adblock_sub_content.clone();
                b.adblock.load_from_settings(ab_en, &ab_c, &subs);
                let np = b.settings.security.proxy_server.clone();
                let nd = b.settings.security.doh.clone();
                (op, od, np, nd)
            });
            let preset = args.get("branding").and_then(|b| b.get("ui_preset")).and_then(|x| x.as_str()).map(|s| s.to_string());
            let mode = args.get("branding").and_then(|b| b.get("mode")).and_then(|x| x.as_str()).map(|s| s.to_string());
            if preset.is_some() || mode.is_some() {
                apply_theme(app, preset.as_deref(), mode.as_deref());
            }
            if let Some(bk) = args.get("boss_key").and_then(|x| x.as_str()) {
                crate::win32ui::register_boss_key(app, bk);
            }
            if old_proxy != new_proxy || old_doh != new_doh {
                // 代理/DoH 属于环境创建参数，标记需重建环境生效；提供 restartProfiles 立即执行
                read_app(app, |b| b.push_event("toast", json!({"text": "代理 / DoH 设置已保存，点击「立即重启内核生效」或重启浏览器后生效"})));
            }
            push_shell_state(app);
            Ok(json!(true))
        }
        "restartProfiles" => {
            // 关闭当前环境并重建所有非无痕标签以应用代理/DoH/参数
            let tab_specs: Vec<(u64, String, String, bool)> = read_app(app, |b| b.tabs.iter().map(|t| (t.id, t.url.clone(), t.core.clone(), t.incognito)).collect());
            for (id, _, _, _) in &tab_specs {
                let _ = close_tab_keep_stash(app, *id);
            }
            with_app(app, |b| {
                b.envs.clear();
                b.env_creating.clear();
                b.ext_ready_for_env.clear();
            });
            for (orig_id, url, core, inc) in tab_specs {
                let nid = create_tab(app, &url, Some(&core), inc, false);
                let _ = orig_id;
            }
            let active_last = read_app(app, |b| b.tabs.last().map(|t| t.id).unwrap_or(0));
            if active_last != 0 { activate_tab(app, active_last); }
            Ok(json!(true))
        }
        "toggleBookmark" => {
            let (url, title) = read_app(app, |b| b.active_tab_ref().map(|t| (t.url.clone(), t.title.clone())).unwrap_or_default());
            if url.is_empty() { return Err("当前标签没有可收藏的网址".into()); }
            with_app(app, |b| {
                if b.bookmarks.has_url(&url) {
                    b.bookmarks.items.retain(|bk| bk.url != url);
                    b.bookmarks.save();
                } else {
                    b.bookmarks.add(&title, &url, "");
                }
            });
            push_shell_state(app);
            Ok(json!({"bookmarked": true}))
        }
        "addBookmark" => {
            let title = args["title"].as_str().unwrap_or("");
            let url = args["url"].as_str().unwrap_or("");
            with_app(app, |b| b.bookmarks.add(title, url, args["folder"].as_str().unwrap_or("")));
            push_shell_state(app);
            Ok(json!(true))
        }
        "removeBookmark" => {
            let id = args["id"].as_u64().unwrap_or(0);
            with_app(app, |b| b.bookmarks.remove(id));
            push_shell_state(app);
            Ok(json!(true))
        }
        "importBookmarksHtml" => {
            let html = args["html"].as_str().unwrap_or("");
            let before = read_app(app, |b| b.bookmarks.items.len());
            with_app(app, |b| b.bookmarks.import_html(html));
            let after = read_app(app, |b| b.bookmarks.items.len());
            with_app(app, |b| record_event(b, &format!("bookmarks:import:{}", after - before)));
            push_shell_state(app);
            Ok(json!({"added": after.saturating_sub(before), "total": after}))
        }
        "importBookmarksFile" => {
            let path = args["path"].as_str().unwrap_or("");
            let html = std::fs::read_to_string(path).map_err(|e| format!("读取书签文件失败: {}", e))?;
            handle_rpc(app, "importBookmarksHtml", &json!({"html": html}))
        }
        "exportBookmarks" => {
            let (html, dir) = read_app(app, |b| (b.bookmarks.export_html(), b.user_data.clone()));
            let p = dir.join("收藏夹导出.html");
            std::fs::write(&p, html.as_bytes()).map_err(|e| e.to_string())?;
            Ok(json!({"path": p.to_string_lossy()}))
        }
        "downloadAction" => {
            let id = args["id"].as_u64().unwrap_or(0);
            let act = args["action"].as_str().unwrap_or("");
            download_action(app, id, act)?;
            Ok(json!(true))
        }
        "sniffDownload" => {
            let url = args["url"].as_str().unwrap_or("").to_string();
            if url.is_empty() { return Err("缺少下载地址".into()); }
            let dir = PathBuf::from(read_app(app, |b| b.settings.download_dir.clone()));
            let seg = url.split('?').next().unwrap_or("").rsplit('/').next().unwrap_or("");
            let fname = args["filename"].as_str().map(|s| s.to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| if seg.is_empty() || seg.len() > 80 { format!("media-{}.bin", util::now_ms()) } else { seg.to_string() });
            let dest = util::unique_path(&dir, &fname);
            let hwnd = read_app(app, |b| b.hwnd);
            let hwnd_v = hwnd.0 as isize;
            let path_s = dest.to_string_lossy().to_string();
            let uclone = url.clone();
            std::thread::spawn(move || {
                let res = net::download_to_file(&uclone, &dest, |_, _| true);
                match res {
                    Ok(n) => post_net_json(hwnd_v, "sniffDownloadResult", json!({"ok": true, "path": path_s, "bytes": n, "url": uclone})),
                    Err(e) => post_net_json(hwnd_v, "sniffDownloadResult", json!({"ok": false, "error": e, "url": uclone})),
                }
            });
            Ok(json!({"started": true, "filename": fname}))
        }
        "muteTab" => {
            let tid = args["tabId"].as_u64().unwrap_or_else(|| read_app(app, |b| b.active_tab));
            let toggle_to = with_app(app, |b| b.tabs.iter().find(|t| t.id == tid).map(|t| !t.user_muted).unwrap_or(false));
            set_tab_mute(app, tid, toggle_to);
            Ok(json!({"muted": toggle_to}))
        }
        "installExtPath" => {
            let path = args["path"].as_str().unwrap_or("").to_string();
            let app_c = app.clone();
            install_ext_path_inner(&app_c, &path)?;
            Ok(json!({"installed": path}))
        }
        "installExtBase64" => {
            let b64 = args["dataBase64"].as_str().unwrap_or("");
            let filename = args["filename"].as_str().unwrap_or("extension.crx");
            let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| format!("base64 无效: {}", e))?;
            let dir = read_app(app, |b| b.user_data.join("ext_pkg_tmp"));
            let _ = std::fs::create_dir_all(&dir);
            let p = dir.join(util::safe_filename(filename));
            std::fs::write(&p, &bytes).map_err(|e| format!("写入安装包失败: {}", e))?;
            install_ext_path_inner(app, &p.to_string_lossy())?;
            Ok(json!({"installed": filename}))
        }
        "installExtFromStore" => {
            let input = args["input"].as_str().unwrap_or("").to_string();
            let parsed = ext::parse_store_input(&input);
            let dl_url = match &parsed {
                Some((ch, id)) => ext::crx_download_url(ch, id),
                None => {
                    if input.starts_with("http") && (input.ends_with(".xpi") || input.ends_with(".crx") || input.contains(".xpi?") || input.contains(".crx?")) {
                        input.clone()
                    } else {
                        return Err("无法从输入中识别 Chrome/Edge 扩展 ID（可粘贴商店详情页链接、32 位扩展 ID 或 .xpi/.crx 直链）".into());
                    }
                }
            };
            let dir = read_app(app, |b| b.user_data.join("ext_pkg_tmp"));
            let _ = std::fs::create_dir_all(&dir);
            let is_xpi = dl_url.contains(".xpi") || parsed.as_ref().map(|(c, _)| c == "firefox").unwrap_or(false);
            let fname = if is_xpi { "download.xpi".to_string() } else { format!("store-{}.crx", util::next_seq()) };
            let dest = dir.join(fname);
            let hwnd = read_app(app, |b| b.hwnd);
            let hwnd_v = hwnd.0 as isize;
            std::thread::spawn(move || {
                let r = net::download_to_file(&dl_url, &dest, |_, _| true);
                match r {
                    Ok(n) if n > 100 => post_net_json(hwnd_v, "extStoreDownloaded", json!({"ok": true, "path": dest.to_string_lossy()})),
                    Ok(n) => post_net_json(hwnd_v, "extStoreDownloaded", json!({"ok": false, "error": format!("下载到的包只有 {} 字节，不是有效插件包（商店可能限制了直接下载，请在本地下载 .crx/.zip/.xpi 后用本地安装）", n)})),
                    Err(e) => post_net_json(hwnd_v, "extStoreDownloaded", json!({"ok": false, "error": format!("商店下载失败：{}（可在浏览器里手动下载 .crx/.zip/.xpi 后从本地安装）", e)})),
                }
            });
            Ok(json!({"started": true}))
        }
        "toggleExt" => {
            let folder = args["folder"].as_str().unwrap_or("");
            let en = args["enable"].as_bool().unwrap_or(true);
            toggle_extension(app, folder, en)?;
            Ok(json!(true))
        }
        "removeExt" => {
            let folder = args["folder"].as_str().unwrap_or("");
            remove_extension(app, folder);
            Ok(json!(true))
        }
        "startCustomShot" => {
            start_custom_screenshot(app, None);
            Ok(json!(true))
        }
        "startLongShot" => {
            start_long_screenshot(app, None);
            Ok(json!(true))
        }
        "captureVisible" => {
            let wv = active_wv_of(app, &Value::Null);
            let dir = read_app(app, |b| b.user_data.join("screenshots"));
            let _ = std::fs::create_dir_all(&dir);
            if let Some(wv) = wv {
                let app_c = app.clone();
                wv_cdp_with(&wv, "Page.captureScreenshot", r#"{"format":"png"}"#, move |res| {
                    match shot::decode_png_from_cdp(&res) {
                        Ok(png) => {
                            let path = dir.join(format!("shu-view-{}.png", util::stamp_for_file()));
                            if let Ok(_) = std::fs::write(&path, &png) {
                                with_app(&app_c, |b| {
                                    record_event(b, &format!("shot:saved:{}", path.to_string_lossy()));
                                    b.push_event("shotDone", json!({"path": path.to_string_lossy()}));
                                });
                            }
                        }
                        Err(e) => push_shot_error(&app_c, &e),
                    }
                });
            }
            Ok(json!(true))
        }
        "captureAreaDirect" => {
            // 自检/菜单指定坐标直接截：{x,y,w,h}
            let tid = read_app(app, |b| b.active_tab);
            let x = args["x"].as_f64().unwrap_or(10.0);
            let y = args["y"].as_f64().unwrap_or(10.0);
            let w = args["w"].as_f64().unwrap_or(300.0);
            let h = args["h"].as_f64().unwrap_or(200.0);
            cdp_capture_tab(app, tid, x, y, w, h, "direct");
            Ok(json!(true))
        }
        "captureLongDirect" => {
            let tid = read_app(app, |b| b.active_tab);
            let top = args["top"].as_f64().unwrap_or(0.0);
            let bottom = args["bottom"].as_f64().unwrap_or(2000.0);
            capture_long_with_metrics(app, tid, top, bottom);
            Ok(json!(true))
        }
        "openShotFolder" => {
            let dir = read_app(app, |b| b.user_data.join("screenshots"));
            unsafe {
                let pw = util::to_wide(&dir.to_string_lossy());
                let _ = ShellExecuteW(None, PCWSTR::null(), PCWSTR(pw.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
            }
            Ok(json!(true))
        }
        "printPdf" => {
            let wv = active_wv_of(app, &Value::Null);
            let dir = PathBuf::from(read_app(app, |b| b.settings.download_dir.clone()));
            let app_c = app.clone();
            if let Some(wv) = wv {
                wv_cdp_with(&wv, "Page.printToPDF", r#"{"printBackground":true}"#, move |res| {
                    if let Ok(pdf) = shot::decode_pdf_from_cdp(&res) { let p = dir.join(format!("网页打印-{}.pdf", util::now_ms())); if std::fs::write(&p, pdf).is_ok() { b_push_pdf_toast(&app_c, &p); } }
                });
            }
            Ok(json!(true))
        }
        "openDevTools" => {
            if let Some(wv) = active_wv_of(app, &Value::Null) {
                unsafe { let _ = wv.OpenDevToolsWindow(); }
            }
            Ok(json!(true))
        }
        "openClearDataModal" => {
            read_app(app, |b| b.push_event("openClearDataModal", json!({})));
            Ok(json!(true))
        }
        "clearBrowsingData" => {
            run_clear_browsing_data(app, args)
        }
        "siteCheck" => {
            let url = args["url"].as_str().unwrap_or("").to_string();
            let target = if url.starts_with("http://") || url.starts_with("https://") { url } else { format!("https://{}", url) };
            let hwnd = read_app(app, |b| b.hwnd);
            let hwnd_v = hwnd.0 as isize;
            std::thread::spawn(move || {
                let rep = security::check_headers_sync(&target);
                post_net_json(hwnd_v, "siteCheckResult", serde_json::to_value(rep).unwrap_or_default());
            });
            Ok(json!({"started": true}))
        }
        "getAuditLog" => {
            let ud = read_app(app, |b| b.user_data.clone());
            Ok(json!(security::read_audit_tail(&ud, 200)))
        }
        "continueNavigation" => {
            let url = args["url"].as_str().unwrap_or("").to_string();
            let tid = read_app(app, |b| b.active_tab);
            with_app(app, |b| { b.allow_once_nav.insert(tid, url.clone()); });
            navigate_tab(app, tid, &url);
            Ok(json!(true))
        }
        "saveCustomRules" => {
            let text = args["text"].as_str().unwrap_or("").to_string();
            with_app(app, |b| {
                b.settings.adblock_custom = text;
                b.save_settings();
                let en = b.settings.adblock;
                let c = b.settings.adblock_custom.clone();
                let s = b.settings.adblock_sub_content.clone();
                b.adblock.load_from_settings(en, &c, &s);
            });
            Ok(json!({"domainCount": read_app(app, |b| b.adblock.domains.len())}))
        }
        "addRuleSub" => {
            let url = args["url"].as_str().unwrap_or("").to_string();
            if url.is_empty() { return Err("订阅地址为空".into()); }
            let hwnd = read_app(app, |b| b.hwnd);
            let hwnd_v = hwnd.0 as isize;
            std::thread::spawn(move || {
                match net::http_get(&url, 15000) {
                    Ok(r) if r.status == 200 => {
                        let text = String::from_utf8_lossy(&r.body).to_string();
                        post_net_json(hwnd_v, "ruleSubDownloaded", json!({"url": url, "content": text}));
                    }
                    Ok(r) => post_net_json(hwnd_v, "ruleSubDownloaded", json!({"url": url, "error": format!("HTTP {}", r.status)})),
                    Err(e) => post_net_json(hwnd_v, "ruleSubDownloaded", json!({"url": url, "error": e})),
                }
            });
            Ok(json!({"started": true}))
        }
        "applySubContent" => {
            // 主线程内部使用（ruleSubDownloaded 事件处理）
            let url = args["url"].as_str().unwrap_or("").to_string();
            let content = args["content"].as_str().unwrap_or("").to_string();
            with_app(app, |b| {
                b.settings.adblock_sub_content.insert(url.clone(), content);
                if !b.settings.adblock_subs.contains(&url) {
                    b.settings.adblock_subs.push(url.clone());
                }
                b.save_settings();
                let en = b.settings.adblock;
                let c = b.settings.adblock_custom.clone();
                let s = b.settings.adblock_sub_content.clone();
                b.adblock.load_from_settings(en, &c, &s);
            });
            Ok(json!({"domainCount": read_app(app, |b| b.adblock.domains.len())}))
        }
        "removeRuleSub" => {
            let url = args["url"].as_str().unwrap_or("").to_string();
            with_app(app, |b| {
                b.settings.adblock_subs.retain(|u| u != &url);
                b.settings.adblock_sub_content.remove(&url);
                b.save_settings();
                let en = b.settings.adblock;
                let c = b.settings.adblock_custom.clone();
                let s = b.settings.adblock_sub_content.clone();
                b.adblock.load_from_settings(en, &c, &s);
            });
            Ok(json!(true))
        }
        "setCharityConfig" => {
            with_app(app, |b| {
                if let Some(s) = args["sourceUrl"].as_str() { b.settings.charity.source_url = s.to_string(); }
                if let Some(s) = args["city"].as_str() { b.settings.charity.city = s.to_string(); }
                if let Some(s) = args["geoUrl"].as_str() { b.settings.charity.geo_url = s.to_string(); }
                b.save_settings();
            });
            Ok(json!(true))
        }
        "updateBranding" => {
            let mut icon_changed = false;
            with_app(app, |b| {
                if let Some(n) = args["appName"].as_str() {
                    if !n.trim().is_empty() {
                        b.settings.branding.app_name = n.trim().chars().take(40).collect();
                    }
                }
                if let Some(l) = args["logoText"].as_str() {
                    b.settings.branding.logo_text = l.trim().chars().take(4).collect();
                }
                if let Some(ic) = args["iconFile"].as_str() {
                    b.settings.branding.icon_file = ic.to_string();
                    icon_changed = true;
                }
                b.save_settings();
            });
            if let Some(pr) = args["iconPreset"].as_str() {
                if !pr.is_empty() {
                    let p = read_app(app, |b| b.ui_dir.join(format!("preset-{}.ico", pr))).to_string_lossy().to_string();
                    with_app(app, |b| { b.settings.branding.icon_file = p; b.save_settings(); });
                    icon_changed = true;
                }
            }
            if let Some(md) = args["mode"].as_str() {
                if md == "day" || md == "night" {
                    apply_theme(app, None, Some(md));
                }
            }
            crate::win32ui::apply_branding(app, icon_changed);
            push_shell_state(app);
            Ok(json!(true))
        }
        "createDesktopShortcut" => {
            let name = args["name"].as_str().map(|s| s.to_string()).unwrap_or_else(|| read_app(app, |b| b.settings.branding.app_name.clone()));
            let icon = args["iconFile"].as_str().unwrap_or("").to_string();
            let dir_opt = args["dir"].as_str().map(PathBuf::from);
            let p = crate::win32ui::create_desktop_shortcut(app, &name, &icon, dir_opt)?;
            Ok(json!({"path": p.to_string_lossy()}))
        }
        "executeAction" => {
            let name = args["name"].as_str().unwrap_or("");
            crate::win32ui::run_browser_action(app, name);
            Ok(json!(true))
        }
        "popupMenu" => {
            let items = args["items"].clone();
            let x = args["x"].as_i64().unwrap_or(120) as i32;
            let y = args["y"].as_i64().unwrap_or(80) as i32;
            let sel = crate::win32ui::popup_menu(&items, x, y);
            Ok(json!({"id": sel}))
        }
        "closeOtherTabs" => {
            let keep = args["id"].as_u64().unwrap_or_else(|| read_app(app, |b| b.active_tab));
            let ids: Vec<u64> = read_app(app, |b| b.tabs.iter().filter(|t| t.id != keep).map(|t| t.id).collect());
            for id in ids { close_tab_safe(app, id); }
            activate_tab(app, keep);
            Ok(json!(true))
        }
        "evalJs" => {
            let code = args["code"].as_str().unwrap_or("").to_string();
            if let Some(wv) = active_wv_of(app, args) {
                let app_c = app.clone();
                unsafe {
                    let c = util::to_wide(&code);
                    let _ = wv.ExecuteScript(PCWSTR(c.as_ptr()), &ExecuteScriptCompletedHandler::create(Box::new(move |err, res| {
                        let text = match err { Ok(()) => res, Err(e) => json!(e.message().to_string()).to_string() };
                        app_c.borrow().push_event("evalResult", json!({"text": text}));
                        Ok(())
                    })));
                }
            }
            Ok(json!(true))
        }
        _ => Err(format!("未知指令: {}", cmd)),
    }
}

pub fn handle_bg_event(app: &Shared, tag: &str, data: &Value) {
    match tag {
        "ruleSubDownloaded" => {
            if data.get("content").is_some() {
                let _ = handle_rpc(app, "applySubContent", data);
                read_app(app, |b| b.push_event("ruleSubResult", json!({"ok": true, "url": data["url"], "domainCount": read_app(app, |b| b.adblock.domains.len())})));
            } else {
                read_app(app, |b| b.push_event("ruleSubResult", json!({"ok": false, "url": data["url"], "error": data["error"]})));
            }
        }
        "extStoreDownloaded" => {
            if data["ok"].as_bool().unwrap_or(false) {
                let p = data["path"].as_str().unwrap_or("").to_string();
                match install_ext_path_inner(app, &p) {
                    Ok(_) => read_app(app, |b| b.push_event("extInstallResult", json!({"ok": true, "path": p}))),
                    Err(e) => read_app(app, |b| b.push_event("extInstallResult", json!({"ok": false, "error": e}))),
                }
            } else {
                read_app(app, |b| b.push_event("extInstallResult", json!({"ok": false, "error": data["error"]})));
            }
        }
        _ => {
            // 其余（siteCheckResult / sniffDownloadResult / charityData）直接透传给前端，前端 onceEvent 接收
            read_app(app, |b| b.push_event(tag, data.clone()));
        }
    }
}

pub fn install_ext_path_inner(app: &Shared, path: &str) -> std::result::Result<(), String> {
    let src = PathBuf::from(path);
    let ext_root = read_app(app, |b| b.user_data.join("extensions"));
    let info = ext::install_package_from_path(&src, &ext_root)?;
    let _ = install_ext_folder(app, &info.folder, &info.name, &info.version);
    Ok(())
}

fn ext_handle_id(handles: &std::collections::HashMap<String, ICoreWebView2BrowserExtension>) -> String {
    for h in handles.values() {
        unsafe {
            let mut p = PWSTR::null();
            if h.Id(&mut p).is_ok() {
                return take_pwstr(p);
            }
        }
    }
    String::new()
}

fn active_wv_of(app: &Shared, args: &Value) -> Option<ICoreWebView2> {
    read_app(app, |b| {
        let tid = args["tabId"].as_u64().unwrap_or(b.active_tab);
        b.tabs.iter().find(|t| t.id == tid).and_then(|t| t.wv.clone())
    })
}

pub fn set_tab_mute(app: &Shared, tid: u64, mute: bool) {
    let wv = read_app(app, |b| b.tabs.iter().find(|t| t.id == tid).and_then(|t| t.wv.clone()));
    if let Some(wv) = wv {
        with_app(app, |b| {
            if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tid) {
                t.user_muted = mute;
            }
        });
        unsafe {
            if let Ok(wv8) = wv.cast::<ICoreWebView2_8>() {
                let _ = wv8.SetIsMuted(mute);
            }
        }
    }
    push_shell_state(app);
}

pub fn close_tab_keep_stash(app: &Shared, tid: u64) -> bool {
    let (ok, c_opt) = with_app(app, |b| {
        if let Some(idx) = b.tabs.iter().position(|t| t.id == tid) {
            let mut t = b.tabs.remove(idx);
            let c = t.controller.take();
            t.wv.take();
            b.retired_hosts.push((t.host_hwnd, util::now_ms()));
            (true, c)
        } else { (false, None) }
    });
    if let Some(c) = c_opt { crate::app::defer_close_controller(app, c); }
    ok
}

pub fn read_state_json(app: &Shared) -> Value {
    read_app(app, |b| {
        json!({
            "activeTab": b.active_tab,
            "night": b.night,
            "uiPreset": b.settings.branding.ui_preset,
            "appName": b.settings.branding.app_name,
            "tabCount": b.tabs.len(),
            "tabs": b.tabs.iter().map(|t| json!({"id": t.id, "url": t.url, "core": t.core, "title": t.title, "loading": t.loading, "userMuted": t.user_muted, "audio": t.playing_audio})).collect::<Vec<_>>(),
            "bookmarksCount": b.bookmarks.items.len(),
            "adblockBlocked": b.adblock.blocked_total,
            "extCount": b.exts.len(),
            "trayOk": b.tray_ok,
            "hiddenToTray": b.hidden_to_tray,
            "viewRect": b.view_rect,
            "shortcutsCount": b.shortcuts_count,
        })
    })
}

fn merge_settings(base: &mut settings::Settings, patch: &Value) {
    if !patch.is_object() { return; }
    // serde 序列化后递归合并 patch，再反序列化，保证缺省字段保留
    if let Ok(mut v) = serde_json::to_value(&*base) {
        deep_merge(&mut v, patch);
        if let Ok(nb) = serde_json::from_value::<settings::Settings>(v) {
            *base = nb;
        }
    }
}

fn deep_merge(base: &mut Value, patch: &Value) {
    if let (Some(b), Some(p)) = (base.as_object_mut(), patch.as_object()) {
        for (k, v) in p {
            if v.is_object() {
                deep_merge(b.entry(k.clone()).or_insert(Value::Null), v);
            } else {
                b.insert(k.clone(), v.clone());
            }
        }
    }
}

pub fn write_shot_result(app: &Shared) {}
