use std::path::PathBuf;
use serde_json::{json, Value};
use webview2_com::*;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use windows::core::{Interface, PCWSTR, PWSTR, BOOL};
use windows::Win32::Foundation::*;
use windows::Win32::System::Com::IStream;
use windows::Win32::UI::WindowsAndMessaging::*;
use crate::{app::*, net, profiles, security, shot, util};

pub const WM_APP_HTTP_PROBE: u32 = WM_APP + 20;
pub const WM_APP_NET_JSON: u32 = WM_APP + 21;

pub struct HttpProbePayload {
    pub tab_id: u64,
    pub orig_url: String,
    pub reachable: bool,
    pub status: Option<u32>,
    pub target: String,
    pub note: String,
}

pub struct NetJsonPayload {
    pub tag: String,
    pub data: Value,
}

pub fn post_net_json(hwnd_v: isize, tag: &str, data: Value) {
    let hwnd = HWND(hwnd_v as *mut _);
    let boxed = Box::new(NetJsonPayload { tag: tag.to_string(), data });
    let ptr = Box::into_raw(boxed) as isize;
    unsafe {
        let _ = PostMessageW(Some(hwnd), WM_APP_NET_JSON, WPARAM(0), LPARAM(ptr));
    }
}

pub fn get_header(headers: &ICoreWebView2HttpResponseHeaders, target: &str) -> Option<String> {
    unsafe {
        let it = headers.GetIterator().ok()?;
        loop {
            let mut has_cur = BOOL(0);
            if it.HasCurrentHeader(&mut has_cur).is_err() || !has_cur.as_bool() {
                break;
            }
            let mut np = PWSTR::null();
            let mut vp = PWSTR::null();
            if it.GetCurrentHeader(&mut np, &mut vp).is_ok() {
                let n = take_pwstr(np);
                let v = take_pwstr(vp);
                if n.eq_ignore_ascii_case(target) {
                    return Some(v);
                }
            }
            let mut has_next = BOOL(0);
            if it.MoveNext(&mut has_next).is_err() {
                break;
            }
        }
    }
    None
}

pub fn sniff_kind_for(url: &str, ct: &str) -> Option<(&'static str, String)> {
    if url.starts_with("https://app.shu.local") || url.starts_with("chrome-extension://") || url.starts_with("data:") || url.starts_with("blob:") || url.starts_with("edge:") {
        return None;
    }
    let ctl = ct.to_lowercase();
    if ctl.contains("text/html") || ctl.contains("javascript") || ctl.contains("json") {
        return None;
    }
    let path = url.split('?').next().unwrap_or(url).to_lowercase();
    let ext = path.rsplit('.').next().unwrap_or("");
    if ctl.contains("mpegurl") || ext == "m3u8" {
        return Some(("m3u8 直播/点播流", if ct.is_empty() { "application/vnd.apple.mpegurl".into() } else { ct.to_string() }));
    }
    if ctl.contains("dash+xml") || ext == "mpd" {
        return Some(("DASH 视频流", ct.to_string()));
    }
    if ctl.contains("video/") || ext == "mp4" || ext == "webm" || ext == "flv" || ext == "mov" {
        return Some(("视频", if ct.is_empty() { "video/mp4".into() } else { ct.to_string() }));
    }
    if (ext == "ts" || ext == "m4s") && (ctl.contains("mp2t") || ctl.contains("video") || ctl.contains("octet-stream") || ctl.is_empty()) {
        return Some(("视频分片", ct.to_string()));
    }
    if ctl.contains("audio/") || ext == "mp3" || ext == "m4a" || ext == "aac" || ext == "ogg" || ext == "wav" {
        return Some(("音频", if ct.is_empty() { "audio/mpeg".into() } else { ct.to_string() }));
    }
    None
}

fn push_sniff_to_webview(wv: &ICoreWebView2, tab: &Tab) {
    if !wv_source(wv).starts_with(ERROR_URL_BASE) {
        return;
    }
}

