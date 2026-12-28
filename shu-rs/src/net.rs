use std::ffi::c_void;
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Networking::WinHttp::*;
use crate::util;

pub struct HttpResponse {
    pub status: u32,
    pub headers_raw: String,
    pub body: Vec<u8>,
    pub final_url: String,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<String> {
        let lower = name.to_lowercase();
        for line in self.headers_raw.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case(&lower) {
                    return Some(v.trim().to_string());
                }
            }
        }
        None
    }
}

struct HandleGuard(*mut c_void);
impl Drop for HandleGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn query_raw_headers(hreq: *mut c_void) -> String {
    unsafe {
        let mut idx: u32 = 0;
        let mut len: u32 = 0;
        let _ = WinHttpQueryHeaders(hreq, WINHTTP_QUERY_RAW_HEADERS_CRLF, PCWSTR::null(), None, &mut len, &mut idx);
        if len == 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize / 2) + 16];
        let mut blen = (buf.len() * 2) as u32;
        idx = 0;
        if WinHttpQueryHeaders(hreq, WINHTTP_QUERY_RAW_HEADERS_CRLF, PCWSTR::null(), Some(buf.as_mut_ptr() as *mut c_void), &mut blen, &mut idx).is_ok() {
            let chars = (blen as usize) / 2;
            return String::from_utf16_lossy(&buf[..chars.min(buf.len())]).replace('\0', "");
        }
        String::new()
    }
}

pub fn http_request(
    method: &str,
    url_str: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: i32,
    ignore_cert: bool,
) -> Result<HttpResponse, String> {
    let u = url::Url::parse(url_str).map_err(|e| format!("URL 无效: {}", e))?;
    let scheme = u.scheme();
    let secure = scheme == "https";
    if scheme != "http" && scheme != "https" {
        return Err(format!("不支持的协议 {}", scheme));
    }
    let host = u.host_str().ok_or("缺少主机名")?.to_string();
    let port = u.port_or_known_default().unwrap_or(if secure { 443 } else { 80 });
    let mut object = u.path().to_string();
    if object.is_empty() {
        object.push('/');
    }
    if let Some(q) = u.query() {
        object.push('?');
        object.push_str(q);
    }

    unsafe {
        let agent = util::to_wide("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ShuBrowser/2.0");
        let hsession = HandleGuard(WinHttpOpen(
            PCWSTR(agent.as_ptr()),
            WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        ));
        if hsession.0.is_null() {
            return Err("WinHttpOpen 失败".into());
        }
        let t = timeout_ms.max(500);
        let _ = WinHttpSetTimeouts(hsession.0, t, t, t, t);

        let hhost = util::to_wide(&host);
        let hconn = HandleGuard(WinHttpConnect(hsession.0, PCWSTR(hhost.as_ptr()), port as u16, 0));
        if hconn.0.is_null() {
            return Err(format!("WinHttpConnect 失败: {}", host));
        }

        let verb = util::to_wide(method);
        let objw = util::to_wide(&object);
        let flags = if secure { WINHTTP_FLAG_SECURE } else { WINHTTP_FLAG_REFRESH };
        let hreq = HandleGuard(WinHttpOpenRequest(
            hconn.0,
            PCWSTR(verb.as_ptr()),
            PCWSTR(objw.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            flags,
        ));
        if hreq.0.is_null() {
            return Err("WinHttpOpenRequest 失败".into());
        }

        if ignore_cert {
            let sflags: u32 = SECURITY_FLAG_IGNORE_CERT_CN_INVALID | SECURITY_FLAG_IGNORE_CERT_DATE_INVALID | SECURITY_FLAG_IGNORE_CERT_WRONG_USAGE;
            let _ = WinHttpSetOption(Some(hreq.0), WINHTTP_OPTION_SECURITY_FLAGS, Some(&sflags.to_ne_bytes()));
        }

        let mut hdr_lines = String::new();
        hdr_lines.push_str("Accept: text/html,application/json,*/*;q=0.8\r\n");
        hdr_lines.push_str("Accept-Language: zh-CN,zh;q=0.9\r\n");
        for (k, v) in extra_headers {
            hdr_lines.push_str(&format!("{}: {}\r\n", k, v));
        }
        let mut hdr_wide = util::to_wide(&hdr_lines);
        while hdr_wide.last() == Some(&0) { hdr_wide.pop(); }
        let body_len = body.map(|b| b.len()).unwrap_or(0) as u32;
        WinHttpSendRequest(
            hreq.0,
            Some(&hdr_wide),
            body.map(|b| b.as_ptr() as *const c_void),
            body_len,
            body_len,
            0,
        )
        .map_err(|e| format!("WinHttpSendRequest 失败: {}", e.message()))?;

        WinHttpReceiveResponse(hreq.0, std::ptr::null_mut())
            .map_err(|e| format!("WinHttpReceiveResponse 失败: {}", e.message()))?;

        let mut status: u32 = 0;
        let mut slen = 4u32;
        let mut idx: u32 = 0;
        let _ = WinHttpQueryHeaders(
            hreq.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as *mut c_void),
            &mut slen,
            &mut idx,
        );
        let headers_raw = query_raw_headers(hreq.0);

        let final_url = url_str.to_string();

        let mut out = Vec::new();
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(hreq.0, &mut avail).is_err() {
                break;
            }
            if avail == 0 {
                break;
            }
            let to_read = avail.min(65536);
            let mut chunk = vec![0u8; to_read as usize];
            let mut read_n: u32 = 0;
            if WinHttpReadData(hreq.0, chunk.as_mut_ptr() as *mut c_void, to_read, &mut read_n).is_err() {
                break;
            }
            if read_n == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..read_n as usize]);
            if out.len() > 32 * 1024 * 1024 {
                return Err("响应超过 32MB 上限，已中止".into());
            }
        }
        Ok(HttpResponse {
            status,
            headers_raw,
            body: out,
            final_url,
        })
    }
}

