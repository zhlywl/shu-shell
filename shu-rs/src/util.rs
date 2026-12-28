use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::core::PCWSTR;
use windows::Win32::System::Com::CoTaskMemFree;

static SEQ: AtomicU64 = AtomicU64::new(1);

pub fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}
pub fn pcw(s: &str) -> PCWSTR {
    PCWSTR(to_wide(s).as_ptr())
}
/// 必须在闭包内同步用：pcw 返回的临时 Vec 只在表达式期间存活，所以同步调用一律先 `let w = to_wide(s); PCWSTR(w.as_ptr())`。
pub fn pcw_vec(v: &[u16]) -> PCWSTR {
    PCWSTR(v.as_ptr())
}
pub unsafe fn take_pwstr(p: windows::core::PWSTR) -> String {
    if p.0.is_null() {
        return String::new();
    }
    let mut n = 0;
    while *p.0.add(n) != 0 {
        n += 1;
    }
    let s = String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n));
    CoTaskMemFree(Some(p.0 as *const _));
    s
}
pub unsafe fn read_pcwstr(p: PCWSTR) -> String {
    if p.0.is_null() {
        return String::new();
    }
    let mut n = 0;
    while *p.0.add(n) != 0 {
        n += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n))
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
pub fn next_seq() -> u64 {
    SEQ.fetch_add(1, Ordering::Relaxed)
}

pub fn now_local_string() -> String {
    unsafe {
        let st = windows::Win32::System::SystemInformation::GetLocalTime();
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
        )
    }
}

pub fn stamp_for_file() -> String {
    unsafe {
        let st = windows::Win32::System::SystemInformation::GetLocalTime();
        format!(
            "{:04}{:02}{:02}-{:02}{:02}{:02}-{:03}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
        )
    }
}

pub fn write_log(dir: &Path, msg: &str) {
    let _ = fs::create_dir_all(dir);
    let line = format!("[{}] {}\n", now_local_string(), msg);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(dir.join("app.log")) {
        let _ = f.write_all(line.as_bytes());
    }
}

pub fn read_text(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}
pub fn write_text_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(p) = path.parent() {
        fs::create_dir_all(p)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content.as_bytes())?;
    fs::rename(&tmp, path).or_else(|_| {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path)
    })
}

pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub fn safe_filename(name: &str) -> String {
    let bad = ['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
    let mut s: String = name
        .chars()
        .filter(|c| !bad.contains(c) && (*c as u32) >= 32)
        .take(120)
        .collect();
    s = s.trim().trim_end_matches('.').to_string();
    if s.is_empty() {
        s = "download".to_string();
    }
    s
}

pub fn unique_path(dir: &Path, filename: &str) -> PathBuf {
    let clean = safe_filename(filename);
    let p = dir.join(&clean);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean[..i].to_string(), clean[i + 1..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    for i in 1..1000 {
        let cand = if ext.is_empty() {
            format!("{} ({})", stem, i)
        } else {
            format!("{} ({}).{}", stem, i, ext)
        };
        let cp = dir.join(cand);
        if !cp.exists() {
            return cp;
        }
    }
    dir.join(format!("{}-{}", stem, now_ms())).with_extension(&ext)
}

pub fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_lowercase()))
        .unwrap_or_default()
}

pub fn domain_matches(host: &str, rule_domain: &str) -> bool {
    let h = host.trim_end_matches('.').to_lowercase();
    let d = rule_domain.trim_end_matches('.').trim_start_matches('.').to_lowercase();
    if h.is_empty() || d.is_empty() {
        return false;
    }
    h == d || h.ends_with(&format!(".{}", d))
}

pub fn default_download_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\Users\\Default".to_string());
    let p = PathBuf::from(home).join("Downloads");
    if p.exists() {
        p
    } else {
        PathBuf::from(std::env::var("TEMP").unwrap_or_else(|_| "C:\\Windows\\Temp".into())).join("ShuDownloads")
    }
}
