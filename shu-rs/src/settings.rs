use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use crate::util;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct SecuritySettings {
    pub enabled: bool,
    pub phishing_block: bool,
    pub permission_default: String, // deny | ask | allow
    pub permission_allow: Vec<String>,
    pub cert_allow: Vec<String>,
    pub https_first: bool,
    pub block_third_party_cookie: bool,
    pub webrtc_guard: bool,
    pub block_mixed: bool,
    pub download_guard: bool,
    pub doh: String, // off | auto | secure
    pub doh_template: String,
    pub proxy_mode: String, // system | none | fixed
    pub proxy_server: String,
}
impl Default for SecuritySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            phishing_block: true,
            permission_default: "deny".into(),
            permission_allow: vec![],
            cert_allow: vec![],
            https_first: false, // 不强制升级所有站，改为失败时智能提示
            block_third_party_cookie: true,
            webrtc_guard: true,
            block_mixed: true,
            download_guard: true,
            doh: "off".into(),
            doh_template: "".into(),
            proxy_mode: "system".into(),
            proxy_server: "".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct CharitySettings {
    pub source_url: String, // 用户自备的授权 JSON 数据源（绝不爬官网、不编造）
    pub city: String,       // 手动城市，优先于 IP 定位
    pub geo_url: String,    // IP 归属地查询接口，空串关闭定位
}
impl Default for CharitySettings {
    fn default() -> Self {
        Self {
            source_url: "".into(),
            city: "".into(),
            geo_url: "http://ip-api.com/json/?lang=zh-CN".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct BrandingSettings {
    pub app_name: String,
    pub ui_preset: String, // brass | ink | moss | wine | slate | sakura | sky | sand
    pub mode: String,      // day | night —— 只有 day/night 改网页底色与字色
    pub icon_file: String, // 自定义 .ico 或 .exe 路径
    pub logo_text: String,
}
impl Default for BrandingSettings {
    fn default() -> Self {
        Self {
            app_name: "枢浏览器".into(),
            ui_preset: "ink".into(),
            mode: "day".into(),
            icon_file: "".into(),
            logo_text: "枢".into(),
        }
    }
}


#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct NavTile {
    pub title: String,
    pub url: String,
    pub bg: String,
    pub fg: String,
    pub logo: String,
}
impl Default for NavTile {
    fn default() -> Self {
        Self { title: String::new(), url: String::new(), bg: "#2f80ed".into(), fg: "#ffffff".into(), logo: String::new() }
    }
}

pub fn default_nav_tiles() -> Vec<NavTile> {
    let raw = [
        ("天猫", "https://www.tmall.com/", "#f10215", "#ffffff", "TMALL 天猫"),
        ("360导航", "https://hao.360.com/", "#6dbf1e", "#ffffff", "360 导航"),
        ("京东", "https://www.jd.com/", "#e1251b", "#ffffff", "京东"),
        ("淘宝网", "https://www.taobao.com/", "#ff5000", "#ffffff", "淘宝网"),
        ("百度", "https://www.baidu.com/", "#ffffff", "#2932e1", "Baidu 百度"),
        ("哔哩哔哩", "https://www.bilibili.com/", "#00a1d6", "#ffffff", "哔哩哔哩"),
        ("新浪微博", "https://weibo.com/", "#a5dfe6", "#1f3c88", "新浪微博"),
        ("唯品会", "https://www.vip.com/", "#eb3b8b", "#ffffff", "唯品会"),
        ("知乎", "https://www.zhihu.com/", "#0084ff", "#ffffff", "知乎"),
        ("腾讯视频", "https://v.qq.com/", "#ff6022", "#ffffff", "腾讯视频"),
        ("网易云音乐", "https://music.163.com/", "#c20c0c", "#ffffff", "网易云音乐"),
        ("携程旅行", "https://www.ctrip.com/", "#2577e3", "#ffffff", "携程旅行"),
    ];
    raw.iter().map(|r| NavTile { title: r.0.into(), url: r.1.into(), bg: r.2.into(), fg: r.3.into(), logo: r.4.into() }).collect()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub branding: BrandingSettings,
    pub security: SecuritySettings,
    pub charity: CharitySettings,
    pub search_engine: String, // https://www.bing.com/search?q= 等
    pub download_dir: String,
    pub start_pages: Vec<String>,
    pub restore_session: bool,
    pub tab_freeze: bool,
    pub gestures: bool,
    pub adblock: bool,
    pub adblock_custom: String, // 用户自定义规则（||domain^ 或 @@||domain^）
    pub adblock_subs: Vec<String>, // 规则订阅 URL
    pub adblock_sub_content: HashMap<String, String>, // 本地缓存的订阅内容
    pub sniffer: bool,
    pub boss_key: String,       // 老板键默认空，绝不误触
    pub mute_when_hidden: bool, // 隐藏到托盘默认静音
    pub close_to_tray: bool,    // 点窗口关闭：默认 false 直接退出，杜绝后台无声任务
    pub default_core: String,   // 新标签默认内核 speed / compat / legacy / read
    pub domain_cores: HashMap<String, String>, // 域名记忆的内核
    pub bookmarks_bar: bool,
    pub installed_extensions: Vec<String>, // 已安装扩展目录（重启恢复）
    pub home_style: String,          // 主页样式：classic（经典四核简介）| nav（网址导航主页）
    pub nav_layout: String,          // url_search | only_url | only_search | hot | blank
    pub nav_search_engine: String,   // 导航主页搜索引擎前缀，空则沿用 search_engine
    pub nav_tiles: Vec<NavTile>,     // 大图标常用网站磁贴
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            branding: BrandingSettings::default(),
            security: SecuritySettings::default(),
            charity: CharitySettings::default(),
            search_engine: "https://www.bing.com/search?q=".into(),
            download_dir: util::default_download_dir().to_string_lossy().to_string(),
            start_pages: vec![],
            restore_session: true,
            tab_freeze: true,
            gestures: true,
            adblock: true,
            adblock_custom: "".into(),
            adblock_subs: vec![],
            adblock_sub_content: HashMap::new(),
            sniffer: true, // 默认开，方便用户测试嗅探；可随时关
            boss_key: "".into(),
            mute_when_hidden: true,
            close_to_tray: false, // 默认关窗即彻底退出，杜绝后台放声音无图标
            default_core: "speed".into(),
            domain_cores: HashMap::new(),
            bookmarks_bar: true,
            installed_extensions: vec![],
            home_style: "classic".into(),
            nav_layout: "url_search".into(),
            nav_search_engine: "".into(),
            nav_tiles: default_nav_tiles(),
        }
    }
}

