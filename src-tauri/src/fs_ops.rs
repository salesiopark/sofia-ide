//! Filesystem, project creation, examples, and built-in library operations.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::paths::{
    is_within_dir, path_key, resolve_lexical, same_path, validate_single_name, PixelPaths,
};
use crate::settings::write_bytes_atomic;

const IMAGE_MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Default)]
pub struct FileLocks {
    map: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl FileLocks {
    pub fn for_path(&self, file: &Path) -> Arc<tokio::sync::Mutex<()>> {
        let key = path_key(file);
        let mut guard = self.map.lock().unwrap();
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

pub fn list_dir(dir: &Path) -> Result<Vec<DirEntryItem>, String> {
    let rd = fs::read_dir(dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        out.push(DirEntryItem {
            name,
            path: entry.path().to_string_lossy().into_owned(),
            dir: is_dir,
        });
    }
    out.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

pub fn read_text(file: &Path) -> Value {
    let bytes = match fs::read(file) {
        Ok(b) => b,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let bom = bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf;
    let slice = if bom { &bytes[3..] } else { &bytes[..] };
    match std::str::from_utf8(slice) {
        Ok(text) => json!({ "text": text, "bom": bom }),
        Err(_) => json!({ "error": "UTF-8이 아닌 파일이라 열지 않았습니다." }),
    }
}

pub fn read_image(file: &Path) -> Value {
    let ext = file
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    let mime = match ext.as_str() {
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".bmp" => "image/bmp",
        ".webp" => "image/webp",
        _ => return json!({ "error": "그림 파일이 아닙니다" }),
    };
    let st = match fs::metadata(file) {
        Ok(m) => m,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    if st.len() > IMAGE_MAX_BYTES {
        return json!({ "error": format!("그림이 너무 큽니다({:.1} MB)", st.len() as f64 / 1048576.0) });
    }
    let bytes = match fs::read(file) {
        Ok(b) => b,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let mtime = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    json!({
        "dataUrl": format!("data:{};base64,{}", mime, b64),
        "bytes": st.len(),
        "mtime": mtime,
    })
}

pub fn write_text_sync(file: &Path, text: &str, bom: bool) -> Value {
    let mut payload = Vec::with_capacity(text.len() + if bom { 3 } else { 0 });
    if bom {
        payload.extend_from_slice(&[0xef, 0xbb, 0xbf]);
    }
    payload.extend_from_slice(text.as_bytes());
    match write_bytes_atomic(file, &payload) {
        Ok(()) => json!({ "ok": true }),
        Err(e) => json!({ "error": e }),
    }
}

pub fn create_text_file(dir: &Path, raw_name: &str) -> Value {
    let name = raw_name.trim();
    if name.is_empty() {
        return json!({ "error": "파일 이름을 입력해 주세요." });
    }
    if name.starts_with('/')
        || name.starts_with('\\')
        || (name.len() >= 2 && name.as_bytes()[1] == b':' && name.as_bytes()[0].is_ascii_alphabetic())
        || name.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20)
    {
        return json!({ "error": "파일 이름에 사용할 수 없는 문자가 들어 있습니다." });
    }
    let base = resolve_lexical(dir);
    let full = resolve_lexical(&base.join(name));
    if !is_within_dir(&full, &base) || same_path(&full, &base) {
        return json!({ "error": "연 폴더 밖에는 파일을 만들 수 없습니다." });
    }
    if full.exists() {
        return json!({ "error": "이미 같은 이름의 파일이나 폴더가 있습니다." });
    }
    if let Some(parent) = full.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return json!({ "error": e.to_string() });
        }
    }
    match fs::write(&full, "") {
        Ok(()) => json!({ "ok": true, "path": full.to_string_lossy() }),
        Err(e) => json!({ "error": e.to_string() }),
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let s = entry.path();
        let d = dst.join(entry.file_name());
        if s.is_dir() {
            copy_dir_recursive(&s, &d)?;
        } else {
            fs::copy(&s, &d)?;
        }
    }
    Ok(())
}

pub fn move_path(root: &str, from: &str, to_dir: &str) -> Value {
    if root.is_empty() || from.is_empty() || to_dir.is_empty() {
        return json!({ "error": "옮길 곳이 정해지지 않았습니다." });
    }
    let base = resolve_lexical(Path::new(root));
    let src = resolve_lexical(Path::new(from));
    let dst = resolve_lexical(Path::new(to_dir));
    if !is_within_dir(&src, &base) || same_path(&src, &base) || !is_within_dir(&dst, &base) {
        return json!({ "error": "연 폴더 안에서만 옮길 수 있습니다." });
    }
    let st = match fs::metadata(&src) {
        Ok(m) => m,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let dt = match fs::metadata(&dst) {
        Ok(m) => m,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    if !dt.is_dir() {
        return json!({ "error": "옮길 곳이 폴더가 아닙니다." });
    }
    if st.is_dir() && is_within_dir(&dst, &src) {
        return json!({ "error": "폴더를 그 안으로는 옮길 수 없습니다." });
    }
    if src.parent().map(|p| same_path(p, &dst)).unwrap_or(false) {
        return json!({ "error": "이미 그 폴더에 있습니다." });
    }
    let fname = match src.file_name() {
        Some(n) => n.to_string_lossy().into_owned(),
        None => return json!({ "error": "옮길 대상을 확인하지 못했습니다." }),
    };
    let target = dst.join(&fname);
    if target.exists() {
        return json!({ "error": format!("{}: 그 폴더에 같은 이름의 파일이나 폴더가 이미 있습니다.", fname) });
    }
    match fs::rename(&src, &target) {
        Ok(()) => json!({ "ok": true, "path": target.to_string_lossy() }),
        Err(_) => {
            // Cross-volume fallback
            let res = if st.is_dir() {
                copy_dir_recursive(&src, &target).and_then(|_| fs::remove_dir_all(&src))
            } else {
                fs::copy(&src, &target).and_then(|_| fs::remove_file(&src))
            };
            match res {
                Ok(()) => json!({ "ok": true, "path": target.to_string_lossy() }),
                Err(e) => json!({ "error": format!("{}: 옮기지 못했습니다 ({})", fname, e) }),
            }
        }
    }
}

pub fn rename_path(root: &str, from: &str, new_name: &str) -> Value {
    if root.is_empty() || from.is_empty() {
        return json!({ "error": "이름을 바꿀 대상이 정해지지 않았습니다." });
    }
    let trimmed = match validate_single_name(new_name) {
        Ok(n) => n,
        Err(e) => return json!({ "error": e }),
    };
    let base = resolve_lexical(Path::new(root));
    let src = resolve_lexical(Path::new(from));
    if !is_within_dir(&src, &base) || same_path(&src, &base) {
        return json!({ "error": "연 폴더 안에서만 이름을 바꿀 수 있습니다." });
    }
    let fname = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !src.exists() {
        return json!({ "error": format!("{}: 파일이나 폴더를 찾지 못했습니다.", fname) });
    }
    let target = match src.parent() {
        Some(p) => resolve_lexical(&p.join(&trimmed)),
        None => return json!({ "error": "연 폴더 안에서만 이름을 바꿀 수 있습니다." }),
    };
    if !is_within_dir(&target, &base) {
        return json!({ "error": "연 폴더 안에서만 이름을 바꿀 수 있습니다." });
    }
    if src == target {
        return json!({ "ok": true, "path": target.to_string_lossy(), "unchanged": true });
    }
    let case_only = same_path(&src, &target);
    if !case_only && target.exists() {
        return json!({ "error": format!("{}: 같은 이름의 파일이나 폴더가 이미 있습니다.", trimmed) });
    }
    match fs::rename(&src, &target) {
        Ok(()) => json!({ "ok": true, "path": target.to_string_lossy() }),
        Err(e) => json!({ "error": format!("{}: 이름을 바꾸지 못했습니다 ({})", fname, e) }),
    }
}

pub fn create_project(parent_dir: &str, raw_name: &str, template: &str) -> Value {
    let name = match validate_single_name(raw_name) {
        Ok(n) => n,
        Err(_) => {
            if raw_name.trim().is_empty() {
                return json!({ "error": "프로젝트 이름을 입력해 주세요." });
            }
            return json!({ "error": "폴더 이름으로 사용할 수 없는 문자가 들어 있습니다." });
        }
    };
    let base = resolve_lexical(Path::new(parent_dir));
    if parent_dir.is_empty() || !base.is_dir() {
        return json!({ "error": "선택한 상위 폴더를 찾지 못했습니다." });
    }
    let dir = base.join(&name);
    if dir.exists() {
        return json!({ "error": "이미 같은 이름의 폴더나 파일이 있습니다." });
    }
    if let Err(e) = fs::create_dir(&dir) {
        return json!({ "error": e.to_string() });
    }
    let main_file = dir.join("main.sf");
    let safe_title = name.replace('\\', "\\\\").replace('\'', "\\'");
    let files: Vec<(&str, String)> = if template == "pixel" {
        let conf = format!(
            "const HOST = 'pixel'\nconst WIDTH = 640\nconst HEIGHT = 480\nconst FPS = 60\nconst TITLE = '{}'\nconst BACKGROUND = '#1b2340'\n",
            safe_title
        );
        let main_src = format!(
            "-- {}\nimport pixel as px\nimport config (WIDTH, HEIGHT)\n\nlet msg = px.Text('안녕, Sofia Pixel!', '#f7d84a').setFont('galmuri', 24).setXY(WIDTH / 2, HEIGHT / 2)\n\npx.run(func(dt)\n    msg.setY(HEIGHT / 2 + math.sin(px.time() * 3) * 8)\nend)\n",
            name
        );
        vec![("config.sf", conf), ("main.sf", main_src)]
    } else {
        vec![("main.sf", format!("-- {}\nprint('안녕, Sofia!')\n", name))]
    };
    for (fname, content) in files {
        if let Err(e) = fs::write(dir.join(fname), content) {
            return json!({ "error": e.to_string() });
        }
    }
    json!({
        "ok": true,
        "dir": dir.to_string_lossy(),
        "file": main_file.to_string_lossy(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ExampleEntry {
    name: String,
    label: String,
    dir: String,
    file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

fn scan_examples(dir: &Path) -> Vec<ExampleEntry> {
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "build" {
                continue;
            }
            let full = e.path();
            let main_sf = full.join("main.sf");
            if main_sf.is_file() {
                out.push(ExampleEntry {
                    label: name.clone(),
                    name,
                    dir: full.to_string_lossy().into_owned(),
                    file: main_sf.to_string_lossy().into_owned(),
                    detail: None,
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn group_examples(dir: &Path, list: &mut [ExampleEntry]) -> Value {
    let spec: Value = match fs::read_to_string(dir.join("categories.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
    {
        Some(v) => v,
        None => return Value::Null,
    };
    let spec_groups = match spec.get("groups").and_then(|g| g.as_array()) {
        Some(a) => a,
        None => return Value::Null,
    };
    if let Some(titles) = spec.get("titles").and_then(|t| t.as_object()) {
        for ex in list.iter_mut() {
            if let Some(d) = titles.get(&ex.name).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                ex.detail = Some(d.to_string());
            }
        }
    }
    let by_name: HashMap<&str, &ExampleEntry> = list.iter().map(|e| (e.name.as_str(), e)).collect();
    let mut used: HashSet<String> = HashSet::new();
    let mut groups: Vec<(String, Vec<ExampleEntry>)> = Vec::new();
    for g in spec_groups {
        let gname = match g.get("name").and_then(|v| v.as_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let items_arr = match g.get("items").and_then(|v| v.as_array()) {
            Some(a) => a,
            None => continue,
        };
        let mut items = Vec::new();
        for item in items_arr {
            if let Some(n) = item.as_str() {
                if let Some(&ex) = by_name.get(n) {
                    if used.insert(n.to_string()) {
                        items.push(ex.clone());
                    }
                }
            }
        }
        if !items.is_empty() {
            groups.push((gname, items));
        }
    }
    let rest: Vec<ExampleEntry> = list
        .iter()
        .filter(|e| !used.contains(&e.name))
        .cloned()
        .collect();
    if !rest.is_empty() {
        let rest_name = spec
            .get("rest")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("기타")
            .to_string();
        if let Some((_, existing)) = groups.iter_mut().find(|(n, _)| n == &rest_name) {
            existing.extend(rest);
        } else {
            groups.push((rest_name, rest));
        }
    }
    Value::Array(
        groups
            .into_iter()
            .map(|(name, items)| json!({ "name": name, "items": items }))
            .collect(),
    )
}

pub fn list_examples(paths: &PixelPaths) -> Value {
    let mut sofia = scan_examples(&paths.sofia_ex);
    let multi_dir = paths.core_examples.join("폴더구조");
    let multi_main = multi_dir.join("main.sf");
    if multi_main.is_file() {
        sofia.push(ExampleEntry {
            name: "폴더구조".into(),
            label: "폴더구조 (모듈·라이브러리)".into(),
            dir: multi_dir.to_string_lossy().into_owned(),
            file: multi_main.to_string_lossy().into_owned(),
            detail: None,
        });
    }
    let sofia_groups = group_examples(&paths.sofia_ex, &mut sofia);

    let mut pixel = scan_examples(&paths.pixel_examples);
    let pixel_groups = group_examples(&paths.pixel_examples, &mut pixel);

    json!({
        "sofia": sofia,
        "pixel": pixel,
        "groups": {
            "sofia": sofia_groups,
            "pixel": pixel_groups,
        }
    })
}

pub fn list_libs(project_dir: Option<&str>) -> Value {
    let installed = project_dir
        .filter(|s| !s.is_empty())
        .map(|d| Path::new(d).join("lib").join("ui").exists())
        .unwrap_or(false);
    json!([
        {
            "name": "pixel.ui",
            "pluginId": "pixel",
            "pluginName": "Pixel",
            "to": "ui",
            "use": "import lib.ui as ui",
            "description": "위젯 라이브러리: 메뉴, 버튼, 막대, 대화 상자",
            "loaded": true,
            "installed": installed
        }
    ])
}

pub fn copy_lib(paths: &PixelPaths, project_dir: &str, name: &str, overwrite: bool) -> Value {
    if name != "pixel.ui" {
        return json!({ "error": format!("모르는 라이브러리: {}", name) });
    }
    if project_dir.is_empty() {
        return json!({ "error": "먼저 프로젝트 폴더를 열어 주세요." });
    }
    let proj = resolve_lexical(Path::new(project_dir));
    if !proj.is_dir() {
        return json!({ "error": "먼저 프로젝트 폴더를 열어 주세요." });
    }
    let src = &paths.pixel_ui_lib;
    if !src.is_dir() {
        return json!({ "error": format!("라이브러리 원본을 찾지 못했습니다: {}", src.display()) });
    }
    let lib_dir = proj.join("lib");
    if lib_dir.exists() && !lib_dir.is_dir() {
        return json!({ "error": format!("lib가 폴더가 아니라 파일입니다: {}", lib_dir.display()) });
    }
    let dest = lib_dir.join("ui");
    if dest.exists() && !overwrite {
        return json!({ "exists": dest.to_string_lossy() });
    }
    fn copy_filtered(s: &Path, d: &Path, root: &Path, count: &mut usize) -> std::io::Result<()> {
        fs::create_dir_all(d)?;
        for entry in fs::read_dir(s)? {
            let entry = entry?;
            let p = entry.path();
            let base = entry.file_name().to_string_lossy().into_owned();
            if p != root && (base == "build" || base.starts_with('.')) {
                continue;
            }
            let target = d.join(entry.file_name());
            if p.is_dir() {
                copy_filtered(&p, &target, root, count)?;
            } else if p.is_file() {
                fs::copy(&p, &target)?;
                *count += 1;
            }
        }
        Ok(())
    }
    let mut files = 0usize;
    match copy_filtered(src, &dest, src, &mut files) {
        Ok(()) => json!({
            "dest": dest.to_string_lossy(),
            "files": files,
            "use": "import lib.ui as ui",
        }),
        Err(e) => json!({ "error": format!("복사하지 못했습니다: {}", e) }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bom_roundtrip_and_rename_safety() {
        let dir = std::env::temp_dir().join(format!("sofia-fsops-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("hello.sf");

        let w = write_text_sync(&f, "print('안녕')\n", true);
        assert_eq!(w.get("ok").and_then(|v| v.as_bool()), Some(true));
        let r = read_text(&f);
        assert_eq!(r.get("bom").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(r.get("text").and_then(|v| v.as_str()), Some("print('안녕')\n"));

        let root = dir.to_string_lossy().into_owned();
        let bad = rename_path(&root, &f.to_string_lossy(), "..\\escape.sf");
        assert!(bad.get("error").is_some());

        let ok = rename_path(&root, &f.to_string_lossy(), "Hello.sf");
        assert_eq!(ok.get("ok").and_then(|v| v.as_bool()), Some(true));

        let _ = fs::remove_dir_all(&dir);
    }
}