pub fn attach_tab_events(app: &Shared, tab_id: u64, ctrl: &ICoreWebView2Controller, wv: &ICoreWebView2) {
    unsafe {
        let mut token: i64 = 0;

        // 导航开始
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut pu = PWSTR::null();
                let mut u = String::new();
                if args.Uri(&mut pu).is_ok() {
                    u = take_pwstr(pu);
                }
                let (do_block, reason) = with_app(&weak, |b| {
                    if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                        t.requested_url = u.clone();
                        t.loading = true;
                        // 跳转内部 error.html 也是一次 NavigationStarting，不能清掉刚探测成功的 http_ok
                        if !u.starts_with(ERROR_URL_BASE) && !u.contains("/error.html") {
                            t.http_ok = false;
                        }
                    }
                    if b.settings.security.enabled && b.settings.security.phishing_block && u.starts_with("http") {
                        if b.allow_once_nav.get(&tab_id).map(|a| a == &u).unwrap_or(false) {
                            b.allow_once_nav.remove(&tab_id);
                            return (false, String::new());
                        }
                        let (lvl, r) = security::phishing_check(&u);
                        if lvl == 2 {
                            return (true, r);
                        }
                    }
                    (false, String::new())
                });
                if do_block {
                    args.SetCancel(true)?;
                    let udata = read_app(&weak, |b| b.user_data.clone());
                    security::append_audit(&udata, "phishing", &u, "block", &reason);
                    with_app(&weak, |b| record_event(b, &format!("security:phishing_block:{}", u)));
                    let w_opt = read_app(&weak, |b| b.tabs.iter().find(|t| t.id == tab_id).and_then(|t| t.wv.clone()));
                    if let Some(w) = w_opt {
                        let ep = error_page_url(&u, -9, &format!("安全防护拦截：疑似钓鱼网站（{}）", reason), "SECURITY_PHISHING");
                        let epw = util::to_wide(&ep);
                        let _ = w.Navigate(PCWSTR(epw.as_ptr()));
                    }
                }
                push_shell_state(&weak);
                Ok(())
            })),
            &mut token,
        );

        // 导航完成
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut ok_b = BOOL(0);
                let _ = args.IsSuccess(&mut ok_b);
                let mut werr = COREWEBVIEW2_WEB_ERROR_STATUS(0);
                let _ = args.WebErrorStatus(&mut werr);
                let sender_wv = sender.clone().unwrap_or_else(|| read_app(&weak, |b| b.tabs.iter().find(|t| t.id == tab_id).and_then(|t| t.wv.clone())).unwrap());
                let cur_url = wv_source(&sender_wv);

                let mut title = String::new();
                unsafe {
                    let mut tp = PWSTR::null();
                    if sender_wv.DocumentTitle(&mut tp).is_ok() {
                        title = take_pwstr(tp);
                    }
                }

                let (night, core, in_read) = read_app(&weak, |b| {
                    (b.night, b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.core.clone()).unwrap_or_else(|| "speed".into()), b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.reading_mode).unwrap_or(false))
                });

                if ok_b.as_bool() && cur_url.starts_with(ERROR_URL_BASE) {
                    with_app(&weak, |b| {
                        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                            t.loading = false;
                        }
                    });
                    push_shell_state(&weak);
                } else if ok_b.as_bool() {
                    with_app(&weak, |b| {
                        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                            t.url = cur_url.clone();
                            if !title.is_empty() {
                                t.title = title.clone();
                            }
                            t.loading = false;
                            t.error_reason.clear();
                            t.http_ok = false;
                        }
                        b.push_history(&title, &cur_url);
                        record_event(b, &format!("nav:ok:{}", cur_url));
                    });
                    if !cur_url.starts_with("https://app.shu.local") {
                        apply_night_to_wv(&sender_wv, night);
                        if core == "read" || in_read {
                            if !in_read {
                                with_app(&weak, |b| {
                                    if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) { t.reading_mode = true; }
                                });
                            }
                            wv_exec(&sender_wv, &crate::scripts::reader_mode_apply_js());
                        }
                        // 广告元素隐藏样式
                        let host = util::host_of(&cur_url);
                        let css = with_app(&weak, |b| {
                            let s = b.adblock.cosmetic_script_for(&host);
                            b.adblock.cosmetic_script_for(&host);
                            s
                        });
                        if !css.is_empty() {
                            wv_exec(&sender_wv, &format!("(function(){{var s=document.createElement('style');s.textContent={};document.head.appendChild(s);}})();", css));
                        }
                    }
                } else {
                    let status_i32 = werr.0;
                    let canceled = werr == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED; // OPERATION_CANCELED 不报错页
                    let is_error_page = cur_url.starts_with(ERROR_URL_BASE);
                    if !canceled && !is_error_page {
                        // 若上一次导航是跳转到错误页被取消，也忽略
                        let (reason, code_name) = error_reason_info(status_i32);
                        let orig_url = with_app(&weak, |b| {
                            let u = if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                                let u = if t.requested_url.starts_with("http") { t.requested_url.clone() } else { cur_url.clone() };
                                t.url = cur_url.clone();
                                t.error_reason = reason.to_string();
                                t.error_code = code_name.to_string();
                                t.loading = false;
                                t.http_ok = false;
                                u
                            } else {
                                cur_url.clone()
                            };
                            record_event(b, &format!("nav:fail:{}:{}", code_name, cur_url));
                            u
                        });
                        let ep = error_page_url(&orig_url, status_i32, reason, code_name);
                        let epw = util::to_wide(&ep);
                        unsafe { let _ = sender_wv.Navigate(PCWSTR(epw.as_ptr())); }

                        // https 失败 -> 后台探测 http 是否可达
                        if orig_url.starts_with("https://") {
                            let hwnd_v = read_app(&weak, |b| b.hwnd.0 as isize);
                            let probe_target = orig_url.clone();
                            std::thread::spawn(move || {
                                let (ok, st, target_or_note) = net::probe_http_fallback(&probe_target, 2200);
                                let (target, note) = if ok {
                                    (target_or_note.clone(), format!("该站点 https 打不开，但 http 能打开（HTTP {}）。http 不加密，请勿在 http 页面登录或付款。", st.unwrap_or(200)))
                                } else {
                                    (target_or_note.clone(), target_or_note.clone())
                                };
                                let boxed = Box::new(HttpProbePayload {
                                    tab_id,
                                    orig_url: probe_target,
                                    reachable: ok,
                                    status: st,
                                    target,
                                    note,
                                });
                                unsafe {
                                    let _ = PostMessageW(Some(HWND(hwnd_v as *mut _)), WM_APP_HTTP_PROBE, WPARAM(0), LPARAM(Box::into_raw(boxed) as isize));
                                }
                            });
                        }
                    }
                }
                push_shell_state(&weak);
                Ok(())
            })),
            &mut token,
        );

        // 标题变化
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |s, _| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let mut title = String::new();
                if let Some(s) = s {
                    let mut tp = PWSTR::null();
                    if s.DocumentTitle(&mut tp).is_ok() { title = take_pwstr(tp); }
                }
                with_app(&weak, |b| {
                    if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                        if !title.is_empty() { t.title = title.clone(); }
                    }
                });
                push_shell_state(&weak);
                Ok(())
            })),
            &mut token,
        );

        // URL 同源变化同步
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |s, _| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                if let Some(s) = s {
                    let u = wv_source(&s);
                    with_app(&weak, |b| {
                        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                            if !u.starts_with(ERROR_URL_BASE) { t.url = u; }
                        }
                    });
                    push_shell_state(&weak);
                }
                Ok(())
            })),
            &mut token,
        );

        // 网络请求：广告拦截 + 嗅探 URL 特征
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let Ok(req) = args.Request() else { return Ok(()); };
                let mut pu = PWSTR::null();
                let mut u = String::new();
                if req.Uri(&mut pu).is_ok() { u = take_pwstr(pu); }

                let blocked = with_app(&weak, |b| {
                    if b.adblock.is_blocked(&u) {
                        b.adblock.note_blocked(tab_id);
                        true
                    } else { false }
                });
                if blocked {
                    let env_opt = read_app(&weak, |b| {
                        let core = b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.core.clone()).unwrap_or_default();
                        b.tabs.iter().find(|t| t.id == tab_id && t.incognito).map(|_| "incognito".to_string());
                        let _ = core;
                        b.envs.get(&b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.core_env_key()).unwrap_or_default()).cloned()
                    });
                    if let Some(env) = env_opt {
                        let empty: Option<&IStream> = None;
                        let rh = util::to_wide("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n");
                        let reason = util::to_wide("Blocked by Shu AdBlock");
                        if let Ok(resp) = env.CreateWebResourceResponse(empty, 403, PCWSTR(reason.as_ptr()), PCWSTR(rh.as_ptr())) {
                            let _ = args.SetResponse(&resp);
                        }
                    }
                }
                // 嗅探：请求 URL 直接带媒体扩展名
                let sniff_on = read_app(&weak, |b| b.settings.sniffer);
                if sniff_on && !blocked {
                    if let Some((kind, ct)) = sniff_kind_for(&u, "") {
                        add_sniff_item(&weak, tab_id, &u, kind, &ct);
                    }
                }
                Ok(())
            })),
            &mut token,
        );

        // 网络响应：按 Content-Type 嗅探视频/音频
        let weak = std::rc::Rc::downgrade(app);
        if let Ok(wv2) = wv.cast::<ICoreWebView2_2>() {
            let _ = wv2.add_WebResourceResponseReceived(
                &WebResourceResponseReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(weak) = weak.upgrade() else { return Ok(()); };
                    let Some(args) = args else { return Ok(()); };
                    if !read_app(&weak, |b| b.settings.sniffer) {
                        return Ok(());
                    }
                    let Ok(req) = args.Request() else { return Ok(()); };
                    let Ok(resp) = args.Response() else { return Ok(()); };
                    let mut pu = PWSTR::null();
                    let mut u = String::new();
                    if req.Uri(&mut pu).is_ok() { u = take_pwstr(pu); }
                    let mut ct = String::new();
                    if let Ok(hs) = resp.Headers() {
                        if let Some(v) = get_header(&hs, "Content-Type") { ct = v; }
                    }
                    if let Some((kind, ct2)) = sniff_kind_for(&u, &ct) {
                        add_sniff_item(&weak, tab_id, &u, kind, &ct2);
                    }
                    Ok(())
                })),
                &mut token,
            );
        }

        // 下载接管
        let weak = std::rc::Rc::downgrade(app);
        if let Ok(wv4) = wv.cast::<ICoreWebView2_4>() {
            let _ = wv4.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                    let Some(weak) = weak.upgrade() else { return Ok(()); };
                    let Some(args) = args else { return Ok(()); };
                    let Ok(op) = args.DownloadOperation() else { return Ok(()); };
                    let mut ou = PWSTR::null();
                    let uri = if op.Uri(&mut ou).is_ok() { take_pwstr(ou) } else { String::new() };
                    let name = download_suggested_name(&op, &uri);
                    let dir = PathBuf::from(read_app(&weak, |b| b.settings.download_dir.clone()));
                    let dest = util::unique_path(&dir, &name);
                    let path_s = dest.to_string_lossy().to_string();

                    let guard_warn = read_app(&weak, |b| b.settings.security.download_guard);
                    let lower = name.to_lowercase();
                    let risky = lower.ends_with(".scr") || lower.ends_with(".vbs") || lower.ends_with(".ps1") || lower.ends_with(".bat") || (lower.contains(".pdf.") && lower.ends_with(".exe"));
                    if guard_warn && risky {
                        args.SetCancel(true)?;
                        args.SetHandled(true)?;
                        let udata = read_app(&weak, |b| b.user_data.clone());
                        security::append_audit(&udata, "download_guard", &uri, "block", &format!("拦截可疑可执行下载 {}", name));
                        with_app(&weak, |b| {
                            record_event(b, &format!("security:download_block:{}", name));
                            b.push_event("toast", json!({"text": format!("安全拦截了高风险下载：{}", name)}));
                        });
                        return Ok(());
                    }

                    let pw = util::to_wide(&path_s);
                    args.SetResultFilePath(PCWSTR(pw.as_ptr()))?;
                    args.SetHandled(true)?;

                    let dl_id = util::next_seq() ^ util::now_ms();
                    with_app(&weak, |b| {
                        b.downloads.push(DownloadItem {
                            id: dl_id,
                            url: uri.clone(),
                            filename: name.clone(),
                            path: path_s.clone(),
                            total: 0,
                            received: 0,
                            state: "in_progress".into(),
                            op: Some(op.clone()),
                        });
                        if b.downloads.len() > 150 {
                            b.downloads.remove(0);
                        }
                        record_event(b, &format!("download:start:{}", name));
                        b.dock_mode = "downloads".into();
                    });

                    // 进度与状态事件：闭包只持 Weak<AppInner>，避免循环引用
                    let wk1 = std::rc::Rc::downgrade(&weak);
                    let op1 = op.clone();
                    let _ = op.add_BytesReceivedChanged(
                        &BytesReceivedChangedEventHandler::create(Box::new(move |_, _| {
                            if let Some(app_r) = wk1.upgrade() {
                                update_download_from_op(&app_r, dl_id, &op1);
                            }
                            Ok(())
                        })),
                        &mut token,
                    );
                    let wk2 = std::rc::Rc::downgrade(&weak);
                    let op2 = op.clone();
                    let _ = op.add_StateChanged(
                        &StateChangedEventHandler::create(Box::new(move |_, _| {
                            if let Some(app_r) = wk2.upgrade() {
                                update_download_from_op(&app_r, dl_id, &op2);
                            }
                            Ok(())
                        })),
                        &mut token,
                    );
                    push_shell_state(&weak);
                    Ok(())
                })),
                &mut token,
            );
        }

        // 外部新窗口请求 -> 转为壳内新标签，绝不产生不可控独立窗口
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                args.SetHandled(true)?;
                let mut pu = PWSTR::null();
                let mut u = String::new();
                if args.Uri(&mut pu).is_ok() { u = take_pwstr(pu); }
                if u.starts_with("http") || u.starts_with("file:") {
                    let inc = read_app(&weak, |b| b.tabs.iter().find(|t| t.id == tab_id).map(|t| t.incognito).unwrap_or(false));
                    create_tab(&weak, &u, None, inc, true);
                }
                Ok(())
            })),
            &mut token,
        );

        // 页面调用 window.close() -> 走标签关闭逻辑
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                if let Some(weak) = weak.upgrade() {
                    close_tab_safe(&weak, tab_id);
                }
                Ok(())
            })),
            &mut token,
        );

        // 权限请求：按行业默认拒绝（可在设置改为允许或按域名白名单）
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut pu = PWSTR::null();
                let mut u = String::new();
                if args.Uri(&mut pu).is_ok() { u = take_pwstr(pu); }
                let host = util::host_of(&u);
                let decision = read_app(&weak, |b| {
                    if b.settings.security.permission_allow.iter().any(|h| util::domain_matches(&host, h)) {
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW
                    } else if b.settings.security.permission_default == "allow" {
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW
                    } else {
                        COREWEBVIEW2_PERMISSION_STATE_DENY
                    }
                });
                args.SetState(decision)?;
                if decision == COREWEBVIEW2_PERMISSION_STATE_DENY {
                    let udata = read_app(&weak, |b| b.user_data.clone());
                    security::append_audit(&udata, "permission", &u, "deny", "按默认策略拒绝网站权限申请");
                    with_app(&weak, |b| record_event(b, &format!("security:permission_deny:{}", host)));
                }
                Ok(())
            })),
            &mut token,
        );

        // 证书错误：默认 CANCEL（绝不静默放行证书异常）；用户手动加白域名例外
        let weak = std::rc::Rc::downgrade(app);
        if let Ok(wv14) = wv.cast::<ICoreWebView2_14>() { let _ = wv14.add_ServerCertificateErrorDetected(
            &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut pu = PWSTR::null();
                let mut u = String::new();
                if args.RequestUri(&mut pu).is_ok() { u = take_pwstr(pu); }
                let host = util::host_of(&u);
                let allowed = read_app(&weak, |b| b.settings.security.cert_allow.iter().any(|h| util::domain_matches(&host, h)));
                if allowed {
                    args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW)?;
                } else {
                    args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)?;
                }
                let udata = read_app(&weak, |b| b.user_data.clone());
                security::append_audit(&udata, "cert", &u, if allowed { "allowlist" } else { "deny" }, "证书校验未通过");
                with_app(&weak, |b| record_event(b, &format!("security:cert_error:{}", u)));
                Ok(())
            })),
            &mut token,
        ); }

        // 网页视频原生全屏：铺满整个窗口并隐藏壳层
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |s, _| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                if let Some(s) = s {
                    let mut fs = BOOL(0);
                    let _ = s.ContainsFullScreenElement(&mut fs);
                    with_app(&weak, |b| {
                        b.fullscreen_video = fs.as_bool();
                        layout_webviews_inner(b);
                        b.push_event("videoFullscreen", json!({"on": fs.as_bool()}));
                    });
                }
                Ok(())
            })),
            &mut token,
        );

        // 声音播放 / 静音状态
        let weak = std::rc::Rc::downgrade(app);
        if let Ok(wv8) = wv.cast::<ICoreWebView2_8>() {
            let weak_m = weak.clone();
            let _ = wv8.add_IsDocumentPlayingAudioChanged(
                &IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(weak) = weak.upgrade() {
                        if let Some(s) = s {
                            let mut playing = BOOL(0);
                            if let Ok(s8) = s.cast::<ICoreWebView2_8>() { let _ = s8.IsDocumentPlayingAudio(&mut playing); }
                            with_app(&weak, |b| if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) { t.playing_audio = playing.as_bool(); });
                            push_shell_state(&weak);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            );
            let _ = wv8.add_IsMutedChanged(
                &IsMutedChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(weak) = weak_m.upgrade() {
                        if let Some(s) = s {
                            let mut m = BOOL(0);
                            if let Ok(s8) = s.cast::<ICoreWebView2_8>() { let _ = s8.IsMuted(&mut m); }
                            with_app(&weak, |b| {
                                if !b.hidden_to_tray {
                                    if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) { t.user_muted = m.as_bool(); }
                                }
                            });
                            push_shell_state(&weak);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            );
        }

        // 快捷键：在 WebView 吞键之前处理主流浏览器快捷键
        let weak = std::rc::Rc::downgrade(app);
        let _ = ctrl.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                if crate::win32ui::handle_accelerator(&weak, &args) {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        );

        // 渲染进程崩溃 -> 自动恢复页面（前提是该 Tab 的当前 WebView 仍是出事的这个）
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |s, _| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let is_current = with_app(&weak, |b| {
                    if b.exiting { return false; }
                    if let (Some(t), Some(s)) = (b.tabs.iter().find(|t| t.id == tab_id), s.as_ref()) {
                        if let Some(cur_wv) = &t.wv {
                            return Interface::as_raw(cur_wv) == Interface::as_raw(s);
                        }
                    }
                    false
                });
                if is_current {
                    let (url, core, env_key) = read_app(&weak, |b| {
                        b.tabs.iter().find(|t| t.id == tab_id).map(|t| (t.url.clone(), t.core.clone(), t.core_env_key())).unwrap_or_default()
                    });
                    let _ = core;
                    with_app(&weak, |b| record_event(b, &format!("process_failed_recover:{}", url)));
                    let weak_env = weak.clone();
                    let weak_cb = weak.clone();
                    ensure_profile_env(&weak_env, &env_key, move |env| {
                        create_tab_webview_on_env(&weak_cb, tab_id, env.clone(), &url);
                    });
                }
                Ok(())
            })),
            &mut token,
        );

        // 页面发来的消息：手势 / 截图选区 / 起始页与报错页交互
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |s, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut pj = PWSTR::null();
                let j = if args.WebMessageAsJson(&mut pj).is_ok() { take_pwstr(pj) } else { String::new() };
                let Ok(v) = serde_json::from_str::<Value>(&j) else { return Ok(()); };
                handle_tab_message(&weak, tab_id, s, &v);
                Ok(())
            })),
            &mut token,
        );
    }
}

