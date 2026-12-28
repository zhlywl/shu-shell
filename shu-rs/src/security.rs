use serde::Serialize;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use crate::{net, util};

#[derive(Clone, Debug, Serialize)]
pub struct HeaderCheckItem {
    pub name: String,
    pub present: bool,
    pub ok: bool,
    pub detail: String,
    pub advice: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct SecurityReport {
    pub url: String,
    pub final_host: String,
    pub status: u32,
    pub score: u32,
    pub grade: String,
    pub https: bool,
    pub items: Vec<HeaderCheckItem>,
    pub error: String,
}

/// 钓鱼/仿冒启发式检测：返回 (风险等级 0-2, 原因)。2=高危拦截，1=可疑提醒，0=正常。
pub fn phishing_check(url: &str) -> (u8, String) {
    let Ok(u) = url::Url::parse(url) else {
        return (0, String::new());
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return (0, String::new());
    }
    let host = match u.host_str() {
        Some(h) => h.to_lowercase(),
        None => return (0, String::new()),
    };
    if host == "127.0.0.1" || host == "localhost" || host == "::1" || host.ends_with(".local") {
        return (0, String::new());
    }
    let mut reasons = Vec::new();

    if url.contains('@') {
        let before_at = url.split('@').next().unwrap_or("");
        if before_at.contains(':') || before_at.len() < url.len() - 5 {
            // userinfo@ 常被用来伪装真正的目标域
            if u.username() != "" || url.split('@').count() > 1 {
                reasons.push("地址中包含 @ 伪装段，容易混淆真实域名".to_string());
            }
        }
    }
    if host.contains("xn--") {
        reasons.push("域名使用 Punycode 编码（xn--），存在同形字符仿冒风险".to_string());
    }
    let is_ip = host.parse::<std::net::Ipv4Addr>().is_ok() || host.parse::<std::net::Ipv6Addr>().is_ok();
    if is_ip && u.scheme() == "http" {
        if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
            let o = ip.octets();
            let private = o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168);
            if !private {
                reasons.push("公网裸 IP 直连 HTTP（无证书加密、无域名归属）".to_string());
            }
        }
    }

    // 知名品牌关键词出现在非官方域名中 + 高危后缀 / 敏感路径
    let brands = ["alipay", "taobao", "tmall", "weixin", "qq", "icbc", "ccb", "boc", "abc-china", "paypal", "apple", "microsoft", "google", "dhl", "fedex"];
    let official_ok = host.ends_with(".alipay.com") || host.ends_with(".taobao.com") || host.ends_with(".qq.com")
        || host.ends_with(".microsoft.com") || host.ends_with(".apple.com") || host.ends_with(".google.com")
        || host == "alipay.com" || host == "taobao.com" || host == "qq.com" || host == "microsoft.com" || host == "apple.com" || host == "paypal.com" || host.ends_with(".paypal.com");
    let brand_hit = brands.iter().any(|b| host.contains(b));
    let suspicious_tld = [".top", ".xyz", ".click", ".zip", ".loan", ".tk", ".gq", ".ml", ".ga", ".cf", ".icu", ".work", ".buzz", ".live"]
        .iter()
        .any(|t| host.ends_with(t));

    if !official_ok && brand_hit && (suspicious_tld || url.to_lowercase().contains("login") || url.to_lowercase().contains("verify") || url.to_lowercase().contains("signin")) {
        reasons.push("域名含知名品牌字样但非官方域名，并带有登录/验证特征".to_string());
        return (2, reasons.join("；"));
    }
    if suspicious_tld && (url.to_lowercase().contains("login") || url.to_lowercase().contains("verify")) {
        reasons.push("高危后缀域名包含登录/验证路径".to_string());
    }

    let lpath = u.path().to_lowercase();
    if u.scheme() == "http" && (lpath.contains("/bank") || lpath.contains("/pay")) && is_ip {
        reasons.push("HTTP 下访问 IP 上的支付/银行路径".to_string());
    }

    if reasons.is_empty() {
        (0, String::new())
    } else {
        (if reasons.len() >= 1 && (suspicious_tld || host.contains("xn--")) { 2 } else { 1 }, reasons.join("；"))
    }
}

pub fn check_headers_sync(url: &str) -> SecurityReport {
    let https = url.starts_with("https://");
    let host = util::host_of(url);
    match net::http_request("GET", url, &[], None, 12000, false) {
        Ok(resp) => grade_response(url, &host, https, resp.status, &resp.headers_raw),
        Err(e) => SecurityReport {
            url: url.to_string(),
            final_host: host,
            status: 0,
            score: 0,
            grade: "F".into(),
            https,
            items: vec![],
            error: e,
        },
    }
}

