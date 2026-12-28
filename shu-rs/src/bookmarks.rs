use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use crate::util;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub folder: String,
    pub added: u64,
}

pub struct BookmarkStore {
    pub path: PathBuf,
    pub items: Vec<Bookmark>,
}

impl BookmarkStore {
    pub fn load(dir: &Path) -> Self {
        let p = dir.join("bookmarks.json");
        let items = util::read_text(&p)
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(Vec::new);
        Self { path: p, items }
    }
    pub fn save(&self) {
        if let Ok(j) = serde_json::to_string_pretty(&self.items) {
            let _ = util::write_text_atomic(&self.path, &j);
        }
    }
    pub fn add(&mut self, title: &str, url: &str, folder: &str) -> u64 {
        if let Some(existing) = self.items.iter_mut().find(|b| b.url == url) {
            if !title.trim().is_empty() {
                existing.title = title.trim().to_string();
            }
            let id = existing.id;
            self.save();
            return id;
        }
        let id = util::next_seq() + util::now_ms();
        self.items.push(Bookmark {
            id,
            title: if title.trim().is_empty() { url.to_string() } else { title.trim().to_string() },
            url: url.to_string(),
            folder: folder.to_string(),
            added: util::now_ms(),
        });
        self.save();
        id
    }
    pub fn remove(&mut self, id: u64) -> bool {
        let before = self.items.len();
        self.items.retain(|b| b.id != id);
        if self.items.len() != before {
            self.save();
            true
        } else {
            false
        }
    }
    pub fn has_url(&self, url: &str) -> bool {
        self.items.iter().any(|b| b.url == url)
    }

    pub fn import_html(&mut self, html: &str) -> usize {
        // 扫描 <h3>...</h3> 与 <a ...>...</a>，大小写与换行均兼容
        let lower = html.to_lowercase();
        let mut count = 0usize;
        let mut current_folder = String::new();
        let mut pos = 0usize;
        while pos < lower.len() {
            let next_h3 = lower[pos..].find("<h3").map(|i| pos + i);
            let next_a = lower[pos..].find("<a ").or_else(|| lower[pos..].find("<a\t")).map(|i| pos + i);
            let take_h3 = match (next_h3, next_a) {
                (Some(h), Some(a)) => h < a,
                (Some(h), None) => true,
                _ => false,
            };
            if take_h3 {
                if let Some(h) = next_h3 {
                    if let Some(gt_rel) = lower[h..].find('>') {
                        let gt = h + gt_rel;
                        if let Some(end_rel) = lower[gt..].find("</h3") {
                            let end = gt + end_rel;
                            current_folder = html_unescape(strip_tags(&html[gt + 1..end]).trim());
                            pos = end + 4;
                            continue;
                        }
                    }
                }
                pos = next_h3.unwrap_or(pos) + 4;
            } else if let Some(a) = next_a {
                if let Some(gt_rel) = lower[a..].find('>') {
                    let gt = a + gt_rel;
                    if let Some(end_rel) = lower[gt..].find("</a>") {
                        let end = gt + end_rel;
                        if let Some(href) = extract_attr(&html[a..=gt], "HREF") {
                            let url = html_unescape(&href);
                            let title = html_unescape(&strip_tags(&html[gt + 1..end]));
                            if url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file:") {
                                self.add(&title, &url, &current_folder);
                                count += 1;
                            }
                        }
                        pos = end + 4;
                        continue;
                    }
                }
                pos = a + 3;
            } else {
                break;
            }
        }
        self.save();
        count
    }

    pub fn export_html(&self) -> String {
        let mut s = String::from("<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n");
        for b in &self.items {
            s.push_str(&format!(
                "    <DT><A HREF=\"{}\">{}</A>\n",
                html_escape(&b.url),
                html_escape(&b.title)
            ));
        }
        s.push_str("</DL><p>\n");
        s
    }
}

fn extract_attr(s: &str, name: &str) -> Option<String> {
    let lower = s.to_lowercase();
    let key = name.to_lowercase();
    let pos = lower.find(&format!("{}=", key)).or_else(|| lower.find(&format!("{} =", key)))?;
    let after = s[pos + key.len()..].trim_start();
    let after_eq = after.strip_prefix('=')?.trim_start();
    let first = after_eq.chars().next()?;
    if first == '"' || first == '\'' {
        let rest = &after_eq[1..];
        let end = rest.find(first)?;
        Some(rest[..end].to_string())
    } else {
        let end = after_eq.find(|c: char| c == '>' || c.is_whitespace()).unwrap_or(after_eq.len());
        Some(after_eq[..end].to_string())
    }
}

fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        if c == '<' {
            in_tag = true;
        } else if c == '>' {
            in_tag = false;
        } else if !in_tag {
            out.push(c);
        }
    }
    out
}
fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}
fn html_unescape(s: &str) -> String {
    s.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">")
}