fn update_download_from_op(app: &Shared, dl_id: u64, op: &ICoreWebView2DownloadOperation) {
    unsafe {
        let mut total: i64 = 0;
        let mut rec: i64 = 0;
        let mut state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
        let _ = op.TotalBytesToReceive(&mut total);
        let _ = op.BytesReceived(&mut rec);
        let _ = op.State(&mut state);
        let s_str = if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
            "completed"
        } else if state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
            "interrupted"
        } else {
            // 检查是否被暂停
            let mut can_resume = BOOL(0);
            let _ = op.CanResume(&mut can_resume);
            if can_resume.as_bool() { "paused" } else { "in_progress" }
        }
        .to_string();
        let done = state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED;
        let fname = app.borrow().downloads.iter().find(|d| d.id == dl_id).map(|d| d.filename.clone()).unwrap_or_default();
        with_app(app, |b| {
            if let Some(d) = b.downloads.iter_mut().find(|d| d.id == dl_id) {
                d.total = total;
                d.received = rec;
                d.state = s_str.clone();
            }
            if done {
                record_event(b, &format!("download:done:{}", fname));
            }
        });
        push_shell_state(app);
    }
}

fn add_sniff_item(app: &Shared, tab_id: u64, url: &str, kind: &str, ct: &str) {
    let added = with_app(app, |b| {
        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
            if t.sniffed.iter().any(|s| s.url == url) {
                return false;
            }
            t.sniffed.push(SniffItem { url: url.to_string(), kind: kind.to_string(), content_type: ct.to_string(), ts: util::now_ms() });
            if t.sniffed.len() > 200 {
                t.sniffed.remove(0);
            }
            true
        } else {
            false
        }
    });
    if added {
        with_app(app, |b| record_event(b, &format!("sniff:{}", url)));
        push_shell_state(app);
    }
}