pub fn http_get(url_str: &str, timeout_ms: i32) -> Result<HttpResponse, String> {
    http_request("GET", url_str, &[], None, timeout_ms, false)
}

/// 探测 https 失败后对应的 http:// 是否可以访问。只返回明确 2xx/3xx 视为可访问。
pub fn probe_http_fallback(https_url: &str, timeout_ms: i32) -> (bool, Option<u32>, String) {
    let Ok(u) = url::Url::parse(https_url) else {
        return (false, None, "URL 解析失败".into());
    };
    if u.scheme() != "https" {
        return (false, None, "非 https 地址".into());
    }
    let host = u.host_str().unwrap_or("").to_string();
    if host == "app.shu.local" || host.is_empty() {
        return (false, None, "内部页面".into());
    }
    // 默认 https 端口 443 时改用 http 默认 80，其它显式端口保留端口尝试（用户自测本地靶站常用）
    let port = u.port();
    let mut http_u = u.clone();
    let _ = http_u.set_scheme("http");
    match port {
        Some(p) if p != 443 => {
            let _ = http_u.set_port(Some(p));
        }
        _ => {
            let _ = http_u.set_port(None);
        }
    }
    let target = http_u.to_string();
    match http_get(&target, timeout_ms) {
        Ok(r) if r.status >= 200 && r.status < 400 => (true, Some(r.status), target),
        Ok(r) => (false, Some(r.status), format!("http 返回了状态码 {}，不算正常可用", r.status)),
        Err(e) => (false, None, format!("http 也无法连通：{}", e)),
    }
}

pub fn download_to_file(
    url_str: &str,
    dest: &Path,
    progress: impl Fn(u64, u64) -> bool,
) -> Result<u64, String> {
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let u = url::Url::parse(url_str).map_err(|e| e.to_string())?;
    let secure = u.scheme() == "https";
    let host = u.host_str().ok_or("缺少主机名")?.to_string();
    let port = u.port_or_known_default().unwrap_or(if secure { 443 } else { 80 });
    let mut object = u.path().to_string();
    if object.is_empty() {
        object.push('/');
    }
    if let Some(q) = u.query() {
        object.push('?');
        object.push_str(q);
    }
    unsafe {
        let agent = util::to_wide("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.6723.191 Safari/537.36");
        let hsession = HandleGuard(WinHttpOpen(PCWSTR(agent.as_ptr()), WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, PCWSTR::null(), PCWSTR::null(), 0));
        if hsession.0.is_null() {
            return Err("WinHttpOpen 失败".into());
        }
        let _ = WinHttpSetTimeouts(hsession.0, 15000, 15000, 20000, 30000);
        let hhost = util::to_wide(&host);
        let hconn = HandleGuard(WinHttpConnect(hsession.0, PCWSTR(hhost.as_ptr()), port as u16, 0));
        let verb = util::to_wide("GET");
        let objw = util::to_wide(&object);
        let hreq = HandleGuard(WinHttpOpenRequest(hconn.0, PCWSTR(verb.as_ptr()), PCWSTR(objw.as_ptr()), PCWSTR::null(), PCWSTR::null(), std::ptr::null(), if secure { WINHTTP_FLAG_SECURE } else { WINHTTP_FLAG_REFRESH }));
        if hreq.0.is_null() {
            return Err("创建下载请求失败".into());
        }
        let mut hdr = util::to_wide("Accept: */*\r\n");
        while hdr.last() == Some(&0) { hdr.pop(); }
        WinHttpSendRequest(hreq.0, Some(&hdr), None, 0, 0, 0).map_err(|e| e.message().to_string())?;
        WinHttpReceiveResponse(hreq.0, std::ptr::null_mut()).map_err(|e| e.message().to_string())?;
        let mut status: u32 = 0;
        let mut slen = 4u32;
        let mut idx = 0u32;
        let _ = WinHttpQueryHeaders(hreq.0, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut status as *mut u32 as *mut c_void), &mut slen, &mut idx);
        if status >= 400 || status == 0 {
            return Err(format!("服务器返回 HTTP {}", status));
        }
        let total = {
            let mut total_len: u32 = 0;
            let mut tl: u32 = 4;
            let mut idx2 = 0u32;
            let _ = WinHttpQueryHeaders(hreq.0, 5u32 | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut total_len as *mut u32 as *mut c_void), &mut tl, &mut idx2);
            total_len as u64
        };
        let tmp = dest.with_extension("part");
        let mut file = std::fs::File::create(&tmp).map_err(|e| format!("无法写入 {}: {}", tmp.display(), e))?;
        let mut written: u64 = 0;
        loop {
            let mut avail = 0u32;
            if WinHttpQueryDataAvailable(hreq.0, &mut avail).is_err() || avail == 0 {
                break;
            }
            let to_read = avail.min(131072);
            let mut buf = vec![0u8; to_read as usize];
            let mut rn = 0u32;
            if WinHttpReadData(hreq.0, buf.as_mut_ptr() as *mut c_void, to_read, &mut rn).is_err() || rn == 0 {
                break;
            }
            std::io::Write::write_all(&mut file, &buf[..rn as usize]).map_err(|e| e.to_string())?;
            written += rn as u64;
            if !progress(written, total) {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err("下载已取消".into());
            }
        }
        drop(file);
        if dest.exists() {
            let _ = std::fs::remove_file(dest);
        }
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        Ok(written)
    }
}
