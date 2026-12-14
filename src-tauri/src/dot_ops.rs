//! Dot editor PNG operations with per-path serialization, draft recovery, and raw binary IPC framing.
//! Binary frame format: `[u32_le meta_utf8_len][meta_utf8_json][raw_bytes]`.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};

use crate::paths::{dot_draft_key, resolve_lexical};
use crate::png_codec::{decode_png, encode_png};
use crate::settings::write_bytes_atomic;

const DOT_META_KEY: &str = "sofia-dot";
const MAX_PNG_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Default)]
pub struct DotQueues {
    map: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl DotQueues {
    pub fn lock_for(&self, file: &Path) -> Arc<tokio::sync::Mutex<()>> {
        let key = dot_draft_key(file);
        let mut guard = self.map.lock().unwrap();
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Acquires and releases every path lock to ensure all queued dot writes have finished.
    pub async fn drain_all(&self) {
        let locks: Vec<Arc<tokio::sync::Mutex<()>>> = {
            let guard = self.map.lock().unwrap();
            guard.values().cloned().collect()
        };
        for l in locks {
            let _g = l.lock().await;
        }
    }
}

pub fn pack_binary_frame(meta: &Value, raw: &[u8]) -> Vec<u8> {
    let meta_bytes = serde_json::to_vec(meta).unwrap_or_else(|_| b"{}".to_vec());
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + raw.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(raw);
    out
}

pub fn unpack_binary_frame(data: &[u8]) -> Result<(Value, &[u8]), String> {
    if data.len() < 4 {
        return Err("잘못된 바이너리 요청입니다".into());
    }
    let meta_len = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    if 4usize.checked_add(meta_len).map_or(true, |end| end > data.len()) {
        return Err("바이너리 메타데이터 길이가 올바르지 않습니다".into());
    }
    let meta: Value = serde_json::from_slice(&data[4..4 + meta_len])
        .map_err(|e| format!("메타데이터 파싱 실패: {}", e))?;
    Ok((meta, &data[4 + meta_len..]))
}

fn is_png_path(file: &str) -> bool {
    Path::new(file)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("png"))
        .unwrap_or(false)
}

fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn dot_open_sync(file: &str, drafts_dir: &Path) -> Vec<u8> {
    if !is_png_path(file) {
        return pack_binary_frame(&json!({ "error": "PNG 파일이 아닙니다" }), &[]);
    }
    let p = Path::new(file);
    let base = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| file.to_string());
    let st = match fs::metadata(p) {
        Ok(m) => m,
        Err(e) => return pack_binary_frame(&json!({ "error": format!("{}: {}", base, e) }), &[]),
    };
    if st.len() > MAX_PNG_BYTES {
        return pack_binary_frame(
            &json!({ "error": format!("PNG가 너무 큽니다({:.1} MB)", st.len() as f64 / 1048576.0) }),
            &[],
        );
    }
    let bytes = match fs::read(p) {
        Ok(b) => b,
        Err(e) => return pack_binary_frame(&json!({ "error": format!("{}: {}", base, e) }), &[]),
    };
    let img = match decode_png(&bytes) {
        Ok(i) => i,
        Err(e) => return pack_binary_frame(&json!({ "error": format!("{}: {}", base, e) }), &[]),
    };
    let file_mtime = mtime_ms(&st);
    let draft_png = drafts_dir.join(format!("{}.png", dot_draft_key(p)));
    let draft = fs::metadata(&draft_png)
        .ok()
        .map(|dm| mtime_ms(&dm))
        .filter(|&dm| dm > file_mtime)
        .map(|saved_at| json!({ "savedAt": saved_at }))
        .unwrap_or(Value::Null);

    let meta = json!({
        "w": img.w,
        "h": img.h,
        "meta": img.text.get(DOT_META_KEY).cloned(),
        "interlace": img.interlace,
        "name": base,
        "mtime": file_mtime,
        "bytes": st.len(),
        "draft": draft,
    });
    pack_binary_frame(&meta, &img.rgba)
}