fn handle_tab_message(app: &Shared, tab_id: u64, sender: Option<ICoreWebView2>, v: &Value) {
    if v.get("channel").and_then(|c| c.as_str()) == Some("shu") {
        let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        match ty {
            "gesture" => {
                let seq = v.get("seq").and_then(|x| x.as_str()).unwrap_or("").to_string();
                crate::win32ui::perform_gesture(app, &seq);
            }
            "shotArea" => {
                if let Some(r) = v.get("rect") {
                    let x = r["x"].as_f64().unwrap_or(0.0);
                    let y = r["y"].as_f64().unwrap_or(0.0);
                    let w = r["w"].as_f64().unwrap_or(0.0);
                    let h = r["h"].as_f64().unwrap_or(0.0);
                    if w >= 8.0 && h >= 8.0 {
                        cdp_capture_tab(app, tab_id, x, y, w, h, "area");
                    }
                }
            }
            "longShotRange" => {
                let top = v["top"].as_f64().unwrap_or(0.0);
                let bottom = v["bottom"].as_f64().unwrap_or(0.0);
                capture_long_with_metrics(app, tab_id, top, bottom);
            }
            _ => {}
        }
        return;
    }

    if v.get("channel").and_then(|c| c.as_str()) == Some("shuPage") {
        let cmd = v.get("cmd").and_then(|c| c.as_str()).unwrap_or("");
        match cmd {
            "switchCore" => {
                let core = v.get("core").and_then(|x| x.as_str()).unwrap_or("speed").to_string();
                switch_tab_core(app, tab_id, &core, false);
            }
            "setTheme" => {
                let preset = v.get("preset").and_then(|x| x.as_str()).map(|s| s.to_string());
                let mode = v.get("mode").and_then(|x| x.as_str()).map(|s| s.to_string());
                apply_theme(app, preset.as_deref(), mode.as_deref());
            }
            "useHttp" => {
                let target = v.get("target").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if target.starts_with("http://") {
                    with_app(app, |b| {
                        b.allow_once_nav.insert(tab_id, target.clone());
                        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) {
                            t.requested_url = target.clone();
                            t.http_ok = false;
                        }
                    });
                    navigate_tab(app, tab_id, &target);
                }
            }
            "retryUrl" => {
                let target = v.get("url").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if !target.is_empty() {
                    with_app(app, |b| {
                        b.allow_once_nav.insert(tab_id, target.clone());
                        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == tab_id) { t.requested_url = target.clone(); }
                    });
                    navigate_tab(app, tab_id, &target);
                }
            }
            "openUrl" => {
                let target = v.get("url").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if target.starts_with("http") {
                    let core = v.get("core").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
                    create_tab(app, &target, core.as_deref(), false, true);
                }
            }
            "navGetState" => {
                push_nav_state_all(app);
            }
            "navSetLayout" => {
                let lay = v.get("layout").and_then(|x| x.as_str()).unwrap_or("");
                if matches!(lay, "hot" | "url_search" | "only_search" | "only_url" | "blank") {
                    with_app(app, |b| { b.settings.nav_layout = lay.to_string(); b.save_settings(); });
                    push_nav_state_all(app);
                }
            }
            "navSetEngine" => {
                let en = v.get("engine").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if en.starts_with("https://") && en.len() < 120 && !en.contains('"') && !en.contains('\'') {
                    with_app(app, |b| { b.settings.nav_search_engine = en; b.save_settings(); });
                    push_nav_state_all(app);
                }
            }
            "navSetTiles" => {
                if let Some(arr) = v.get("tiles").and_then(|x| x.as_array()) {
                    let clean_color = |s: &str, def: &str| -> String {
                        let ok = !s.is_empty() && s.len() <= 16 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '#');
                        if ok { s.to_string() } else { def.to_string() }
                    };
                    let mut out: Vec<crate::settings::NavTile> = Vec::new();
                    for it in arr.iter().take(80) {
                        let title = it.get("title").and_then(|x| x.as_str()).unwrap_or("").trim().chars().take(24).collect::<String>();
                        let url = it.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().chars().take(500).collect::<String>();
                        if title.is_empty() || (!url.starts_with("http://") && !url.starts_with("https://")) { continue; }
                        let bg = clean_color(it.get("bg").and_then(|x| x.as_str()).unwrap_or(""), "#2f80ed");
                        let fg = clean_color(it.get("fg").and_then(|x| x.as_str()).unwrap_or(""), "#ffffff");
                        let logo = it.get("logo").and_then(|x| x.as_str()).unwrap_or("").trim().chars().take(16).collect::<String>();
                        out.push(crate::settings::NavTile { title, url, bg, fg, logo });
                    }
                    with_app(app, |b| { b.settings.nav_tiles = out; b.save_settings(); });
                    push_nav_state_all(app);
                }
            }
            "navResetTiles" => {
                with_app(app, |b| { b.settings.nav_tiles = crate::settings::default_nav_tiles(); b.save_settings(); });
                push_nav_state_all(app);
            }
            "navSearch" => {
                let target = v.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                if target.starts_with("http://") || target.starts_with("https://") {
                    navigate_tab(app, tab_id, &target);
                }
            }
            "navSearchText" => {
                let text = v.get("text").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                let en_in = v.get("engine").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if !text.is_empty() {
                    let prefix = if en_in.starts_with("https://") && en_in.len() < 120 && !en_in.contains('"') { en_in } else { read_app(app, |b| b.settings.search_engine.clone()) };
                    let is_direct = text.starts_with("http://") || text.starts_with("https://") || (!text.contains(' ') && text.contains('.'));
                    let url = if text.starts_with("http://") || text.starts_with("https://") {
                        text.clone()
                    } else if is_direct {
                        format!("https://{}", text)
                    } else {
                        format!("{}{}", prefix, percent_encode_query(&text))
                    };
                    navigate_tab(app, tab_id, &url);
                }
            }
            "navUseClassic" => {
                let (c, pr, nt) = read_app(app, |b| (b.settings.default_core.clone(), b.settings.branding.ui_preset.clone(), b.night));
                navigate_tab(app, tab_id, &start_page_url(&c, &pr, nt));
            }
            "charityNearby" => {
                let (geo_url, city, source_url, hwnd, uid) = read_app(app, |b| {
                    (b.settings.charity.geo_url.clone(), b.settings.charity.city.clone(), b.settings.charity.source_url.clone(), b.hwnd, b.user_data.clone())
                });
                let _ = uid;
                let hwnd_v = hwnd.0 as isize;
                std::thread::spawn(move || {
                    fetch_charity_data(geo_url, city, source_url, HWND(hwnd_v as *mut _));
                });
            }
            _ => {}
        }
    }
}

