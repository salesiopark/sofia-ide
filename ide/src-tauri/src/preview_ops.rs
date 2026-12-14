//! Shape & composite preview temp-folder assembly and composite asset import (`comp:import`).

use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use regex::Regex;
use serde_json::{json, Value};

use crate::paths::{is_win_reserved_name, resolve_lexical, same_path};

const PREVIEW_FILES: [&str; 3] = ["config.sf", "main.sf", "shape_under_test.sf"];

pub fn prepare_shape_preview(files: &HashMap<String, String>) -> Result<PathBuf, String> {
    if !files.contains_key("main.sf") {
        return Err("미리보기 파일이 없습니다.".into());
    }
    let dir = env::temp_dir().join("sofia-shape-preview");
    fs::create_dir_all(&dir).map_err(|e| format!("미리보기 폴더를 만들지 못했습니다: {}", e))?;
    for n in PREVIEW_FILES {
        let _ = fs::remove_file(dir.join(n));
    }
    for n in PREVIEW_FILES {
        if let Some(text) = files.get(n) {
            fs::write(dir.join(n), text).map_err(|e| format!("미리보기 폴더를 만들지 못했습니다: {}", e))?;
        }
    }
    Ok(dir.join("main.sf"))
}

pub fn prepare_comp_preview(
    src_dir: &str,
    files: &HashMap<String, String>,
    name: &str,
) -> Result<PathBuf, String> {
    let name_re = Regex::new(r"^[a-z][a-z0-9_]{0,23}$").unwrap();
    let mod_rel = format!("ani/{}/{}.sf", name, name);
    if !name_re.is_match(name) || !files.contains_key("main.sf") || !files.contains_key(&mod_rel) {
        return Err("미리보기 파일이 없습니다.".into());
    }
    let dir = env::temp_dir().join("sofia-comp-preview");
    let _ = fs::remove_dir_all(&dir);
    let sub = dir.join("ani").join(name);
    fs::create_dir_all(&sub).map_err(|e| format!("미리보기 폴더를 만들지 못했습니다: {}", e))?;
    for n in ["config.sf", "main.sf", mod_rel.as_str()] {
        if let Some(text) = files.get(n) {
            let target = dir.join(n.replace('/', std::path::MAIN_SEPARATOR_STR));
            if let Some(p) = target.parent() {
                fs::create_dir_all(p).map_err(|e| format!("미리보기 폴더를 만들지 못했습니다: {}", e))?;
            }
            fs::write(target, text).map_err(|e| format!("미리보기 폴더를 만들지 못했습니다: {}", e))?;
        }
    }
    if let Ok(rd) = fs::read_dir(src_dir) {
        for e in rd.flatten() {
            if !e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let fname = e.file_name().to_string_lossy().into_owned();
            let lower = fname.to_ascii_lowercase();
            if lower.ends_with(".png") || lower.ends_with(".shape.json") {
                fs::copy(e.path(), sub.join(&fname))
                    .map_err(|err| format!("미리보기 폴더를 만들지 못했습니다: {}", err))?;
            }
        }
    }
    Ok(dir.join("main.sf"))
}

pub fn comp_import(dir: &str, paths: &[String], mod_name: &str) -> Value {
    let name_re = Regex::new(r"^[a-z][a-z0-9_]{0,23}$").unwrap();
    if !name_re.is_match(mod_name) {
        return json!({ "error": "가져올 수 없습니다(이름이나 파일 목록이 맞지 않습니다)." });
    }
    let mut checked: Vec<(PathBuf, &str)> = Vec::new();
    for raw in paths {
        let p = PathBuf::from(raw);
        let lower = raw.to_ascii_lowercase();
        let kind = if lower.ends_with(".shape.json") {
            "shape"
        } else if lower.ends_with(".png") {
            "png"
        } else {
            let base = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            return json!({ "error": format!("{}: PNG 그림이나 .shape.json 도형이 아닙니다.", base) });
        };
        let st = match fs::metadata(&p) {
            Ok(m) => m,
            Err(e) => return json!({ "error": e.to_string() }),
        };
        let base = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !st.is_file() {
            return json!({ "error": format!("{}: 일반 파일이 아닙니다.", base) });
        }
        let limit = if kind == "png" { 64 } else { 1 } * 1048576u64;
        if st.len() > limit {
            return json!({ "error": format!("{}: 파일이 너무 큽니다.", base) });
        }
        checked.push((p, kind));
    }
    let dst_dir = resolve_lexical(Path::new(dir));
    if let Err(e) = fs::create_dir_all(&dst_dir) {
        return json!({ "error": e.to_string() });
    }
    let mod_lower = mod_name.to_ascii_lowercase();
    let mut out = Vec::new();

    for (src, kind) in checked {
        let ext = if kind == "png" { ".png" } else { ".shape.json" };
        let base = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let raw_stem = &base[..base.len().saturating_sub(ext.len())];
        let mut stem: String = raw_stem
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') { c } else { '_' })
            .collect();
        stem = stem
            .trim_start_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .trim_end_matches(['.', ' '])
            .chars()
            .take(40)
            .collect();
        if stem.is_empty() {
            stem = "part".into();
        }
        if is_win_reserved_name(&stem) || stem.to_ascii_lowercase() == mod_lower {
            stem.push_str("_img");
        }
        let same_dir = src.parent().map(|p| same_path(p, &dst_dir)).unwrap_or(false);
        let mut name = format!("{}{}", stem, ext);
        let mut copied = false;
        if same_dir {
            name = base;
        } else {
            let bytes = match fs::read(&src) {
                Ok(b) => b,
                Err(e) => return json!({ "error": e.to_string() }),
            };
            let mut placed = false;
            for i in 2..=1000 {
                let dest = dst_dir.join(&name);
                match OpenOptions::new().write(true).create_new(true).open(&dest) {
                    Ok(mut f) => {
                        if let Err(e) = f.write_all(&bytes) {
                            return json!({ "error": e.to_string() });
                        }
                        copied = true;
                        placed = true;
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        if let Ok(existing) = fs::read(&dest) {
                            if existing == bytes {
                                placed = true;
                                break;
                            }
                        }
                        if i < 1000 {
                            name = format!("{}_{}{}", stem, i, ext);
                        }
                    }
                    Err(e) => return json!({ "error": e.to_string() }),
                }
            }
            if !placed {
                return json!({ "error": format!("{}: 같은 이름의 파일이 너무 많습니다.", base) });
            }
        }
        out.push(json!({ "name": name, "kind": kind, "copied": copied }));
    }
    Value::Array(out)
}
