//! Tauri v2 backend for Sofia Pixel IDE (`sofia-ide-pixel`).

pub mod ai;
pub mod dot_ops;
pub mod fs_ops;
pub mod media_ops;
pub mod paths;
pub mod pixel_api;
pub mod png_codec;
pub mod preview_ops;
pub mod runcore;
pub mod settings;

use std::collections::HashMap;
use std::env;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, FilePath};

use ai::{
    default_agy_models, default_claude_models, default_codex_models, default_gemini_models,
    find_claude, find_codex, find_gemini, list_all_models, AiRunner, AiSendReq, AI_IMAGE_MAX_BYTES,
    AI_IMAGE_MAX_COUNT,
};
use dot_ops::{
    dot_draft_clear_sync, dot_draft_save_sync, dot_open_draft_sync, dot_open_sync, dot_save_sync,
    dot_stat_sync, unpack_binary_frame, DotQueues,
};
use fs_ops::{
    copy_lib, create_project, create_text_file, list_dir, list_examples, list_libs, move_path,
    read_image, read_text, rename_path, write_text_sync, FileLocks,
};
use media_ops::read_audio_framed;
use paths::{resolve_lexical, PixelPaths};
use pixel_api::load_pixel_api;
use preview_ops::{comp_import, prepare_comp_preview, prepare_shape_preview};
use runcore::Runner;
use settings::SettingsStore;

const IDE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct AppState {
    pub paths: PixelPaths,
    pub settings: Arc<SettingsStore>,
    pub runner: Arc<Runner>,
    pub ai_runner: Arc<AiRunner>,
    pub dot_queues: Arc<DotQueues>,
    pub file_locks: Arc<FileLocks>,
    pub current_folder: Mutex<Option<String>>,
    pub close_pending: Arc<AtomicBool>,
    pub close_acked: Arc<AtomicBool>,
    pub cli_open_folder: Option<String>,
    pub cli_open_file: Option<String>,
    pub selftest: bool,
    pub measure: bool,
}

fn parse_cli_args() -> (bool, bool, Option<String>, Option<String>) {
    let args: Vec<String> = env::args().skip(1).collect();
    let selftest = args.iter().any(|a| a == "--selftest");
    let measure = args.iter().any(|a| a == "--measure");
    let flag = if measure { "--measure" } else { "--open" };
    let mut folder = None;
    let mut file = None;
    if let Some(pos) = args.iter().position(|a| a == flag) {
        let given: Vec<&String> = args[pos + 1..]
            .iter()
            .filter(|a| !a.starts_with("--"))
            .collect();
        if let Some(f) = given.first() {
            folder = Some((*f).clone());
        }
        if let Some(fi) = given.get(1) {
            file = Some((*fi).clone());
        }
    }
    (selftest, measure, folder, file)
}

fn read_worker_path(ide_root: &Path) -> String {
    let manifest = ide_root.join("ui").join("vendor").join("worker-manifest.json");
    if let Ok(text) = std::fs::read_to_string(&manifest) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(wp) = v.get("workerPath").and_then(|x| x.as_str()) {
                return wp.to_string();
            }
        }
    }
    String::new()
}

fn emit_run_event(app: &AppHandle, channel: &str, payload: Value) {
    let _ = app.emit(channel, payload);
}