pub fn fetch_charity_data(geo_url: String, manual_city: String, source_url: String, hwnd: HWND) {
    let mut ip_info = json!({"ok": false});
    let mut city = manual_city.clone();
    let try_geo = |url: &str| -> Option<Value> {
        if url.trim().is_empty() { return None; }
        let resp = net::http_get(url, 5000).ok()?;
        let v: Value = serde_json::from_slice(&resp.body).ok()?;
        let success_flag = v.get("success").and_then(|b| b.as_bool());
        if success_flag == Some(false) { return None; }
        let ip = v["query"].as_str().or_else(|| v["ip"].as_str()).unwrap_or("").to_string();
        let c = v["city"].as_str().or_else(|| v["cityName"].as_str()).unwrap_or("").to_string();
        let reg = v["regionName"].as_str().or_else(|| v["region"].as_str()).unwrap_or("").to_string();
        let country = v["country"].as_str().unwrap_or("").to_string();
        if c.is_empty() { return None; }
        Some(json!({"ok": true, "ip": ip, "city": c, "region": reg, "country": country}))
    };
    if !geo_url.trim().is_empty() {
        if let Some(g) = try_geo(&geo_url) {
            if manual_city.trim().is_empty() { city = g["city"].as_str().unwrap_or("").to_string(); }
            ip_info = g;
        } else if let Some(g) = try_geo("https://ipwho.is/") {
            // 备用归属地源同步
            if manual_city.trim().is_empty() { city = g["city"].as_str().unwrap_or("").to_string(); }
            ip_info = g;
        }
    }

    let mut feed_status = String::new();
    let mut items: Vec<Value> = Vec::new();
    if !source_url.trim().is_empty() {
        match net::http_get(&source_url, 10000) {
            Ok(r) if r.status == 200 => {
                if let Ok(v) = serde_json::from_slice::<Value>(&r.body) {
                    let arr = if v.is_array() { v.as_array().cloned() } else { v["items"].as_array().cloned() };
                    if let Some(list) = arr {
                        for it in list {
                            // 数据格式约定：{name, info, city, place, date, url}
                            let icity = it["city"].as_str().unwrap_or("").to_string();
                            let near = city.is_empty() || icity.is_empty() || city.contains(&icity) || icity.contains(&city);
                            if near {
                                items.push(it.clone());
                            }
                        }
                        feed_status = format!("已从用户配置的授权数据源获取 {} 条（筛选城市：{}）", items.len(), if city.is_empty() { "全部" } else { &city });
                    } else {
                        feed_status = "授权数据源已返回，但未找到 items 数组（约定字段 items/name/info/city/url）".into();
                    }
                } else {
                    feed_status = "授权数据源返回的内容不是有效 JSON".into();
                }
            }
            Ok(r) => { feed_status = format!("授权数据源返回 HTTP {}", r.status); }
            Err(e) => { feed_status = format!("授权数据源请求失败：{}", e); }
        }
    } else {
        feed_status = "公安部「团圆」与宝贝回家均未对外开放免密 JSON 接口（且有反爬人机验证），本浏览器不爬取、不编造走失儿童信息。可点右侧直达官方站点查看，或在设置中填入合规 JSON 数据源。".into();
    }

    let out = json!({
        "ip": ip_info,
        "city": city,
        "items": items,
        "status": feed_status,
        "geoFailed": !ip_info["ok"].as_bool().unwrap_or(false),
    });
    post_net_json(hwnd.0 as isize, "charityData", out);
}

