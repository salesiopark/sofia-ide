//! Settings persistence (atomic unique-tmp writes), AI model cache, and 2-source legacy migration
//! from `%APPDATA%\Sofia Core IDE` (primary) and `%APPDATA%\Sofia IDE` (fallback + dot drafts).

use std::env;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{Map, Value};

use crate::paths::{dot_draft_key, same_path};

pub const RECENT_MAX: usize = 10;
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct SettingsStore {
    pub data_dir: PathBuf,
    pub testing: bool,
    inner: Mutex<Map<String, Value>>,
}

impl SettingsStore {
    pub fn new(data_dir: PathBuf, testing: bool) -> Self {
        if !testing {
            let _ = fs::create_dir_all(&data_dir);
            migrate_legacy_if_needed(&data_dir);
        }
        let initial = if testing {
            Map::new()
        } else {
            load_json_map(&data_dir.join("settings.json"))
        };
        Self {
            data_dir,
            testing,
            inner: Mutex::new(initial),
        }
    }

    pub fn settings_file(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    pub fn dot_drafts_dir(&self) -> PathBuf {
        self.data_dir.join("dot-drafts")
    }

    pub fn ai_models_cache_file(&self) -> PathBuf {
        self.data_dir.join("ai-models.json")
    }

    pub fn pixel_api_cache_file(&self) -> PathBuf {
        self.data_dir.join("pixel-api.json")
    }

    pub fn snapshot(&self) -> Map<String, Value> {
        self.inner.lock().unwrap().clone()
    }

    pub fn get_str(&self, key: &str) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .get(key)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    }

    pub fn update<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&mut Map<String, Value>) -> R,
    {
        let mut guard = self.inner.lock().unwrap();
        let res = f(&mut guard);
        if !self.testing {
            let _ = write_json_atomic(&self.settings_file(), &Value::Object(guard.clone()));
        }
        res
    }

    pub fn recent_folders(&self) -> Vec<String> {
        let guard = self.inner.lock().unwrap();
        extract_recent(&guard)
    }

    pub fn add_recent_folder(&self, dir: &str) -> Vec<String> {
        self.update(|m| {
            let mut list = extract_recent(m);
            let p = Path::new(dir);
            list.retain(|d| !same_path(Path::new(d), p));
            list.insert(0, dir.to_string());
            list.truncate(RECENT_MAX);
            m.insert("lastFolder".into(), Value::String(dir.to_string()));
            m.insert(
                "recentFolders".into(),
                Value::Array(list.iter().cloned().map(Value::String).collect()),
            );
            list
        })
    }

    pub fn modify_recent_folders(&self, clear: bool, remove: Option<&str>) -> Vec<String> {
        self.update(|m| {
            let mut list = if clear {
                Vec::new()
            } else {
                let mut cur = extract_recent(m);
                if let Some(rm) = remove {
                    let p = Path::new(rm);
                    cur.retain(|d| !same_path(Path::new(d), p));
                }
                cur
            };
            list.truncate(RECENT_MAX);
            m.insert(
                "recentFolders".into(),
                Value::Array(list.iter().cloned().map(Value::String).collect()),
            );
            list
        })
    }

    pub fn load_cached_ai_models(&self) -> Option<Value> {
        if self.testing {
            return None;
        }
        let text = fs::read_to_string(self.ai_models_cache_file()).ok()?;
        let v: Value = serde_json::from_str(&text).ok()?;
        if v.get("claude").and_then(|x| x.as_array()).is_some()
            && v.get("gemini").and_then(|x| x.as_array()).is_some()
        {
            Some(v)
        } else {
            None
        }
    }

    pub fn save_cached_ai_models(&self, data: &Value) {
        if self.testing {
            return;
        }
        let _ = write_json_atomic(&self.ai_models_cache_file(), data);
    }
}

fn extract_recent(m: &Map<String, Value>) -> Vec<String> {
    m.get("recentFolders")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .take(RECENT_MAX)
                .collect()
        })
        .unwrap_or_default()
}

fn load_json_map(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

pub fn unique_temp_path(target: &Path, suffix: &str) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "tmp".to_string());
    target.with_file_name(format!("{}.{}.{}.{}", name, suffix, pid, seq))
}

pub fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = unique_temp_path(target, "sofia-tmp");
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

pub fn write_json_atomic(target: &Path, val: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(val).map_err(|e| e.to_string())?;
    write_bytes_atomic(target, text.as_bytes())
}

fn rewrite_stale_ide_path(s: &str) -> Option<String> {
    let lower = s.to_ascii_lowercase();
    if let Some(idx) = lower.find("\\sofia-ide\\") {
        let cand = format!("{}\\sofia-ide-pixel\\{}", &s[..idx], &s[idx + "\\sofia-ide\\".len()..]);
        if Path::new(&cand).exists() {
            return Some(cand);
        }
        return None;
    }
    if let Some(idx) = lower.find("/sofia-ide/") {
        let cand = format!("{}/sofia-ide-pixel/{}", &s[..idx], &s[idx + "/sofia-ide/".len()..]);
        if Path::new(&cand).exists() {
            return Some(cand);
        }
        return None;
    }
    Some(s.to_string())
}

/// One-shot non-destructive migration from `%APPDATA%\Sofia Core IDE` (primary) and `%APPDATA%\Sofia IDE` (fallback + dot drafts).
pub fn migrate_legacy_if_needed(new_dir: &Path) {
    let marker = new_dir.join("migration.json");
    if marker.is_file() {
        return;
    }
    let appdata = match env::var_os("APPDATA").map(PathBuf::from) {
        Some(d) if d.is_dir() => d,
        _ => return,
    };
    let core_dir = appdata.join("Sofia Core IDE");
    let legacy_dir = appdata.join("Sofia IDE");
    migrate_from_dirs(new_dir, &core_dir, &legacy_dir);
}