impl Settings {
    pub fn path_in(dir: &Path) -> PathBuf {
        dir.join("settings.json")
    }
    pub fn load(dir: &Path) -> Self {
        let p = Self::path_in(dir);
        if let Some(s) = util::read_text(&p) {
            if let Ok(v) = serde_json::from_str::<Settings>(&s) {
                return v;
            }
        }
        Settings::default()
    }
    pub fn save(&self, dir: &Path) {
        if let Ok(j) = serde_json::to_string_pretty(self) {
            let _ = util::write_text_atomic(&Self::path_in(dir), &j);
        }
    }
    pub fn extra_browser_args(&self) -> String {
        let mut s = String::new();
        if self.security.proxy_mode == "none" {
            s.push_str(" --no-proxy-server");
        } else if self.security.proxy_mode == "fixed" && !self.security.proxy_server.is_empty() {
            s.push_str(&format!(" --proxy-server={}", self.security.proxy_server));
        }
        if self.security.doh == "secure" {
            s.push_str(" --dns-over-https-mode=secure");
            if !self.security.doh_template.is_empty() {
                s.push_str(&format!(" --dns-over-https-templates={}", self.security.doh_template));
            }
        } else if self.security.doh == "auto" {
            s.push_str(" --dns-over-https-mode=automatic");
        }
        if self.security.webrtc_guard {
            s.push_str(" --force-webrtc-ip-handling-policy=default_public_interface_only");
        }
        s
    }
}