/// 主线程收到 HTTP 兜底探测结果
pub fn on_http_probe_result(app: &Shared, lparam: LPARAM) {
    if lparam.0 == 0 { return; }
    let payload = unsafe { Box::from_raw(lparam.0 as *mut HttpProbePayload) };
    let p = *payload;
    with_app(app, |b| {
        if let Some(t) = b.tabs.iter_mut().find(|t| t.id == p.tab_id) {
            t.http_ok = p.reachable;
            t.http_target = p.target.clone();
            t.http_note = p.note.clone();
            record_event(b, &format!("http_probe:{}:{}", p.reachable, p.orig_url));
        }
    });
    // 如果该标签当前就停在对应的 error.html 上，把结果推给页面脚本显示「改用 http 打开」
    let wv_opt = read_app(app, |b| b.tabs.iter().find(|t| t.id == p.tab_id).and_then(|t| t.wv.clone()));
    if let Some(wv) = wv_opt {
        let src = wv_source(&wv);
        if src.starts_with(ERROR_URL_BASE) {
            let js_obj = json!({"ok": p.reachable, "target": p.target, "note": p.note}).to_string();
            wv_exec(&wv, &format!("window.__shuHttpProbeResult && window.__shuHttpProbeResult({});", js_obj));
        }
    }
    push_shell_state(app);
}

