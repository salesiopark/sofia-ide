//! Audio file reader (WAV/MP3/OGG up to 128 MiB) returned via raw Tauri IPC framing.

use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::json;

use crate::dot_ops::pack_binary_frame;

const AUDIO_MAX_BYTES: u64 = 128 * 1024 * 1024;

pub fn read_audio_framed(file: &str) -> Vec<u8> {
    let p = Path::new(file);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    let mime = match ext.as_str() {
        ".wav" => "audio/wav",
        ".mp3" => "audio/mpeg",
        ".ogg" => "audio/ogg",
        _ => return pack_binary_frame(&json!({ "error": "소리 파일이 아닙니다" }), &[]),
    };
    let st = match fs::metadata(p) {
        Ok(m) => m,
        Err(e) => return pack_binary_frame(&json!({ "error": e.to_string() }), &[]),
    };
    if st.len() > AUDIO_MAX_BYTES {
        return pack_binary_frame(
            &json!({ "error": format!("소리 파일이 너무 큽니다({:.1} MB)", st.len() as f64 / 1048576.0) }),
            &[],
        );
    }
    let bytes = match fs::read(p) {
        Ok(b) => b,
        Err(e) => return pack_binary_frame(&json!({ "error": e.to_string() }), &[]),
    };
    let mtime = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    pack_binary_frame(
        &json!({
            "type": mime,
            "size": st.len(),
            "mtime": mtime,
        }),
        &bytes,
    )
}