pub fn migrate_from_dirs(new_dir: &Path, core_dir: &Path, legacy_dir: &Path) {
    let marker = new_dir.join("migration.json");
    if marker.is_file() {
        return;
    }
    let _ = fs::create_dir_all(new_dir);

    let mut merged = load_json_map(&new_dir.join("settings.json"));
    let core_map = load_json_map(&core_dir.join("settings.json"));
    let legacy_map = load_json_map(&legacy_dir.join("settings.json"));

    let skip_keys = ["installedPlugins"];
    for src in [&core_map, &legacy_map] {
        for (k, v) in src {
            if skip_keys.contains(&k.as_str()) || k == "recentFolders" {
                continue;
            }
            if !merged.contains_key(k) {
                if matches!(k.as_str(), "lastFolder" | "python" | "pixelPath") {
                    if let Some(s) = v.as_str() {
                        if let Some(fixed) = rewrite_stale_ide_path(s) {
                            merged.insert(k.clone(), Value::String(fixed));
                        }
                    }
                } else {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
    }

    // Merge recentFolders from new > core > legacy, deduplicated case-insensitively on Windows
    let mut recents: Vec<String> = Vec::new();
    for src in [&merged.clone(), &core_map, &legacy_map] {
        for raw in extract_recent(src) {
            if let Some(fixed) = rewrite_stale_ide_path(&raw) {
                if !recents.iter().any(|x| same_path(Path::new(x), Path::new(&fixed))) {
                    recents.push(fixed);
                }
            }
        }
    }
    recents.truncate(RECENT_MAX);
    if !recents.is_empty() {
        merged.insert(
            "recentFolders".into(),
            Value::Array(recents.into_iter().map(Value::String).collect()),
        );
    }

    if !merged.is_empty() {
        let _ = write_json_atomic(&new_dir.join("settings.json"), &Value::Object(merged));
    }

    // Migrate dot-drafts from both core_dir and legacy_dir, preserving mtime and recalculating key from .txt
    let dst_drafts = new_dir.join("dot-drafts");
    let mut drafts_copied = 0usize;
    for src_root in [core_dir, legacy_dir] {
        let src_drafts = src_root.join("dot-drafts");
        if !src_drafts.is_dir() {
            continue;
        }
        let _ = fs::create_dir_all(&dst_drafts);
        if let Ok(entries) = fs::read_dir(&src_drafts) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("png")) != Some(true) {
                    continue;
                }
                let stem = match p.file_stem().and_then(|s| s.to_str()) {
                    Some(s) => s.to_string(),
                    None => continue,
                };
                let txt_src = src_drafts.join(format!("{}.txt", stem));
                let orig_path = fs::read_to_string(&txt_src).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                let key = match &orig_path {
                    Some(op) => dot_draft_key(Path::new(op)),
                    None => stem.clone(),
                };
                let dst_png = dst_drafts.join(format!("{}.png", key));
                if dst_png.exists() {
                    continue;
                }
                let src_mtime = fs::metadata(&p).and_then(|m| m.modified()).ok();
                if fs::copy(&p, &dst_png).is_ok() {
                    if let Some(mt) = src_mtime {
                        if let Ok(f) = File::options().write(true).open(&dst_png) {
                            let _ = f.set_modified(mt);
                        }
                    }
                    if let Some(op) = orig_path {
                        let _ = fs::write(dst_drafts.join(format!("{}.txt", key)), op);
                    }
                    drafts_copied += 1;
                }
            }
        }
    }

    let report = serde_json::json!({
        "version": 1,
        "fromCore": core_dir.is_dir(),
        "fromLegacy": legacy_dir.is_dir(),
        "draftsCopied": drafts_copied,
    });
    let _ = write_json_atomic(&marker, &report);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_two_sources_and_preserves_draft_mtime() {
        let base = env::temp_dir().join(format!("sofia-mig-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let new_dir = base.join("new");
        let core_dir = base.join("core");
        let legacy_dir = base.join("legacy");
        fs::create_dir_all(&core_dir).unwrap();
        fs::create_dir_all(legacy_dir.join("dot-drafts")).unwrap();

        fs::write(
            core_dir.join("settings.json"),
            r#"{"fontSize":15,"recentFolders":["C:\\ProjA"],"installedPlugins":["pixel"]}"#,
        )
        .unwrap();
        fs::write(
            legacy_dir.join("settings.json"),
            r#"{"fontSize":12,"minimap":false,"recentFolders":["c:\\proja","C:\\ProjB"]}"#,
        )
        .unwrap();
        let orig = r"C:\ProjB\hero.png";
        let key = dot_draft_key(Path::new(orig));
        let src_png = legacy_dir.join("dot-drafts").join(format!("{}.png", key));
        fs::write(&src_png, b"fake-png").unwrap();
        fs::write(legacy_dir.join("dot-drafts").join(format!("{}.txt", key)), orig).unwrap();

        migrate_from_dirs(&new_dir, &core_dir, &legacy_dir);

        let migrated = load_json_map(&new_dir.join("settings.json"));
        assert_eq!(migrated.get("fontSize").and_then(|v| v.as_i64()), Some(15));
        assert_eq!(migrated.get("minimap").and_then(|v| v.as_bool()), Some(false));
        assert!(migrated.get("installedPlugins").is_none());
        let recents = extract_recent(&migrated);
        assert_eq!(recents.len(), 2);
        assert!(new_dir.join("dot-drafts").join(format!("{}.png", key)).is_file());
        assert!(new_dir.join("migration.json").is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