#[tauri::command]
async fn ide_start(state: State<'_, AppState>) -> Result<Value, String> {
    let snap = state.settings.snapshot();
    let folder = state
        .cli_open_folder
        .clone()
        .or_else(|| {
            if state.selftest {
                None
            } else {
                snap.get("lastFolder").and_then(|v| v.as_str()).map(|s| s.to_string())
            }
        })
        .filter(|f| Path::new(f).exists())
        .map(|f| resolve_lexical(Path::new(&f)).to_string_lossy().into_owned());
    let file = match (&state.cli_open_folder, &state.cli_open_file) {
        (Some(d), Some(f)) => Some(resolve_lexical(&Path::new(d).join(f)).to_string_lossy().into_owned()),
        _ => None,
    };

    let claude_path = snap.get("claudePath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let gemini_path = snap.get("geminiPath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let codex_path = snap.get("codexPath").and_then(|v| v.as_str()).map(|s| s.to_string());

    let (has_claude, gem, has_codex) = tauri::async_runtime::spawn_blocking(move || {
        (
            find_claude(claude_path.as_deref()).is_some(),
            find_gemini(gemini_path.as_deref()),
            find_codex(codex_path.as_deref()).is_some(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    let gemini_kind = gem.as_ref().map(|g| g.kind.clone());
    let cached = state.settings.load_cached_ai_models();
    let initial_models = {
        let claude = cached
            .as_ref()
            .and_then(|c| c.get("claude"))
            .filter(|v| v.as_array().map(|a| !a.is_empty()).unwrap_or(false))
            .cloned()
            .unwrap_or_else(default_claude_models);
        let cached_gem_kind = cached
            .as_ref()
            .and_then(|c| c.get("geminiKind"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let gemini = cached
            .as_ref()
            .and_then(|c| c.get("gemini"))
            .filter(|v| {
                v.as_array().map(|a| !a.is_empty()).unwrap_or(false)
                    && (cached_gem_kind.is_none() || cached_gem_kind == gemini_kind)
            })
            .cloned()
            .unwrap_or_else(|| {
                if gemini_kind.as_deref() == Some("agy") {
                    default_agy_models()
                } else {
                    default_gemini_models()
                }
            });
        let codex = cached
            .as_ref()
            .and_then(|c| c.get("codex"))
            .filter(|v| v.as_array().map(|a| !a.is_empty()).unwrap_or(false))
            .cloned()
            .unwrap_or_else(default_codex_models);
        json!({ "claude": claude, "gemini": gemini, "codex": codex })
    };

    let testing = state.selftest || state.measure;
    let grammar = env::var("SOFIA_IDE_GRAMMAR")
        .ok()
        .or_else(|| snap.get("grammar").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| "textmate".into());
    let edit_context = match env::var("SOFIA_IDE_EDITCONTEXT").ok().as_deref() {
        Some(v) => v == "1",
        None => snap.get("editContext").and_then(|v| v.as_bool()).unwrap_or(true),
    };
    let ai_provider = snap
        .get("aiProvider")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "claude" | "gemini" | "codex") && !state.selftest)
        .unwrap_or("claude");

    let worker_url = read_worker_path(&state.paths.ide_root);

    Ok(json!({
        "workerUrl": worker_url,
        "folder": folder,
        "file": file,
        "layout": snap.get("layout").cloned().unwrap_or(Value::Null),
        "fontSize": snap.get("fontSize").and_then(|v| v.as_i64()),
        "recentFolders": state.settings.recent_folders(),
        "minimap": if state.selftest { true } else { snap.get("minimap").and_then(|v| v.as_bool()).unwrap_or(true) },
        "toolbarOrder": if testing { Value::Null } else { snap.get("toolbarOrder").cloned().unwrap_or(Value::Null) },
        "aiOpen": if state.selftest { true } else { snap.get("aiOpen").and_then(|v| v.as_bool()).unwrap_or(true) },
        "aiProvider": ai_provider,
        "aiModel": if state.selftest { "sonnet" } else { snap.get("aiModel").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("sonnet") },
        "geminiModel": if state.selftest { "" } else { snap.get("geminiModel").and_then(|v| v.as_str()).unwrap_or("") },
        "codexModel": if state.selftest { "" } else { snap.get("codexModel").and_then(|v| v.as_str()).unwrap_or("") },
        "codexEffort": if state.selftest { "" } else { snap.get("codexEffort").and_then(|v| v.as_str()).unwrap_or("") },
        "aiModels": initial_models,
        "aiImageLimits": { "count": AI_IMAGE_MAX_COUNT, "bytes": AI_IMAGE_MAX_BYTES },
        "aiProviders": {
            "claude": has_claude,
            "gemini": gem.is_some(),
            "codex": has_codex,
            "geminiKind": gemini_kind,
        },
        "platform": if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" },
        "versions": {
            "ide": IDE_VERSION,
            "sofiaScript": state.paths.sofia_script_version,
            "tauri": tauri::VERSION,
            "pixelExe": state.paths.pixel_exe.to_string_lossy(),
        },
        "grammar": grammar,
        "editContext": edit_context,
    }))
}

#[tauri::command]
fn ide_ready(state: State<'_, AppState>, timings: Value) {
    if state.measure {
        println!("MEASURE timings={}", timings);
    }
}

#[tauri::command]
async fn folder_pick(app: AppHandle, title: Option<String>) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file();
    if let Some(t) = title.filter(|s| !s.is_empty()) {
        builder = builder.set_title(t);
    }
    builder.pick_folder(move |picked| {
        let out = picked.and_then(|fp| match fp {
            FilePath::Path(p) => Some(p.to_string_lossy().into_owned()),
            FilePath::Url(u) => u.to_file_path().ok().map(|p| p.to_string_lossy().into_owned()),
        });
        let _ = tx.send(out);
    });
    rx.await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn folder_opened(state: State<'_, AppState>, dir: Option<String>) -> Result<Vec<String>, String> {
    *state.current_folder.lock().unwrap() = dir.clone();
    let settings = Arc::clone(&state.settings);
    tauri::async_runtime::spawn_blocking(move || match dir.as_deref().filter(|s| !s.is_empty()) {
        Some(d) => settings.add_recent_folder(d),
        None => settings.recent_folders(),
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct RecentChange {
    clear: Option<bool>,
    remove: Option<String>,
}

#[tauri::command]
async fn folder_recent(state: State<'_, AppState>, change: Option<RecentChange>) -> Result<Vec<String>, String> {
    let settings = Arc::clone(&state.settings);
    let clear = change.as_ref().and_then(|c| c.clear).unwrap_or(false);
    let remove = change.and_then(|c| c.remove);
    tauri::async_runtime::spawn_blocking(move || {
        settings.modify_recent_folders(clear, remove.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct LayoutSizes {
    sidebar: Option<f64>,
    panel: Option<f64>,
    ai: Option<f64>,
}

#[tauri::command]
async fn layout_save(state: State<'_, AppState>, sizes: LayoutSizes) -> Result<(), String> {
    if let (Some(sb), Some(pn)) = (sizes.sidebar, sizes.panel) {
        if sb.is_finite() && pn.is_finite() {
            let settings = Arc::clone(&state.settings);
            tauri::async_runtime::spawn_blocking(move || {
                settings.update(|m| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("sidebar".into(), json!(sb.round() as i64));
                    obj.insert("panel".into(), json!(pn.round() as i64));
                    if let Some(a) = sizes.ai.filter(|x| x.is_finite()) {
                        obj.insert("ai".into(), json!(a.round() as i64));
                    }
                    m.insert("layout".into(), Value::Object(obj));
                });
            })
            .await
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn editor_font_size(state: State<'_, AppState>, size: f64) -> Result<(), String> {
    if size.is_finite() {
        let settings = Arc::clone(&state.settings);
        tauri::async_runtime::spawn_blocking(move || {
            settings.update(|m| {
                m.insert("fontSize".into(), json!(size.round() as i64));
            });
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn editor_minimap(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let settings = Arc::clone(&state.settings);
    tauri::async_runtime::spawn_blocking(move || {
        settings.update(|m| {
            m.insert("minimap".into(), Value::Bool(on));
        });
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn toolbar_order(state: State<'_, AppState>, order: Vec<String>) -> Result<(), String> {
    if order.len() <= 100 && order.iter().all(|s| !s.is_empty() && s.len() <= 100) {
        let settings = Arc::clone(&state.settings);
        tauri::async_runtime::spawn_blocking(move || {
            settings.update(|m| {
                if order.is_empty() {
                    m.remove("toolbarOrder");
                } else {
                    m.insert(
                        "toolbarOrder".into(),
                        Value::Array(order.into_iter().map(Value::String).collect()),
                    );
                }
            });
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn fs_list(dir: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || match list_dir(Path::new(&dir)) {
        Ok(items) => json!(items),
        Err(e) => json!({ "error": e }),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_read(file: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_text(Path::new(&file)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_read_image(file: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_image(Path::new(&file)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_write(
    state: State<'_, AppState>,
    file: String,
    text: String,
    bom: Option<bool>,
) -> Result<Value, String> {
    let lock = state.file_locks.for_path(Path::new(&file));
    let _guard = lock.lock().await;
    let use_bom = bom.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || write_text_sync(Path::new(&file), &text, use_bom))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_create(dir: String, name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || create_text_file(Path::new(&dir), &name))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_move(root: String, from: String, to_dir: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || move_path(&root, &from, &to_dir))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_rename(root: String, from: String, new_name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || rename_path(&root, &from, &new_name))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn project_create(
    parent_dir: String,
    name: String,
    template: Option<String>,
) -> Result<Value, String> {
    let tpl = template.unwrap_or_else(|| "console".into());
    tauri::async_runtime::spawn_blocking(move || create_project(&parent_dir, &name, &tpl))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn examples_list(state: State<'_, AppState>) -> Result<Value, String> {
    let paths = state.paths.clone();
    tauri::async_runtime::spawn_blocking(move || list_examples(&paths))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lib_list(project_dir: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || list_libs(project_dir.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lib_copy(
    state: State<'_, AppState>,
    project_dir: String,
    name: String,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    let paths = state.paths.clone();
    let ow = overwrite.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || copy_lib(&paths, &project_dir, &name, ow))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn shell_open_external(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Ok(false);
    }
    let url_owned = trimmed.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            use std::ffi::OsStr;
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::UI::Shell::ShellExecuteW;
            use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
            let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
            let target: Vec<u16> = OsStr::new(&url_owned).encode_wide().chain(Some(0)).collect();
            let ret = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    op.as_ptr(),
                    target.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            };
            (ret as usize) > 32
        }
        #[cfg(not(windows))]
        {
            let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
            std::process::Command::new(opener)
                .arg(&url_owned)
                .spawn()
                .is_ok()
        }
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- Run commands

#[derive(Deserialize)]
struct RunStartReq {
    file: String,
    runner: Option<String>,
}

#[tauri::command]
async fn run_start(
    app: AppHandle,
    state: State<'_, AppState>,
    req: RunStartReq,
) -> Result<Value, String> {
    let runner = Arc::clone(&state.runner);
    let paths = state.paths.clone();
    let default_runner = state.settings.get_str("runner").unwrap_or_else(|| "ast".into());
    let python_ov = state.settings.get_str("python");
    let pixel_ov = state.settings.get_str("pixelPath");
    tauri::async_runtime::spawn_blocking(move || {
        runner.start_run(
            &req.file,
            req.runner.as_deref(),
            &default_runner,
            python_ov.as_deref(),
            pixel_ov.as_deref(),
            &paths,
            move |ch, payload| emit_run_event(&app, ch, payload),
        )
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn run_stop(state: State<'_, AppState>) -> Result<bool, String> {
    let runner = Arc::clone(&state.runner);
    tauri::async_runtime::spawn_blocking(move || runner.stop())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn run_input(state: State<'_, AppState>, line: String) -> bool {
    state.runner.send_input(&line)
}

#[tauri::command]
fn run_eof(state: State<'_, AppState>) -> bool {
    state.runner.end_input()
}

// ---------------------------------------------------------------- Pixel native commands

#[tauri::command]
async fn editor_pixel_api(state: State<'_, AppState>) -> Result<Value, String> {
    let exe = state.paths.pixel_exe.clone();
    let spec = state.paths.pixel_spec.clone();
    let cache = if state.selftest || state.measure {
        None
    } else {
        Some(state.settings.pixel_api_cache_file())
    };
    tauri::async_runtime::spawn_blocking(move || {
        load_pixel_api(&exe, Some(&spec), cache.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_read_audio(file: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || read_audio_framed(&file))
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn dot_open(state: State<'_, AppState>, file: String) -> Result<Response, String> {
    let lock = state.dot_queues.lock_for(Path::new(&file));
    let _g = lock.lock().await;
    let drafts = state.settings.dot_drafts_dir();
    let bytes = tauri::async_runtime::spawn_blocking(move || dot_open_sync(&file, &drafts))
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn dot_open_draft(state: State<'_, AppState>, file: String) -> Result<Response, String> {
    let lock = state.dot_queues.lock_for(Path::new(&file));
    let _g = lock.lock().await;
    let drafts = state.settings.dot_drafts_dir();
    let bytes = tauri::async_runtime::spawn_blocking(move || dot_open_draft_sync(&file, &drafts))
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn dot_save(state: State<'_, AppState>, request: Request<'_>) -> Result<Value, String> {
    let raw = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => return Ok(json!({ "error": "바이너리 프레임이 필요합니다" })),
    };
    let (meta, rgba) = match unpack_binary_frame(&raw) {
        Ok((m, r)) => (m, r.to_vec()),
        Err(e) => return Ok(json!({ "error": e })),
    };
    let file = meta.get("file").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let w = meta.get("w").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let h = meta.get("h").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let dot_meta = meta.get("meta").and_then(|v| v.as_str()).map(|s| s.to_string());
    let create_only = meta.get("createOnly").and_then(|v| v.as_bool()).unwrap_or(false);

    let lock = state.dot_queues.lock_for(Path::new(&file));
    let _g = lock.lock().await;
    let drafts = state.settings.dot_drafts_dir();
    tauri::async_runtime::spawn_blocking(move || {
        dot_save_sync(&file, w, h, &rgba, dot_meta.as_deref(), create_only, &drafts)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn dot_draft_save(state: State<'_, AppState>, request: Request<'_>) -> Result<Value, String> {
    let raw = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => return Ok(json!({ "error": "바이너리 프레임이 필요합니다" })),
    };
    let (meta, rgba) = match unpack_binary_frame(&raw) {
        Ok((m, r)) => (m, r.to_vec()),
        Err(e) => return Ok(json!({ "error": e })),
    };
    let file = meta.get("file").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let w = meta.get("w").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let h = meta.get("h").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let dot_meta = meta.get("meta").and_then(|v| v.as_str()).map(|s| s.to_string());

    let lock = state.dot_queues.lock_for(Path::new(&file));
    let _g = lock.lock().await;
    let drafts = state.settings.dot_drafts_dir();
    tauri::async_runtime::spawn_blocking(move || {
        dot_draft_save_sync(&file, w, h, &rgba, dot_meta.as_deref(), &drafts)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn dot_draft_clear(state: State<'_, AppState>, file: String) -> Result<bool, String> {
    let lock = state.dot_queues.lock_for(Path::new(&file));
    let _g = lock.lock().await;
    let drafts = state.settings.dot_drafts_dir();
    tauri::async_runtime::spawn_blocking(move || dot_draft_clear_sync(&file, &drafts))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn dot_stat(state: State<'_, AppState>, file: String) -> Result<Value, String> {
    let drafts = state.settings.dot_drafts_dir();
    tauri::async_runtime::spawn_blocking(move || dot_stat_sync(&file, &drafts))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn shape_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    files: HashMap<String, String>,
) -> Result<Value, String> {
    let main_sf = match tauri::async_runtime::spawn_blocking(move || prepare_shape_preview(&files))
        .await
        .map_err(|e| e.to_string())?
    {
        Ok(p) => p,
        Err(e) => return Ok(json!({ "error": e })),
    };
    let runner = Arc::clone(&state.runner);
    let paths = state.paths.clone();
    let default_runner = state.settings.get_str("runner").unwrap_or_else(|| "ast".into());
    let python_ov = state.settings.get_str("python");
    let pixel_ov = state.settings.get_str("pixelPath");
    let info = tauri::async_runtime::spawn_blocking(move || {
        runner.start_run(
            &main_sf.to_string_lossy(),
            None,
            &default_runner,
            python_ov.as_deref(),
            pixel_ov.as_deref(),
            &paths,
            move |ch, payload| emit_run_event(&app, ch, payload),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Some(err) = info.get("error") {
        Ok(json!({ "error": err }))
    } else {
        Ok(json!({ "ok": true }))
    }
}

#[tauri::command]
async fn comp_pick(app: AppHandle, dir: Option<String>) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_title("부품으로 쓸 그림과 도형 고르기")
        .add_filter("그림(PNG)과 도형(.shape.json)", &["png", "json"]);
    if let Some(d) = dir.filter(|s| !s.is_empty() && Path::new(s).is_dir()) {
        builder = builder.set_directory(d);
    }
    builder.pick_files(move |picked| {
        let out = picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|fp| match fp {
                FilePath::Path(p) => Some(p.to_string_lossy().into_owned()),
                FilePath::Url(u) => u.to_file_path().ok().map(|p| p.to_string_lossy().into_owned()),
            })
            .collect();
        let _ = tx.send(out);
    });
    rx.await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn comp_import_cmd(dir: String, paths: Vec<String>, mod_name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || comp_import(&dir, &paths, &mod_name))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn comp_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    src_dir: String,
    files: HashMap<String, String>,
    name: String,
) -> Result<Value, String> {
    let main_sf = match tauri::async_runtime::spawn_blocking(move || {
        prepare_comp_preview(&src_dir, &files, &name)
    })
    .await
    .map_err(|e| e.to_string())?
    {
        Ok(p) => p,
        Err(e) => return Ok(json!({ "error": e })),
    };
    let runner = Arc::clone(&state.runner);
    let paths = state.paths.clone();
    let default_runner = state.settings.get_str("runner").unwrap_or_else(|| "ast".into());
    let python_ov = state.settings.get_str("python");
    let pixel_ov = state.settings.get_str("pixelPath");
    let info = tauri::async_runtime::spawn_blocking(move || {
        runner.start_run(
            &main_sf.to_string_lossy(),
            None,
            &default_runner,
            python_ov.as_deref(),
            pixel_ov.as_deref(),
            &paths,
            move |ch, payload| emit_run_event(&app, ch, payload),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Some(err) = info.get("error") {
        Ok(json!({ "error": err }))
    } else {
        Ok(json!({ "ok": true }))
    }
}

// ---------------------------------------------------------------- AI commands

#[tauri::command]
async fn ai_send(
    app: AppHandle,
    state: State<'_, AppState>,
    req: AiSendReq,
) -> Result<Value, String> {
    let ai_runner = Arc::clone(&state.ai_runner);
    let paths = state.paths.clone();
    let snap = state.settings.snapshot();
    let prov = req.provider.as_deref().unwrap_or("claude");
    let default_model = match prov {
        "gemini" => snap.get("geminiModel").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        "codex" => snap.get("codexModel").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        _ => snap.get("aiModel").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("sonnet").to_string(),
    };
    let claude_path = snap.get("claudePath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let gemini_path = snap.get("geminiPath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let codex_path = snap.get("codexPath").and_then(|v| v.as_str()).map(|s| s.to_string());

    tauri::async_runtime::spawn_blocking(move || {
        ai_runner.start(
            req,
            default_model,
            claude_path,
            gemini_path,
            codex_path,
            &paths,
            move |ev| {
                let _ = app.emit("ai:event", ev);
            },
        )
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_stop(state: State<'_, AppState>) -> Result<bool, String> {
    let ai_runner = Arc::clone(&state.ai_runner);
    tauri::async_runtime::spawn_blocking(move || ai_runner.stop())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_open(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let settings = Arc::clone(&state.settings);
    tauri::async_runtime::spawn_blocking(move || {
        settings.update(|m| {
            m.insert("aiOpen".into(), Value::Bool(on));
        });
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_provider(state: State<'_, AppState>, provider: String) -> Result<(), String> {
    if matches!(provider.as_str(), "claude" | "gemini" | "codex") {
        let settings = Arc::clone(&state.settings);
        tauri::async_runtime::spawn_blocking(move || {
            settings.update(|m| {
                m.insert("aiProvider".into(), Value::String(provider));
            });
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn ai_model(
    state: State<'_, AppState>,
    provider: String,
    model: String,
) -> Result<(), String> {
    let settings = Arc::clone(&state.settings);
    tauri::async_runtime::spawn_blocking(move || {
        settings.update(|m| match provider.as_str() {
            "gemini" => {
                m.insert("geminiModel".into(), Value::String(model));
            }
            "codex" => {
                m.insert("codexModel".into(), Value::String(model));
            }
            "claude" => {
                let v = if model.is_empty() { "sonnet".to_string() } else { model };
                m.insert("aiModel".into(), Value::String(v));
            }
            _ => {}
        });
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ai_effort(state: State<'_, AppState>, effort: String) -> Result<(), String> {
    if effort.bytes().all(|b| b.is_ascii_lowercase()) {
        let settings = Arc::clone(&state.settings);
        tauri::async_runtime::spawn_blocking(move || {
            settings.update(|m| {
                m.insert("codexEffort".into(), Value::String(effort));
            });
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn ai_models(state: State<'_, AppState>, refresh: Option<bool>) -> Result<Value, String> {
    let settings = Arc::clone(&state.settings);
    let snap = settings.snapshot();
    let claude_path = snap.get("claudePath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let gemini_path = snap.get("geminiPath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let codex_path = snap.get("codexPath").and_then(|v| v.as_str()).map(|s| s.to_string());
    let testing = state.selftest || state.measure;
    let force = refresh.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || {
        if testing
            && !force
            && env::var("SOFIA_CLAUDE_EXE").is_err()
            && env::var("SOFIA_GEMINI_EXE").is_err()
            && env::var("SOFIA_CODEX_EXE").is_err()
        {
            let gem = find_gemini(gemini_path.as_deref());
            let gk = gem.as_ref().map(|g| g.kind.clone());
            return json!({
                "claude": default_claude_models(),
                "gemini": if gk.as_deref() == Some("agy") { default_agy_models() } else { default_gemini_models() },
                "codex": default_codex_models(),
                "geminiKind": gk,
            });
        }
        let fresh = list_all_models(claude_path.as_deref(), gemini_path.as_deref(), codex_path.as_deref());
        settings.save_cached_ai_models(&fresh);
        fresh
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- Window / Close handshake

#[tauri::command]
fn win_devtools(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_devtools_open() {
            win.close_devtools();
        } else {
            win.open_devtools();
        }
    }
}

#[tauri::command]
fn win_close(app: AppHandle, state: State<'_, AppState>) {
    request_graceful_close(&app, &state.close_pending, &state.close_acked);
}

#[tauri::command]
fn win_ack_close(state: State<'_, AppState>) {
    state.close_acked.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn win_cancel_close(state: State<'_, AppState>) {
    state.close_pending.store(false, Ordering::SeqCst);
    state.close_acked.store(false, Ordering::SeqCst);
}

#[tauri::command]
async fn win_force_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.dot_queues.drain_all().await;
    let runner = Arc::clone(&state.runner);
    let ai_runner = Arc::clone(&state.ai_runner);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        runner.stop();
        ai_runner.stop();
    })
    .await;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.destroy();
    }
    Ok(())
}

fn request_graceful_close(
    app: &AppHandle,
    close_pending: &Arc<AtomicBool>,
    close_acked: &Arc<AtomicBool>,
) {
    if close_pending.swap(true, Ordering::SeqCst) {
        return;
    }
    close_acked.store(false, Ordering::SeqCst);
    let _ = app.emit("ide:close-requested", json!({}));

    // 3-second watchdog fallback ONLY if renderer never acknowledges the event (frozen WebView)
    let app_wd = app.clone();
    let flag_wd = Arc::clone(close_pending);
    let ack_wd = Arc::clone(close_acked);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        if flag_wd.load(Ordering::SeqCst) && !ack_wd.load(Ordering::SeqCst) {
            if let Some(win) = app_wd.get_webview_window("main") {
                let state = app_wd.state::<AppState>();
                state.runner.stop();
                state.ai_runner.stop();
                let _ = win.destroy();
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (selftest, measure, cli_open_folder, cli_open_file) = parse_cli_args();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let paths = PixelPaths::discover();
            let data_dir = if selftest {
                env::temp_dir().join(format!("sofia-pixel-test-{}", std::process::id()))
            } else {
                app.path()
                    .app_data_dir()
                    .unwrap_or_else(|_| paths.ide_root.join(".user-data"))
            };
            let settings = Arc::new(SettingsStore::new(data_dir, selftest || measure));
            let state = AppState {
                paths,
                settings,
                runner: Arc::new(Runner::new()),
                ai_runner: Arc::new(AiRunner::new()),
                dot_queues: Arc::new(DotQueues::default()),
                file_locks: Arc::new(FileLocks::default()),
                current_folder: Mutex::new(None),
                close_pending: Arc::new(AtomicBool::new(false)),
                close_acked: Arc::new(AtomicBool::new(false)),
                cli_open_folder,
                cli_open_file,
                selftest,
                measure,
            };
            app.manage(state);

            if let Some(win) = app.get_webview_window("main") {
                let app_handle = app.handle().clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let st = app_handle.state::<AppState>();
                        request_graceful_close(&app_handle, &st.close_pending, &st.close_acked);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ide_start,
            ide_ready,
            folder_pick,
            folder_opened,
            folder_recent,
            layout_save,
            editor_font_size,
            editor_minimap,
            toolbar_order,
            fs_list,
            fs_read,
            fs_read_image,
            fs_write,
            fs_create,
            fs_move,
            fs_rename,
            project_create,
            examples_list,
            lib_list,
            lib_copy,
            shell_open_external,
            run_start,
            run_stop,
            run_input,
            run_eof,
            editor_pixel_api,
            fs_read_audio,
            dot_open,
            dot_open_draft,
            dot_save,
            dot_draft_save,
            dot_draft_clear,
            dot_stat,
            shape_preview,
            comp_pick,
            comp_import_cmd,
            comp_preview,
            ai_send,
            ai_stop,
            ai_open,
            ai_provider,
            ai_model,
            ai_effort,
            ai_models,
            win_devtools,
            win_close,
            win_ack_close,
            win_cancel_close,
            win_force_close,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sofia Pixel IDE");
}