/// 主线程收到后台 JSON 结果（公益就近面板、规则订阅、站点体检、扩展下载等）
pub fn on_net_json_result(app: &Shared, lparam: LPARAM) {
    if lparam.0 == 0 { return; }
    let payload = unsafe { Box::from_raw(lparam.0 as *mut NetJsonPayload) };
    match payload.tag.as_str() {
        "charityData" => {
            with_app(app, |b| b.charity_cache = Some(payload.data.clone()));
            let wvs: Vec<ICoreWebView2> = read_app(app, |b| b.tabs.iter().filter_map(|t| t.wv.clone()).collect());
            let s = payload.data.to_string();
            for wv in wvs {
                if wv_source(&wv).starts_with(ERROR_URL_BASE) {
                    wv_exec(&wv, &format!("window.__shuCharityResult && window.__shuCharityResult({});", s));
                }
            }
            read_app(app, |b| b.push_event("charityData", payload.data.clone()));
        }
        _ => {
            crate::rpc::handle_bg_event(app, &payload.tag, &payload.data);
        }
    }
}

pub fn attach_shell_events(app: &Shared, ctrl: &ICoreWebView2Controller, wv: &ICoreWebView2) {
    unsafe {
        let mut token: i64 = 0;
        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(weak) = weak.upgrade() else { return Ok(()); };
                let Some(args) = args else { return Ok(()); };
                let mut pj = PWSTR::null();
                let j = if args.WebMessageAsJson(&mut pj).is_ok() { take_pwstr(pj) } else { String::new() };
                if let Ok(v) = serde_json::from_str::<Value>(&j) {
                    if v.get("__shuViewport").and_then(|x| x.as_bool()).unwrap_or(false) {
                        let dpr = v["dpr"].as_f64().unwrap_or(1.0);
                        let x = (v["x"].as_f64().unwrap_or(0.0) * dpr).round() as i32 + SHELL_MARGIN;
                        let y = (v["y"].as_f64().unwrap_or(0.0) * dpr).round() as i32 + SHELL_MARGIN;
                        let w = (v["w"].as_f64().unwrap_or(800.0) * dpr).round() as i32;
                        let h = (v["h"].as_f64().unwrap_or(600.0) * dpr).round() as i32;
                        with_app(&weak, |b| {
                            b.view_rect = (x, y, w, h);
                            layout_webviews_inner(b);
                        });
                        return Ok(());
                    }
                    crate::rpc::handle_shell_message(&weak, &v);
                }
                Ok(())
            })),
            &mut token,
        );

        let weak = std::rc::Rc::downgrade(app);
        let _ = wv.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                if let Some(weak) = weak.upgrade() {
                    with_app(&weak, |b| b.shell_ready = true);
                    push_shell_state(&weak);
                    // 主动同步一次主题到外壳
                    let (preset, night) = read_app(&weak, |b| (b.settings.branding.ui_preset.clone(), b.night));
                    read_app(&weak, |b| b.push_event("theme", json!({"preset": preset, "night": night})));
                    crate::rpc::refresh_view_rect(&weak);
                }
                Ok(())
            })),
            &mut token,
        );

        let weak = std::rc::Rc::downgrade(app);
        let _ = ctrl.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                if let (Some(weak), Some(args)) = (weak.upgrade(), args) {
                    if crate::win32ui::handle_accelerator(&weak, &args) {
                        args.SetHandled(true)?;
                    }
                }
                Ok(())
            })),
            &mut token,
        );
    }
}

fn percent_encode_query(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}