pub fn grade_response(url: &str, host: &str, https: bool, status: u32, raw: &str) -> SecurityReport {
    let get_h = |n: &str| -> Option<String> {
        for line in raw.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case(n) {
                    return Some(v.trim().to_string());
                }
            }
        }
        None
    };
    let mut items = Vec::new();
    let mut score: i32 = 30; // 基础分（能连通）

    if https {
        score += 25;
        items.push(HeaderCheckItem {
            name: "HTTPS 加密传输".into(),
            present: true,
            ok: true,
            detail: "已使用 TLS 加密通道".into(),
            advice: String::new(),
        });
    } else {
        items.push(HeaderCheckItem {
            name: "HTTPS 加密传输".into(),
            present: false,
            ok: false,
            detail: "当前为明文 HTTP，容易被窃听或篡改".into(),
            advice: "优先使用 https:// 打开，不要在 HTTP 页面输入密码或支付".into(),
        });
    }

    let hsts = get_h("strict-transport-security");
    if let Some(v) = &hsts {
        if v.to_lowercase().contains("max-age") && !v.contains("max-age=0") {
            score += 15;
            items.push(HeaderCheckItem { name: "HSTS 强制 HTTPS".into(), present: true, ok: true, detail: v.clone(), advice: String::new() });
        } else {
            items.push(HeaderCheckItem { name: "HSTS 强制 HTTPS".into(), present: true, ok: false, detail: v.clone(), advice: "检查 max-age 是否大于 0".into() });
        }
    } else {
        items.push(HeaderCheckItem { name: "HSTS 强制 HTTPS".into(), present: false, ok: false, detail: "未返回 Strict-Transport-Security".into(), advice: "建议站点配置 Strict-Transport-Security: max-age=31536000".into() });
    }

    let csp = get_h("content-security-policy");
    if let Some(v) = &csp {
        let has_default_or_script = v.to_lowercase().contains("default-src") || v.to_lowercase().contains("script-src");
        score += if has_default_or_script { 15 } else { 6 };
        items.push(HeaderCheckItem { name: "CSP 内容安全策略".into(), present: true, ok: has_default_or_script, detail: v.chars().take(120).collect(), advice: if has_default_or_script { String::new() } else { "建议配置 default-src 限制脚本来源".into() } });
    } else {
        items.push(HeaderCheckItem { name: "CSP 内容安全策略".into(), present: false, ok: false, detail: "未返回 Content-Security-Policy".into(), advice: "配置 CSP 可显著降低 XSS 注入风险".into() });
    }

    let xcto = get_h("x-content-type-options");
    if xcto.as_deref().unwrap_or("").to_lowercase().contains("nosniff") {
        score += 10;
        items.push(HeaderCheckItem { name: "MIME 嗅探防护".into(), present: true, ok: true, detail: "X-Content-Type-Options: nosniff".into(), advice: String::new() });
    } else {
        items.push(HeaderCheckItem { name: "MIME 嗅探防护".into(), present: xcto.is_some(), ok: false, detail: xcto.unwrap_or_else(|| "未配置 nosniff".into()), advice: "建议返回 X-Content-Type-Options: nosniff".into() });
    }

    let xfo = get_h("x-frame-options");
    let has_frame_anc = csp.as_deref().unwrap_or("").to_lowercase().contains("frame-ancestors");
    if xfo.is_some() || has_frame_anc {
        score += 5;
        items.push(HeaderCheckItem { name: "防点击劫持".into(), present: true, ok: true, detail: xfo.unwrap_or_else(|| "CSP frame-ancestors".into()), advice: String::new() });
    } else {
        items.push(HeaderCheckItem { name: "防点击劫持".into(), present: false, ok: false, detail: "未配置 X-Frame-Options 或 CSP frame-ancestors".into(), advice: "建议配置 X-Frame-Options: SAMEORIGIN".into() });
    }

    let score = score.clamp(0, 100) as u32;
    let grade = match score {
        85..=100 => "A",
        70..=84 => "B",
        50..=69 => "C",
        30..=49 => "D",
        _ => "F",
    }
    .to_string();

    let _ = status;
    let _ = host;
    SecurityReport {
        url: url.to_string(),
        final_host: host.to_string(),
        status,
        score,
        grade,
        https,
        items,
        error: String::new(),
    }
}

pub fn append_audit(dir: &Path, category: &str, url: &str, action: &str, detail: &str) {
    // 脱敏：审计日志只记录 origin + path，不记录 query（可能含 token/手机号）
    let safe_url = match url::Url::parse(url) {
        Ok(mut u) => {
            u.set_query(None);
            u.set_fragment(None);
            u.to_string()
        }
        Err(_) => url.chars().take(200).collect(),
    };
    let line = serde_json::json!({
        "time": util::now_local_string(),
        "category": category,
        "url": safe_url,
        "action": action,
        "detail": detail,
    })
    .to_string();
    let _ = std::fs::create_dir_all(dir);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(dir.join("security-audit.jsonl")) {
        let _ = writeln!(f, "{}", line);
    }
}

pub fn read_audit_tail(dir: &Path, max_lines: usize) -> Vec<serde_json::Value> {
    let p = dir.join("security-audit.jsonl");
    let Ok(txt) = std::fs::read_to_string(p) else {
        return vec![];
    };
    let mut v: Vec<serde_json::Value> = txt.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let keep_from = v.len().saturating_sub(max_lines);
    v.drain(0..keep_from);
    v
}
