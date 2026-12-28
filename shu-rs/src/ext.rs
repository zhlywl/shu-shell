use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use crate::util;

#[derive(Debug, Clone)]
pub struct ExtractedExt {
    pub folder: PathBuf,
    pub name: String,
    pub version: String,
    pub converted_mozilla: bool,
}

pub fn locate_zip_offset(bytes: &[u8]) -> Result<usize, String> {
    if bytes.len() < 4 {
        return Err("文件太小，不是有效的插件包".into());
    }
    if &bytes[0..4] == b"PK\x03\x04" || &bytes[0..4] == b"PK\x05\x06" {
        return Ok(0);
    }
    if &bytes[0..4] == b"Cr24" {
        if bytes.len() < 16 {
            return Err("CRX 头不完整".into());
        }
        let ver = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let off = match ver {
            2 => {
                let pk = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
                let sig = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
                16 + pk + sig
            }
            3 => {
                let hlen = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
                12 + hlen
            }
            _ => return Err(format!("不支持的 CRX 版本 {}", ver)),
        };
        if off + 4 <= bytes.len() && &bytes[off..off + 4] == b"PK\x03\x04" {
            return Ok(off);
        }
        // 容错：在头部 128KB 内找第一个 PK 头
        let limit = bytes.len().min(131072);
        for i in off..limit.saturating_sub(4) {
            if &bytes[i..i + 4] == b"PK\x03\x04" {
                return Ok(i);
            }
        }
        return Err("CRX 内未找到 ZIP 数据区".into());
    }
    Err("无法识别的插件包格式（支持 Chrome .crx / .zip、Firefox .xpi / 解压目录）".into())
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

pub fn install_package_from_path(src: &Path, ext_root: &Path) -> Result<ExtractedExt, String> {
    fs::create_dir_all(ext_root).map_err(|e| e.to_string())?;
    let staging = ext_root.join(format!("_stage_{}", util::next_seq()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;

    if src.is_dir() {
        copy_dir_all(src, &staging).map_err(|e| format!("复制目录失败: {}", e))?;
    } else {
        let bytes = fs::read(src).map_err(|e| format!("读取文件失败: {}", e))?;
        let off = locate_zip_offset(&bytes)?;
        let cursor = Cursor::new(&bytes[off..]);
        let mut archive = zip::ZipArchive::new(cursor).map_err(|e| format!("解压 ZIP 失败: {}", e))?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
            let Some(rel) = entry.enclosed_name() else { continue };
            let target = staging.join(rel);
            if entry.is_dir() || entry.name().ends_with('/') {
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            } else {
                if let Some(p) = target.parent() {
                    fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                let mut f = fs::File::create(&target).map_err(|e| e.to_string())?;
                std::io::copy(&mut entry, &mut f).map_err(|e| e.to_string())?;
            }
        }
    }

    // 定位 manifest.json：根目录或唯一一层子目录
    let manifest_dir = if staging.join("manifest.json").exists() {
        staging.clone()
    } else {
        let mut found = None;
        if let Ok(rd) = fs::read_dir(&staging) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() && p.join("manifest.json").exists() {
                    found = Some(p);
                    break;
                }
            }
        }
        match found {
            Some(p) => p,
            None => {
                let _ = fs::remove_dir_all(&staging);
                return Err("插件包里找不到 manifest.json，不是有效的浏览器扩展".into());
            }
        }
    };

    let manifest_path = manifest_dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path).map_err(|e| format!("读取 manifest.json 失败: {}", e))?;
    // 去掉可能存在的 // 注释与尾逗号（宽松处理）
    let clean = strip_json_comments(&raw);
    let mut m: serde_json::Value = serde_json::from_str(&clean).map_err(|e| {
        let _ = fs::remove_dir_all(&staging);
        format!("manifest.json 格式错误: {}", e)
    })?;

    let mut converted = false;
    // Firefox MV3 / MV2 兼容转换：Chromium MV3 需要 service_worker 且不支持 background.scripts / persistent
    let mut wrap_scripts: Vec<String> = Vec::new();
    if let Some(bg) = m.get("background").cloned() {
        if bg.get("service_worker").is_none() {
            if let Some(arr) = bg.get("scripts").and_then(|v| v.as_array()) {
                for s in arr {
                    if let Some(sv) = s.as_str() {
                        wrap_scripts.push(sv.to_string());
                    }
                }
            }
        }
        if !wrap_scripts.is_empty() {
            let wrapper_name = "__shu_bg_service_worker.js";
            let content = wrap_scripts.iter().map(|s| format!("try {{ importScripts({}); }} catch(e) {{ console.error(e); }}", serde_json::to_string(s).unwrap())).collect::<Vec<_>>().join("\n");
            fs::write(manifest_dir.join(wrapper_name), content.as_bytes()).map_err(|e| e.to_string())?;
            if let Some(obj) = m.get_mut("background").and_then(|v| v.as_object_mut()) {
                obj.remove("scripts");
                obj.remove("persistent");
                obj.insert("service_worker".to_string(), serde_json::Value::String(wrapper_name.to_string()));
            }
            converted = true;
        }
    }
    if let Some(mv) = m.get("manifest_version").and_then(|v| v.as_u64()) {
        if mv == 2 {
            m["manifest_version"] = serde_json::json!(3);
            if let Some(obj) = m.as_object_mut() {
                if let Some(ba) = obj.remove("browser_action") {
                    obj.entry("action".to_string()).or_insert(ba);
                }
                if let Some(page_action) = obj.remove("page_action") {
                    obj.entry("action".to_string()).or_insert(page_action);
                }
                // 把 permissions 里的 http(s) 主机权限移到 host_permissions（MV3 要求）
                let mut host_perms: Vec<serde_json::Value> = obj.get("host_permissions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let mut perms: Vec<serde_json::Value> = Vec::new();
                if let Some(pa) = obj.get("permissions").and_then(|v| v.as_array()) {
                    for p in pa {
                        if let Some(s) = p.as_str() {
                            if s.contains("://") || s == "<all_urls>" {
                                if !host_perms.iter().any(|x| x.as_str() == Some(s)) {
                                    host_perms.push(p.clone());
                                }
                                continue;
                            }
                        }
                        perms.push(p.clone());
                    }
                }
                obj.insert("permissions".into(), serde_json::Value::Array(perms));
                if !host_perms.is_empty() {
                    obj.insert("host_permissions".into(), serde_json::Value::Array(host_perms));
                }
            }
            converted = true;
        }
    }
    if let Some(obj) = m.as_object_mut() {
        if obj.remove("browser_specific_settings").is_some() || obj.remove("applications").is_some() {
            converted = true;
        }
    }
    if converted {
        fs::write(&manifest_path, serde_json::to_string_pretty(&m).map_err(|e| e.to_string())?.as_bytes())
            .map_err(|e| e.to_string())?;
    }

    let name = m.get("name").and_then(|v| v.as_str()).unwrap_or("未命名扩展").to_string();
    let version = m.get("version").and_then(|v| v.as_str()).unwrap_or("1.0").to_string();

    // 目标目录：ext_<hash>（重名时覆盖更新）
    let dir_name = format!("ext_{:08x}", (util::fnv1a64(src.to_string_lossy().as_bytes()) & 0xffffffff) as u32);
    let target_dir = ext_root.join(&dir_name);
    if target_dir.exists() {
        let _ = fs::remove_dir_all(&target_dir);
    }
    if manifest_dir == staging {
        fs::rename(&staging, &target_dir).map_err(|e| e.to_string())?;
    } else {
        fs::rename(&manifest_dir, &target_dir).map_err(|e| {
            let _ = copy_dir_all(&manifest_dir, &target_dir);
            e.to_string()
        })?;
        let _ = fs::remove_dir_all(&staging);
    }

    Ok(ExtractedExt { folder: target_dir, name, version, converted_mozilla: converted })
}

fn strip_json_comments(s: &str) -> String {
    let mut out = String::new();
    let mut in_str = false;
    let mut escape = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if escape {
                escape = false;
            } else if c == '\\' {
                escape = true;
            } else if c == '"' {
                in_str = false;
            }
        } else if c == '"' {
            in_str = true;
            out.push(c);
        } else if c == '/' && chars.peek() == Some(&'/') {
            for c2 in chars.by_ref() {
                if c2 == '\n' {
                    out.push('\n');
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// 从商店 URL 或纯 ID 中解析扩展 ID。返回 (渠道, id)
pub fn parse_store_input(input: &str) -> Option<(String, String)> {
    let s = input.trim();
    let id_valid = |id: &str| -> bool {
        id.len() >= 8 && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    };
    if id_valid(s) && !s.contains('/') {
        let ch = if s.chars().all(|c| c.is_ascii_lowercase()) && s.chars().all(|c| ('a'..='p').contains(&c)) {
            "chrome"
        } else {
            "edge"
        };
        return Some((ch.to_string(), s.to_string()));
    }
    if let Ok(u) = url::Url::parse(s) {
        let host = u.host_str().unwrap_or("");
        let segs: Vec<&str> = u.path().split('/').filter(|x| !x.is_empty()).collect();
        if host.contains("chrome.google.com") || host.contains("chromewebstore.google.com") {
            if let Some(last) = segs.last() {
                if id_valid(last) {
                    return Some(("chrome".into(), last.to_string()));
                }
            }
        }
        if host.contains("microsoftedge.microsoft.com") || host.contains("edge.microsoft.com") {
            if let Some(last) = segs.last() {
                if id_valid(last) {
                    return Some(("edge".into(), last.to_string()));
                }
            }
        }
    }
    None
}

pub fn crx_download_url(channel: &str, id: &str) -> String {
    if channel == "edge" {
        format!("https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&x=id%3D{}%26installsource%3Dondemand%26uc", id)
    } else {
        format!("https://clients2.google.com/service/update2/crx?response=redirect&prodversion=130.0&acceptformat=crx2,crx3&x=id%3D{}%26uc", id)
    }
}
