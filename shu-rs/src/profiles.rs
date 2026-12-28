// 四大内核：极速核（标准 Chrome UA，避免被网站提示“请用谷歌浏览器打开”）、阅读核、兼容核（IE11 UA）、老标准核（IE8 UA）
pub const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36";
pub const IE11_UA: &str = "Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko";
pub const IE8_UA: &str = "Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 6.1; Trident/4.0)";

pub fn normalize_core(core: &str) -> &'static str {
    match core {
        "compat" => "compat",
        "legacy" => "legacy",
        "read" => "read",
        _ => "speed",
    }
}

pub fn ua_for_core(core: &str) -> &'static str {
    match normalize_core(core) {
        "compat" => IE11_UA,
        "legacy" => IE8_UA,
        _ => CHROME_UA,
    }
}

pub fn core_label(core: &str) -> &'static str {
    match normalize_core(core) {
        "compat" => "兼容核",
        "legacy" => "老标准核",
        "read" => "阅读核",
        _ => "极速核",
    }
}

/// 环境 profile 键：speed 与 read 共用同一个持久 profile（Cookie/登录态互通，切换不丢登录）。
pub fn env_key_for_core(core: &str, incognito: bool) -> String {
    if incognito {
        return "incognito".to_string();
    }
    match normalize_core(core) {
        "compat" => "compat".to_string(),
        "legacy" => "legacy".to_string(),
        _ => "core".to_string(),
    }
}
