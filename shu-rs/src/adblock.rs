use std::collections::{HashMap, HashSet};
use crate::util;

const BUILTIN_DOMAINS: &[&str] = &[
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "ads.google.com",
    "adnxs.com", "adsrvr.org", "rubiconproject.com", "pubmatic.com", "openx.net",
    "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "quantserve.com",
    "scorecardresearch.com", "serving-sys.com", "smartadserver.com", "casalemedia.com",
    "moatads.com", "moatpixel.com", "adsafeprotected.com", "iasds01.com", "yieldmo.com",
    "sharethrough.com", "teads.tv", "outbrainimg.com", "mgid.com", "revcontent.com",
    "eiv.baidu.com", "ad.mob.com", "gdt.qq.com", "mi.gdt.qq.com",
    "pgdt.qq.com", "adsmind.org", "adsame.com", "allyes.com", "allyes.cn",
    "doubleclick-cn.net", "umeng.com", "cnzz.com", "cnzz.net", "tanx.com",
    "alimama.com", "mmstat.com", "sinaads.com", "sax.sina.com.cn",
    "stat.sina.com.cn", "admaster.com.cn", "pangle.io",
    "uczzd.ucweb.com", "ad.163.com", "cpro.baidu.com", "cbjs.baidu.com",
    "nsclick.baidu.com", "ipinyou.com",
];

pub struct AdBlock {
    pub enabled: bool,
    pub domains: HashSet<String>,
    pub allow: HashSet<String>,
    pub cosmetic: HashMap<String, Vec<String>>,
    pub blocked_total: u64,
    pub blocked_by_tab: HashMap<u64, u64>,
}

impl AdBlock {
    pub fn new() -> Self {
        let mut ab = Self {
            enabled: true,
            domains: HashSet::new(),
            allow: HashSet::new(),
            cosmetic: HashMap::new(),
            blocked_total: 0,
            blocked_by_tab: HashMap::new(),
        };
        for d in BUILTIN_DOMAINS {
            if !d.contains(' ') {
                ab.domains.insert((*d).to_string());
            }
        }
        ab
    }

    pub fn load_from_settings(&mut self, enabled: bool, custom: &str, sub_content: &std::collections::HashMap<String, String>) {
        self.enabled = enabled;
        self.domains.clear();
        for d in BUILTIN_DOMAINS {
            if !d.contains(' ') {
                self.domains.insert((*d).to_string());
            }
        }
        self.allow.clear();
        self.cosmetic.clear();
        self.parse_lines(custom);
        for (sub, content) in sub_content {
            if sub != "__once_test" {
                self.parse_lines(content);
            }
        }
    }

    pub fn parse_lines(&mut self, text: &str) {
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('!') || line.starts_with('[') {
                continue;
            }
            if let Some(rule) = line.strip_prefix("@@||") {
                let d = rule.trim_end_matches('^').split('/').next().unwrap_or("").trim();
                if is_valid_domain(d) {
                    self.allow.insert(d.to_lowercase());
                }
                continue;
            }
            // 域名级 cosmetic 规则：example.com##.ad-box
            if let Some((left, sel)) = line.split_once("##") {
                if !sel.is_empty() && !sel.contains(' ') {
                    let hosts: Vec<String> = if left.is_empty() {
                        vec![String::new()]
                    } else {
                        left.split(',').map(|s| s.trim().to_lowercase()).filter(|s| is_valid_domain(s)).collect()
                    };
                    for h in hosts {
                        let entry = self.cosmetic.entry(h).or_default();
                        if !entry.contains(&sel.to_string()) {
                            entry.push(sel.to_string());
                        }
                    }
                }
                continue;
            }
            if let Some(rule) = line.strip_prefix("||") {
                let d = rule.trim_end_matches('^').split('/').next().unwrap_or("").split('$').next().unwrap_or("").trim();
                if is_valid_domain(d) {
                    self.domains.insert(d.to_lowercase());
                }
                continue;
            }
            // 兼容直接填域名或完整 URL
            let host = if line.starts_with("http://") || line.starts_with("https://") {
                util::host_of(line)
            } else {
                line.trim_matches(|c: char| c == '^' || c == '*').split('/').next().unwrap_or("").to_string()
            };
            if is_valid_domain(&host) {
                self.domains.insert(host.to_lowercase());
            }
        }
    }

    pub fn is_blocked(&self, url: &str) -> bool {
        if !self.enabled {
            return false;
        }
        if url.starts_with("https://app.shu.local") || url.starts_with("data:") || url.starts_with("blob:") || url.starts_with("chrome-extension:") || url.starts_with("chrome:") || url.starts_with("edge:") {
            return false;
        }
        let host = util::host_of(url);
        if host.is_empty() {
            return false;
        }
        for a in &self.allow {
            if util::domain_matches(&host, a) {
                return false;
            }
        }
        for d in &self.domains {
            let d = d.as_str();
            if util::domain_matches(&host, d) {
                return true;
            }
            // 支持路径片段规则（例如 hm.baidu.com 域名已覆盖；带 / 的规则按子串）
            if d.contains('/') && url.contains(d) {
                return true;
            }
        }
        false
    }

    pub fn note_blocked(&mut self, tab_id: u64) {
        self.blocked_total += 1;
        *self.blocked_by_tab.entry(tab_id).or_insert(0) += 1;
    }

    pub fn cosmetic_script_for(&self, host: &str) -> String {
        if !self.enabled || self.cosmetic.is_empty() {
            return String::new();
        }
        let mut sels: Vec<String> = Vec::new();
        if let Some(v) = self.cosmetic.get("") {
            sels.extend(v.iter().cloned());
        }
        for (dom, v) in &self.cosmetic {
            if !dom.is_empty() && util::domain_matches(host, dom) {
                sels.extend(v.iter().cloned());
            }
        }
        if sels.is_empty() {
            return String::new();
        }
        // 默认隐藏常见广告容器（配合 cosmetic 规则）
        let extra = ".ads-box, .ad-banner, [id^=\"ad_\"], .banner-ad, .advertisement";
        let all = format!("{}{}", extra, if sels.is_empty() { "".into() } else { format!(", {}", sels.join(",")) });
        serde_json::to_string(&all).unwrap_or_default()
    }
}

fn is_valid_domain(d: &str) -> bool {
    !d.is_empty()
        && d.len() >= 3
        && !d.starts_with('.')
        && d.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '/')
        && !d.contains(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn basic_rules() {
        let mut ab = AdBlock::new();
        ab.parse_lines("||ads.example.com^\n@@||ok.example.com^");
        assert!(ab.is_blocked("https://ads.example.com/a.js"));
        assert!(!ab.is_blocked("https://ok.example.com/a.js"));
        assert!(!ab.is_blocked("https://example.com/"));
    }
}