pub fn dot_open_draft_sync(file: &str, drafts_dir: &Path) -> Vec<u8> {
    let p = Path::new(file);
    let base = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| file.to_string());
    let draft_png = drafts_dir.join(format!("{}.png", dot_draft_key(p)));
    let bytes = match fs::read(&draft_png) {
        Ok(b) => b,
        Err(e) => return pack_binary_frame(&json!({ "error": e.to_string() }), &[]),
    };
    match decode_png(&bytes) {
        Ok(img) => {
            let meta = json!({
                "w": img.w,
                "h": img.h,
                "meta": img.text.get(DOT_META_KEY).cloned(),
                "interlace": img.interlace,
                "name": base,
            });
            pack_binary_frame(&meta, &img.rgba)
        }
        Err(e) => pack_binary_frame(&json!({ "error": e }), &[]),
    }
}

pub fn dot_save_sync(
    file: &str,
    w: u32,
    h: u32,
    rgba: &[u8],
    meta: Option<&str>,
    create_only: bool,
    drafts_dir: &Path,
) -> Value {
    if !is_png_path(file) {
        return json!({ "error": "PNG 파일이 아닙니다" });
    }
    let text: Vec<(&str, &str)> = match meta {
        Some(m) if !m.is_empty() => vec![(DOT_META_KEY, m)],
        _ => vec![],
    };
    let png_bytes = match encode_png(w, h, rgba, &text, 6) {
        Ok(b) => b,
        Err(e) => return json!({ "error": e }),
    };
    let p = PathBuf::from(file);
    if create_only {
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(&png_bytes) {
                    return json!({ "error": e.to_string() });
                }
            }
            Err(e) => return json!({ "error": e.to_string() }),
        }
    } else if let Err(e) = write_bytes_atomic(&p, &png_bytes) {
        return json!({ "error": e });
    }

    let key = dot_draft_key(&p);
    for ext in ["png", "txt"] {
        let _ = fs::remove_file(drafts_dir.join(format!("{}.{}", key, ext)));
    }
    match fs::metadata(&p) {
        Ok(st) => json!({ "ok": true, "mtime": mtime_ms(&st), "bytes": st.len() }),
        Err(e) => json!({ "error": e.to_string() }),
    }
}

pub fn dot_draft_save_sync(
    file: &str,
    w: u32,
    h: u32,
    rgba: &[u8],
    meta: Option<&str>,
    drafts_dir: &Path,
) -> Value {
    let text: Vec<(&str, &str)> = match meta {
        Some(m) if !m.is_empty() => vec![(DOT_META_KEY, m)],
        _ => vec![],
    };
    let png_bytes = match encode_png(w, h, rgba, &text, 1) {
        Ok(b) => b,
        Err(e) => return json!({ "error": e }),
    };
    if let Err(e) = fs::create_dir_all(drafts_dir) {
        return json!({ "error": e.to_string() });
    }
    let p = Path::new(file);
    let key = dot_draft_key(p);
    if let Err(e) = write_bytes_atomic(&drafts_dir.join(format!("{}.png", key)), &png_bytes) {
        return json!({ "error": e });
    }
    let resolved = resolve_lexical(p).to_string_lossy().into_owned();
    if let Err(e) = fs::write(drafts_dir.join(format!("{}.txt", key)), resolved) {
        return json!({ "error": e.to_string() });
    }
    json!({ "ok": true })
}

pub fn dot_draft_clear_sync(file: &str, drafts_dir: &Path) -> bool {
    let key = dot_draft_key(Path::new(file));
    for ext in ["png", "txt"] {
        let _ = fs::remove_file(drafts_dir.join(format!("{}.{}", key, ext)));
    }
    true
}

pub fn dot_stat_sync(file: &str, drafts_dir: &Path) -> Value {
    let p = Path::new(file);
    match fs::metadata(p) {
        Ok(st) => json!({ "mtime": mtime_ms(&st), "bytes": st.len() }),
        Err(_) => {
            let draft = drafts_dir.join(format!("{}.png", dot_draft_key(p))).is_file();
            json!({ "missing": true, "draft": draft })
        }
    }
}
