fn find_rc() -> Option<String> {
    let kits_bin = r"C:\Program Files (x86)\Windows Kits\10\bin";
    if let Ok(rd) = std::fs::read_dir(kits_bin) {
        let mut dirs: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        dirs.sort();
        dirs.reverse();
        for d in dirs {
            let cand = d.join("x64").join("rc.exe");
            if cand.exists() { return Some(cand.to_string_lossy().to_string()); }
        }
    }
    Some("rc.exe".to_string())
}

fn main() {
    let out = std::env::var("OUT_DIR").unwrap_or_default();
    if out.is_empty() {
        return;
    }
    let res = format!("{}\\app.res", out);
    if std::path::Path::new("ui/logo.ico").exists() {
        if let Some(rc) = find_rc() {
            let st = std::process::Command::new(rc)
                .args(["/nologo", "/c65001", &format!("/fo{}", res), "app.rc"])
                .status();
            if st.map(|s| s.success()).unwrap_or(false) {
                println!("cargo:rustc-link-arg={}", res);
            }
        }
    }
    println!("cargo:rerun-if-changed=ui/logo.ico");
    println!("cargo:rerun-if-changed=app.rc");
}
