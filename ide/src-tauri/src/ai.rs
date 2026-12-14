//! AI panel runner: Claude Code, Gemini CLI / Antigravity (`agy`), and Codex CLI.
//! - Resolves native binaries or `node.exe <entry.js>` directly (never passes user prompts through `cmd.exe /c`).
//! - Enforces UTF-16 24,000 code unit limit for `agy --print=...` and CreateProcessW 32,767 limit.
//! - Validates image attachments (max 4, 5 MiB each, PNG/JPEG/GIF/WEBP magic bytes) with RAII temp cleanup.
//! - Parses Claude, Gemini, `agy`, and Codex stream-json / JSONL into unified `ai:event` payloads.

use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::paths::{resolve_lexical, PixelPaths};
#[cfg(windows)]
use crate::runcore::WinJob;
use crate::runcore::{kill_pid_tree, CREATE_NO_WINDOW};

pub const AI_IMAGE_MAX_COUNT: usize = 4;
pub const AI_IMAGE_MAX_BYTES: usize = 5 * 1024 * 1024;
const AGY_MAX_UTF16_UNITS: usize = 24_000;
const WIN_MAX_CMDLINE_UTF16: usize = 32_000;

pub fn default_claude_models() -> Value {
    json!([
        { "id": "sonnet", "label": "Sonnet (최신)" },
        { "id": "opus", "label": "Opus (최신)" },
        { "id": "haiku", "label": "Haiku (최신)" }
    ])
}

pub fn default_gemini_models() -> Value {
    json!([
        { "id": "", "label": "자동 (최신 기본)" },
        { "id": "pro", "label": "Gemini Pro (최신)" },
        { "id": "flash", "label": "Gemini Flash (최신)" },
        { "id": "flash-lite", "label": "Gemini Flash-Lite (최신)" }
    ])
}

pub fn default_agy_models() -> Value {
    json!([{ "id": "", "label": "자동 (최신 기본)" }])
}

pub fn default_codex_models() -> Value {
    json!([{ "id": "", "label": "자동 (codex 설정)" }])
}

#[derive(Debug, Clone)]
pub struct CliExe {
    pub cmd: String,
    pub pre: Vec<String>,
    pub kind: String, // "claude" | "gemini" | "agy" | "codex"
}

fn is_file(p: &Path) -> bool {
    p.is_file()
}

pub fn find_node() -> Option<String> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand.to_string_lossy().into_owned());
            }
        }
    }
    #[cfg(windows)]
    {
        for p in [
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Program Files (x86)\nodejs\node.exe",
        ] {
            if Path::new(p).is_file() {
                return Some(p.to_string());
            }
        }
    }
    None
}

/// Safely resolves an npm `.cmd` shim to `(node.exe, [entry.js])` so prompts NEVER go through `cmd.exe`.
fn resolve_npm_cmd_shim(cmd_path: &Path) -> Option<(String, Vec<String>)> {
    let text = fs::read_to_string(cmd_path).ok()?;
    let parent = cmd_path.parent()?;
    let re = Regex::new(r#""%(?:dp0|~dp0)%\\([^"]+\.(?:c?js|mjs))""#).ok()?;
    let cap = re.captures(&text)?;
    let rel = cap[1].replace('\\', std::path::MAIN_SEPARATOR_STR);
    let entry = resolve_lexical(&parent.join(rel));
    if !entry.is_file() {
        return None;
    }
    let node = find_node()?;
    Some((node, vec![entry.to_string_lossy().into_owned()]))
}

fn wrap_given_exe(given: &str, kind: &str) -> Option<CliExe> {
    let p = Path::new(given);
    if !p.exists() {
        return None;
    }
    let lower = given.to_ascii_lowercase();
    if lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs") {
        let node = find_node()?;
        return Some(CliExe {
            cmd: node,
            pre: vec![given.to_string()],
            kind: kind.to_string(),
        });
    }
    if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let (node, pre) = resolve_npm_cmd_shim(p)?;
        return Some(CliExe {
            cmd: node,
            pre,
            kind: kind.to_string(),
        });
    }
    Some(CliExe {
        cmd: given.to_string(),
        pre: Vec::new(),
        kind: kind.to_string(),
    })
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn find_claude(setting: Option<&str>) -> Option<CliExe> {
    if let Some(given) = setting
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or_else(|| env::var("SOFIA_CLAUDE_EXE").ok().filter(|s| !s.trim().is_empty()))
    {
        return wrap_given_exe(&given, "claude");
    }
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut places: Vec<PathBuf> = Vec::new();
    if let Some(ad) = env::var_os("APPDATA").map(PathBuf::from) {
        places.push(
            ad.join("npm")
                .join("node_modules")
                .join("@anthropic-ai")
                .join("claude-code")
                .join("bin")
                .join(exe),
        );
    }
    if let Some(home) = home_dir() {
        places.push(home.join(".local").join("bin").join(exe));
        places.push(home.join(".claude").join("local").join(exe));
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            places.push(dir.join(exe));
        }
    }
    places.into_iter().find(|p| is_file(p)).map(|p| CliExe {
        cmd: p.to_string_lossy().into_owned(),
        pre: Vec::new(),
        kind: "claude".into(),
    })
}

pub fn find_gemini(setting: Option<&str>) -> Option<CliExe> {
    if let Some(given) = setting
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or_else(|| env::var("SOFIA_GEMINI_EXE").ok().filter(|s| !s.trim().is_empty()))
    {
        let base = Path::new(&given)
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let agy_re = Regex::new(r"(^|[-_.])agy(\.|[-_]|$)").unwrap();
        let kind = if agy_re.is_match(&base) { "agy" } else { "gemini" };
        return wrap_given_exe(&given, kind);
    }

    // 1) @google/gemini-cli via node.exe directly
    if let Some(ad) = env::var_os("APPDATA").map(PathBuf::from) {
        let pkg = ad.join("npm").join("node_modules").join("@google").join("gemini-cli");
        for rel in [Path::new("dist").join("index.js"), Path::new("bundle").join("gemini.js")] {
            let js = pkg.join(rel);
            if is_file(&js) {
                if let Some(node) = find_node() {
                    return Some(CliExe {
                        cmd: node,
                        pre: vec![js.to_string_lossy().into_owned()],
                        kind: "gemini".into(),
                    });
                }
            }
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        let names: &[&str] = if cfg!(windows) { &["gemini.exe", "gemini.cmd"] } else { &["gemini"] };
        for dir in env::split_paths(&path_var) {
            for name in names {
                let full = dir.join(name);
                if is_file(&full) {
                    if let Some(e) = wrap_given_exe(&full.to_string_lossy(), "gemini") {
                        return Some(e);
                    }
                }
            }
        }
    }

    // 2) Antigravity CLI (agy)
    let agy_exe = if cfg!(windows) { "agy.exe" } else { "agy" };
    let mut agy_places: Vec<PathBuf> = Vec::new();
    if let Some(lad) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        agy_places.push(lad.join("agy").join("bin").join(agy_exe));
    }
    if let Some(home) = home_dir() {
        agy_places.push(home.join(".local").join("bin").join(agy_exe));
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            agy_places.push(dir.join(agy_exe));
        }
    }
    agy_places.into_iter().find(|p| is_file(p)).map(|p| CliExe {
        cmd: p.to_string_lossy().into_owned(),
        pre: Vec::new(),
        kind: "agy".into(),
    })
}

pub fn find_codex(setting: Option<&str>) -> Option<CliExe> {
    if let Some(given) = setting
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or_else(|| env::var("SOFIA_CODEX_EXE").ok().filter(|s| !s.trim().is_empty()))
    {
        return wrap_given_exe(&given, "codex");
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(ad) = env::var_os("APPDATA").map(PathBuf::from) {
        roots.push(ad.join("npm").join("node_modules"));
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            roots.push(dir.join("node_modules"));
        }
    }
    for root in roots {
        let js = root.join("@openai").join("codex").join("bin").join("codex.js");
        if is_file(&js) {
            if let Some(node) = find_node() {
                return Some(CliExe {
                    cmd: node,
                    pre: vec![js.to_string_lossy().into_owned()],
                    kind: "codex".into(),
                });
            }
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        let names: &[&str] = if cfg!(windows) { &["codex.exe", "codex.cmd"] } else { &["codex"] };
        for dir in env::split_paths(&path_var) {
            for name in names {
                let full = dir.join(name);
                if is_file(&full) {
                    if let Some(e) = wrap_given_exe(&full.to_string_lossy(), "codex") {
                        return Some(e);
                    }
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------- Model listing & parsers

fn exec_text_timeout(cmd: &str, args: &[String], timeout: Duration) -> (i32, String, String) {
    let mut c = Command::new(cmd);
    c.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => return (-1, String::new(), e.to_string()),
    };
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let t_out = thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stdout {
            let _ = std::io::Read::read_to_string(&mut r, &mut s);
        }
        s
    });
    let t_err = thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stderr {
            let _ = std::io::Read::read_to_string(&mut r, &mut s);
        }
        s
    });

    let deadline = Instant::now() + timeout;
    let code = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_pid_tree(pid);
                    let _ = child.wait();
                    break -1;
                }
                thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break -1,
        }
    };
    let out = t_out.join().unwrap_or_default();
    let err = t_err.join().unwrap_or_default();
    (code, out, err)
}

pub fn parse_claude_help_models(text: &str) -> Vec<Value> {
    let mut out = vec![
        json!({ "id": "sonnet", "label": "Sonnet (최신)" }),
        json!({ "id": "opus", "label": "Opus (최신)" }),
        json!({ "id": "haiku", "label": "Haiku (최신)" }),
    ];
    let mut seen: std::collections::HashSet<String> = ["sonnet", "opus", "haiku"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    if let Ok(re) = Regex::new(r"--model\s+<[^>]+>([\s\S]*?)(?:\r?\n\s{2,}-|\r?\n[A-Z][a-z]+:|$)") {
        if let Some(cap) = re.captures(text) {
            let alias_re = Regex::new(r"'([a-z][a-z0-9._-]{1,30})'").unwrap();
            for hit in alias_re.captures_iter(&cap[1]) {
                let id = hit[1].to_string();
                if seen.insert(id.clone()) {
                    let mut chars = id.chars();
                    let label = match chars.next() {
                        Some(f) => format!("{}{} (최신)", f.to_ascii_uppercase(), chars.as_str()),
                        None => id.clone(),
                    };
                    out.push(json!({ "id": id, "label": label }));
                }
            }
        }
    }
    out
}

pub fn parse_agy_models(text: &str) -> Vec<Value> {
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let id_re = Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]+$").unwrap();
    let sp_re = Regex::new(r"^([A-Za-z0-9][A-Za-z0-9._:-]+)\s{2,}(.+)$").unwrap();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.to_ascii_lowercase().starts_with("fetching") {
            continue;
        }
        let (id, label) = if let Some(tab) = line.find('\t') {
            (line[..tab].trim().to_string(), line[tab + 1..].trim().to_string())
        } else if let Some(cap) = sp_re.captures(line) {
            (cap[1].trim().to_string(), cap[2].trim().to_string())
        } else {
            continue;
        };
        if id.is_empty()
            || !id_re.is_match(&id)
            || id.to_ascii_lowercase().starts_with("claude-")
            || id.to_ascii_lowercase().starts_with("claude_")
            || !seen.insert(id.clone())
        {
            continue;
        }
        items.push(json!({ "id": id, "label": if label.is_empty() { id.clone() } else { label } }));
    }
    items
}

pub fn parse_codex_models(text: &str) -> Vec<Value> {
    let start = match text.find('{') {
        Some(i) => i,
        None => return Vec::new(),
    };
    let j: Value = match serde_json::from_str(&text[start..]) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let models = match j.get("models").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return Vec::new(),
    };
    let id_re = Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$").unwrap();
    let eff_re = Regex::new(r"^[a-z]+$").unwrap();
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in models {
        let id = m.get("slug").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() || !id_re.is_match(id) || !seen.insert(id.to_string()) {
            continue;
        }
        if let Some(vis) = m.get("visibility").and_then(|v| v.as_str()) {
            if !vis.is_empty() && vis != "list" {
                continue;
            }
        }
        let efforts: Vec<String> = m
            .get("supported_reasoning_levels")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|l| l.get("effort").and_then(|e| e.as_str()))
                    .filter(|e| eff_re.is_match(e))
                    .map(|e| e.to_string())
                    .collect()
            })
            .unwrap_or_default();
        let label = m
            .get("display_name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let default_effort = m
            .get("default_reasoning_level")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        items.push(json!({
            "id": id,
            "label": label,
            "efforts": efforts,
            "defaultEffort": default_effort,
        }));
    }
    items
}

pub fn list_all_models(
    claude_path: Option<&str>,
    gemini_path: Option<&str>,
    codex_path: Option<&str>,
) -> Value {
    let claude_exe = find_claude(claude_path);
    let gemini_exe = find_gemini(gemini_path);
    let codex_exe = find_codex(codex_path);
    let gemini_kind = gemini_exe.as_ref().map(|e| e.kind.clone());

    let h_claude = thread::spawn(move || match claude_exe {
        Some(exe) => {
            let mut args = exe.pre;
            args.push("--help".into());
            let (_, out, err) = exec_text_timeout(&exe.cmd, &args, Duration::from_secs(6));
            Value::Array(parse_claude_help_models(&format!("{}\n{}", out, err)))
        }
        None => default_claude_models(),
    });
    let h_gemini = thread::spawn(move || match gemini_exe {
        Some(exe) if exe.kind == "agy" => {
            let mut args = exe.pre;
            args.push("models".into());
            let (_, out, _) = exec_text_timeout(&exe.cmd, &args, Duration::from_secs(12));
            let parsed = parse_agy_models(&out);
            if parsed.is_empty() {
                default_agy_models()
            } else {
                let mut v = vec![json!({ "id": "", "label": "자동 (최신 기본)" })];
                v.extend(parsed);
                Value::Array(v)
            }
        }
        _ => default_gemini_models(),
    });
    let h_codex = thread::spawn(move || match codex_exe {
        Some(exe) => {
            let mut args = exe.pre;
            args.push("debug".into());
            args.push("models".into());
            let (_, out, _) = exec_text_timeout(&exe.cmd, &args, Duration::from_secs(20));
            let parsed = parse_codex_models(&out);
            if parsed.is_empty() {
                default_codex_models()
            } else {
                let mut v = vec![json!({ "id": "", "label": "자동 (codex 설정)" })];
                v.extend(parsed);
                Value::Array(v)
            }
        }
        None => default_codex_models(),
    });

    let updated_at = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    json!({
        "claude": h_claude.join().unwrap_or_else(|_| default_claude_models()),
        "gemini": h_gemini.join().unwrap_or_else(|_| default_gemini_models()),
        "codex": h_codex.join().unwrap_or_else(|_| default_codex_models()),
        "geminiKind": gemini_kind,
        "updatedAt": updated_at,
    })
}

// ---------------------------------------------------------------- Prompt, Tools, Image validation

pub fn read_rule(dir: &Path) -> String {
    let p = resolve_lexical(dir).to_string_lossy().replace('\\', "/");
    let re = Regex::new(r"^([A-Za-z]):/(.*)$").unwrap();
    if let Some(cap) = re.captures(&p) {
        format!("Read(//{}/{}/**)", cap[1].to_ascii_lowercase(), &cap[2])
    } else {
        format!("Read(/{}/**)", p)
    }
}

pub fn system_prompt(folder: &Path, paths: &PixelPaths) -> String {
    let doc_cands = [
        paths.core_docs_root.join("언어명세.md"),
        paths.core_docs_root.join("표준함수.md"),
        paths.core_docs_root.join("표준함수모듈.md"),
        paths.pixel_spec.clone(),
        paths.pixel_guide.clone(),
    ];
    let mut lines = vec![
        "너는 Sofia IDE의 AI 창에서 일하는 도우미다. 사용자가 IDE에서 연 프로젝트 폴더가 작업 폴더다.".to_string(),
        format!("작업 폴더: {}", folder.display()),
        "- 프로젝트는 SofiaScript(.sf, Lua를 닮은 언어) 프로그램이다. 문법과 모듈이 헷갈리면 추측하지 말고 아래 설명서를 읽는다(읽기만 된다).".to_string(),
    ];
    for d in doc_cands {
        if d.is_file() {
            lines.push(format!("  - {}", d.display()));
        }
    }
    if paths.sofia_ex.is_dir() {
        lines.push(format!("  - Sofia 예제: {}", paths.sofia_ex.display()));
    }
    if paths.pixel_examples.is_dir() {
        lines.push(format!("  - Pixel 예제: {}", paths.pixel_examples.display()));
    }
    lines.push("- 파일은 작업 폴더 안에서만 만들고 고친다. 사용자가 고쳐 달라고 하면 설명만 하지 말고 파일에 바로 반영한다.".into());
    lines.push("- IDE가 고친 파일을 다시 읽어 편집기에 보여 준다. 답에는 무엇을 바꿨는지 짧게 쓴다.".into());
    lines.push("- 사용자에게는 한국어로 답한다.".into());
    lines.join("\n")
}

pub fn codex_command_text(cmd: &str) -> String {
    let s = cmd.trim();
    let unq = |t: &str| -> String {
        let tr = t.trim();
        if tr.len() >= 2
            && ((tr.starts_with('\'') && tr.ends_with('\'')) || (tr.starts_with('"') && tr.ends_with('"')))
        {
            tr[1..tr.len() - 1].to_string()
        } else {
            tr.to_string()
        }
    };
    let ps_re = Regex::new(r#"(?is)^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?(?:\s+-\w+)*\s+-Command\s+(.+)$"#).unwrap();
    if let Some(cap) = ps_re.captures(s) {
        return unq(&cap[1]);
    }
    let sh_re = Regex::new(r#"(?is)^"?(?:\S*[\\/])?(?:ba|z)?sh(?:\.exe)?"?\s+-l?c\s+(.+)$"#).unwrap();
    if let Some(cap) = sh_re.captures(s) {
        return unq(&cap[1]);
    }
    s.to_string()
}

fn tool_alias(raw: &str) -> &str {
    match raw.to_ascii_lowercase().as_str() {
        "read_file" | "view_file" => "Read",
        "edit_file" | "replace" | "replace_file_content" | "multi_replace_file_content" => "Edit",
        "write_file" | "write_to_file" | "create_file" => "Write",
        "glob" | "list_directory" | "list_dir" | "find_by_name" => "Glob",
        "grep" | "search_file_content" | "grep_search" => "Grep",
        "run_shell_command" | "run_command" | "shell" | "execute_command" => "Bash",
        "web_fetch" | "read_url_content" => "WebFetch",
        "google_web_search" | "search_web" => "WebSearch",
        _ => raw,
    }
}

fn is_write_tool(name: &str) -> bool {
    matches!(name, "Edit" | "Write" | "MultiEdit" | "NotebookEdit")
}

fn normalize_tool(raw_name: &str, raw_input: &Value, folder: &Path) -> (String, Map<String, Value>) {
    let name = if raw_name.is_empty() {
        "tool".to_string()
    } else {
        tool_alias(raw_name).to_string()
    };
    let mut input: Map<String, Value> = match raw_input {
        Value::Object(m) => m.clone(),
        Value::String(s) => serde_json::from_str::<Value>(s)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        _ => Map::new(),
    };
    let raw_file = ["file_path", "notebook_path", "path", "Path", "TargetFile", "AbsolutePath"]
        .iter()
        .find_map(|k| input.get(*k).and_then(|v| v.as_str()))
        .map(|s| s.to_string());
    if let Some(rf) = raw_file {
        if !rf.is_empty() {
            let p = Path::new(&rf);
            let abs = if p.is_absolute() {
                resolve_lexical(p)
            } else {
                resolve_lexical(&folder.join(p))
            };
            input.insert("file_path".into(), Value::String(abs.to_string_lossy().into_owned()));
        }
    }
    if !input.contains_key("command") {
        if let Some(v) = input.get("CommandLine").or_else(|| input.get("cmd")).cloned() {
            input.insert("command".into(), v);
        }
    }
    if !input.contains_key("pattern") {
        if let Some(v) = input
            .get("Pattern")
            .or_else(|| input.get("Query"))
            .or_else(|| input.get("query"))
            .cloned()
        {
            input.insert("pattern".into(), v);
        }
    }
    if !input.contains_key("url") {
        if let Some(v) = input.get("Url").cloned() {
            input.insert("url".into(), v);
        }
    }
    if !input.contains_key("query") {
        if let Some(v) = input.get("Query").cloned() {
            input.insert("query".into(), v);
        }
    }
    (name, input)
}

pub fn parse_images(images: &[String]) -> Result<Vec<(String, Vec<u8>)>, String> {
    if images.len() > AI_IMAGE_MAX_COUNT {
        return Err("첨부할 그림이 너무 많습니다.".into());
    }
    let re = Regex::new(r"^data:image/(png|jpeg|webp|gif);base64,").unwrap();
    let max_b64 = ((AI_IMAGE_MAX_BYTES + 2) / 3) * 4;
    let mut out = Vec::with_capacity(images.len());
    for url in images {
        let cap = re
            .captures(url)
            .ok_or_else(|| "그림의 형식이나 크기를 확인해 주세요.".to_string())?;
        let prefix_len = cap.get(0).unwrap().end();
        if url.len() - prefix_len > max_b64 {
            return Err("그림의 형식이나 크기를 확인해 주세요.".into());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&url[prefix_len..])
            .map_err(|_| "첨부한 그림을 읽을 수 없습니다.".to_string())?;
        if bytes.len() > AI_IMAGE_MAX_BYTES {
            return Err("첨부한 그림을 읽을 수 없습니다.".into());
        }
        let ty = &cap[1];
        let valid = match ty {
            "png" => bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            "jpeg" => bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff,
            "gif" => bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a"),
            "webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
            _ => false,
        };
        if !valid {
            return Err("첨부한 그림을 읽을 수 없습니다.".into());
        }
        out.push((ty.to_string(), bytes));
    }
    Ok(out)
}

struct TempImageGuard {
    dir: Option<PathBuf>,
    files: Vec<PathBuf>,
}

impl Drop for TempImageGuard {
    fn drop(&mut self) {
        for f in &self.files {
            let _ = fs::remove_file(f);
        }
        if let Some(d) = &self.dir {
            let _ = fs::remove_dir(d);
        }
    }
}

// ---------------------------------------------------------------- AiRunner

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiSendReq {
    pub provider: Option<String>,
    pub folder: Option<String>,
    pub text: Option<String>,
    pub images: Option<Vec<String>>,
    pub output_only: Option<bool>,
    pub fast: Option<bool>,
    pub session: Option<String>,
    pub allow_bash: Option<bool>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

struct ActiveAi {
    pid: u32,
    #[cfg(windows)]
    job: Option<WinJob>,
}

pub struct AiRunner {
    active: Mutex<Option<ActiveAi>>,
    stopped: Arc<AtomicBool>,
}

impl AiRunner {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
            stopped: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn is_busy(&self) -> bool {
        self.active.lock().unwrap().is_some()
    }

    pub fn stop(&self) -> bool {
        self.stopped.store(true, Ordering::SeqCst);
        let prev = self.active.lock().unwrap().take();
        if let Some(mut ac) = prev {
            #[cfg(windows)]
            if let Some(job) = ac.job.take() {
                job.terminate();
            }
            kill_pid_tree(ac.pid);
            true
        } else {
            false
        }
    }

    pub fn start<F>(
        self: &Arc<Self>,
        req: AiSendReq,
        default_model: String,
        claude_path: Option<String>,
        gemini_path: Option<String>,
        codex_path: Option<String>,
        paths: &PixelPaths,
        emit: F,
    ) -> Value
    where
        F: Fn(Value) + Send + Sync + 'static,
    {
        // Atomic busy check
        let mut active_guard = self.active.lock().unwrap();
        if active_guard.is_some() {
            return json!({ "error": "AI가 아직 앞의 요청을 하고 있습니다. 끝나거나 멈춘 뒤에 보내 주세요." });
        }

        let folder_str = match req.folder.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(f) => f,
            None => return json!({ "error": "먼저 프로젝트 폴더를 열어 주세요." }),
        };
        let folder = resolve_lexical(Path::new(folder_str));
        if !folder.is_dir() {
            return json!({ "error": "먼저 프로젝트 폴더를 열어 주세요." });
        }

        let provider = match req.provider.as_deref() {
            Some("gemini") => "gemini",
            Some("codex") => "codex",
            _ => "claude",
        };
        let output_only = req.output_only.unwrap_or(false);
        let fast = req.fast.unwrap_or(false);
        let allow_bash = if output_only { false } else { req.allow_bash.unwrap_or(false) };
        let mut session = if output_only { None } else { req.session.clone().filter(|s| !s.is_empty()) };
        let mut model = req.model.unwrap_or(default_model);
        let mut effort = if provider == "codex" {
            req.effort.unwrap_or_default()
        } else {
            String::new()
        };
        let mut stdin_text = req.text.unwrap_or_default();

        let docs_root = if paths.core_docs_root.join("pixel").is_dir() {
            paths.core_docs_root.clone()
        } else if paths.sofia_root.join("sofia-script").is_dir() {
            paths.sofia_root.clone()
        } else {
            paths.core_docs_root.clone()
        };

        let exe: CliExe;
        let label: &str;
        let mut args: Vec<String>;

        if provider == "codex" {
            label = "Codex";
            exe = match find_codex(codex_path.as_deref()) {
                Some(e) => e,
                None => {
                    return json!({
                        "error": "Codex CLI(codex)를 찾지 못했습니다. 설치: npm install -g @openai/codex, 그다음 터미널에서 codex를 한 번 실행해 로그인해 주세요."
                    });
                }
            };
            args = exe.pre.clone();
            args.push("exec".into());
            let sess_re = Regex::new(r"^[A-Za-z0-9_-]+$").unwrap();
            if session.as_deref().map(|s| !sess_re.is_match(s)).unwrap_or(false) {
                session = None;
            }
            if session.is_some() {
                args.push("resume".into());
            }
            let sandbox = if output_only {
                "read-only"
            } else if allow_bash {
                "danger-full-access"
            } else {
                "workspace-write"
            };
            args.extend([
                "--json".into(),
                "--skip-git-repo-check".into(),
                "-c".into(),
                format!("sandbox_mode={}", sandbox),
                "-c".into(),
                "approval_policy=never".into(),
            ]);
            if output_only
                && fast
                && (effort.is_empty() || matches!(effort.as_str(), "medium" | "high" | "xhigh"))
            {
                effort = "low".into();
            }
            let model_re = Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$").unwrap();
            if !model.is_empty() && model_re.is_match(&model) {
                args.push("-m".into());
                args.push(model.clone());
            }
            let eff_re = Regex::new(r"^[a-z]+$").unwrap();
            if !effort.is_empty() && eff_re.is_match(&effort) {
                args.push("-c".into());
                args.push(format!("model_reasoning_effort={}", effort));
            }
            if session.is_none() && !output_only {
                stdin_text = format!(
                    "[시스템 안내]\n{}\n[/시스템 안내]\n\n{}",
                    system_prompt(&folder, paths),
                    stdin_text
                );
            }
        } else if provider == "gemini" {
            label = "Gemini";
            exe = match find_gemini(gemini_path.as_deref()) {
                Some(e) => e,
                None => {
                    return json!({
                        "error": "Gemini CLI(gemini 또는 agy)를 찾지 못했습니다. 설치: npm install -g @google/gemini-cli (또는 Antigravity CLI agy 설치) 후 터미널에서 한 번 실행해 로그인해 주세요."
                    });
                }
            };
            let same_docs = output_only
                || resolve_lexical(&docs_root).to_string_lossy().to_lowercase()
                    == folder.to_string_lossy().to_lowercase();
            args = exe.pre.clone();
            if exe.kind == "agy" {
                let neon_re = Regex::new(r"^gemini-4-neon-(medium|high|xhigh)$").unwrap();
                if output_only && fast && neon_re.is_match(&model) {
                    model = "gemini-4-neon-low".into();
                }
                let mode = if output_only {
                    "plan"
                } else if allow_bash {
                    "auto"
                } else {
                    "accept-edits"
                };
                args.extend(["--output-format".into(), "stream-json".into(), "--mode".into(), mode.into()]);
                if !same_docs {
                    args.push("--add-dir".into());
                    args.push(docs_root.to_string_lossy().into_owned());
                }
            } else {
                let mode = if output_only {
                    "default"
                } else if allow_bash {
                    "yolo"
                } else {
                    "auto_edit"
                };
                args.extend([
                    "-p".into(),
                    "".into(),
                    "--output-format".into(),
                    "stream-json".into(),
                    "--approval-mode".into(),
                    mode.into(),
                ]);
                if !same_docs {
                    args.push("--include-directories".into());
                    args.push(docs_root.to_string_lossy().into_owned());
                }
            }
            if let Some(ref s) = session {
                args.push("--resume".into());
                args.push(s.clone());
            }
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.clone());
            }
            if session.is_none() && !output_only {
                stdin_text = format!(
                    "[시스템 안내]\n{}\n[/시스템 안내]\n\n{}",
                    system_prompt(&folder, paths),
                    stdin_text
                );
            }
        } else {
            label = "Claude Code";
            exe = match find_claude(claude_path.as_deref()) {
                Some(e) => e,
                None => {
                    return json!({
                        "error": "Claude Code(claude)를 찾지 못했습니다. 설치: npm install -g @anthropic-ai/claude-code, 그다음 터미널에서 claude를 한 번 실행해 로그인해 주세요."
                    });
                }
            };
            args = exe.pre.clone();
            args.extend([
                "-p".into(),
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
                "--include-partial-messages".into(),
            ]);
            if output_only {
                if fast && model.eq_ignore_ascii_case("opus") {
                    model = "sonnet".into();
                }
                args.extend(["--tools".into(), "".into(), "--no-session-persistence".into()]);
            } else {
                let mut allowed = vec![read_rule(&docs_root)];
                if allow_bash {
                    allowed.push("Bash".into());
                }
                args.extend([
                    "--permission-mode".into(),
                    "acceptEdits".into(),
                    "--allowedTools".into(),
                    allowed.join(","),
                    "--append-system-prompt".into(),
                    system_prompt(&folder, paths),
                ]);
            }
            if let Some(ref s) = session {
                args.push("--resume".into());
                args.push(s.clone());
            }
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.clone());
            }
        }

        // Image attachments
        let images_raw = req.images.unwrap_or_default();
        let parsed_imgs = match parse_images(&images_raw) {
            Ok(v) => v,
            Err(e) => return json!({ "error": e }),
        };
        let mut img_guard = TempImageGuard {
            dir: None,
            files: Vec::new(),
        };
        if !parsed_imgs.is_empty() && exe.kind == "claude" {
            let mut content: Vec<Value> = parsed_imgs
                .iter()
                .map(|(ty, bytes)| {
                    json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": format!("image/{}", ty),
                            "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                        }
                    })
                })
                .collect();
            content.push(json!({ "type": "text", "text": stdin_text }));
            args.push("--input-format".into());
            args.push("stream-json".into());
            stdin_text = format!(
                "{}\n",
                json!({ "type": "user", "message": { "role": "user", "content": content } })
            );
        } else if !parsed_imgs.is_empty() {
            let dir = env::temp_dir().join(format!(
                "sofia-ai-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            if let Err(e) = fs::create_dir_all(&dir) {
                return json!({ "error": format!("{}을(를) 시작하지 못했습니다: {}", label, e) });
            }
            img_guard.dir = Some(dir.clone());
            let mut file_strs = Vec::new();
            for (idx, (ty, bytes)) in parsed_imgs.iter().enumerate() {
                let fp = dir.join(format!("image-{}.{}", idx + 1, ty));
                match OpenOptions::new().write(true).create_new(true).open(&fp) {
                    Ok(mut f) => {
                        if let Err(e) = f.write_all(bytes) {
                            return json!({ "error": format!("{}을(를) 시작하지 못했습니다: {}", label, e) });
                        }
                    }
                    Err(e) => return json!({ "error": format!("{}을(를) 시작하지 못했습니다: {}", label, e) }),
                }
                let fs_str = fp.to_string_lossy().into_owned();
                if exe.kind == "codex" {
                    args.push("--image".into());
                    args.push(fs_str.clone());
                }
                file_strs.push(fs_str);
                img_guard.files.push(fp);
            }
            if provider == "gemini" {
                args.push(if exe.kind == "agy" { "--add-dir" } else { "--include-directories" }.into());
                args.push(dir.to_string_lossy().into_owned());
                let tool = if exe.kind == "agy" { "view_file" } else { "read_file" };
                stdin_text.push_str(&format!(
                    "\n\n[IDE 첨부 그림] {} 도구로 다음 그림을 순서대로 열어 확인하세요. 열 수 없으면 알려 주세요.\n{}",
                    tool,
                    file_strs.join("\n")
                ));
            }
        }

        if exe.kind == "codex" {
            if let Some(ref s) = session {
                args.push(s.clone());
            }
            args.push("-".into());
        } else if exe.kind == "agy" {
            if cfg!(windows) {
                let utf16_len = stdin_text.encode_utf16().count();
                let total_utf16: usize = exe.cmd.encode_utf16().count()
                    + args.iter().map(|a| a.encode_utf16().count() + 3).sum::<usize>()
                    + utf16_len
                    + 16;
                if utf16_len > AGY_MAX_UTF16_UNITS || total_utf16 > WIN_MAX_CMDLINE_UTF16 {
                    return json!({
                        "error": "Antigravity(agy)에는 요청을 명령줄로 보내서 너무 깁니다(약 24000자까지). 요청을 줄여 주세요."
                    });
                }
            }
            args.push(format!("--print={}", stdin_text));
            stdin_text.clear();
        }

        let mut cmd = Command::new(&exe.cmd);
        cmd.args(&args)
            .current_dir(&folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return json!({ "error": format!("{}을(를) 시작하지 못했습니다: {}", label, e) }),
        };

        let pid = child.id();
        #[cfg(windows)]
        let job = WinJob::new().map(|j| {
            j.assign_child(&child);
            j
        });

        self.stopped.store(false, Ordering::SeqCst);
        *active_guard = Some(ActiveAi {
            pid,
            #[cfg(windows)]
            job,
        });
        drop(active_guard);

        let mut stdin_pipe = child.stdin.take();
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        if let Some(mut s) = stdin_pipe.take() {
            let _ = s.write_all(stdin_text.as_bytes());
        }

        let runner_arc = Arc::clone(self);
        let stopped_arc = Arc::clone(&self.stopped);
        let provider_owned = provider.to_string();
        let kind_owned = exe.kind.clone();
        let folder_owned = folder.clone();
        let emit_arc = Arc::new(emit);

        thread::spawn(move || {
            let _guard = img_guard; // cleaned up automatically on thread exit
            let started = Instant::now();
            let err_handle = thread::spawn(move || {
                let mut err_s = String::new();
                if let Some(mut r) = stderr_pipe {
                    let _ = std::io::Read::read_to_string(&mut r, &mut err_s);
                }
                err_s
            });

            let mut st = ParseState {
                provider: provider_owned,
                output_only,
                folder: folder_owned,
                started,
                msg_id: "m0".into(),
                claude_msg_id: String::new(),
                msg_seq: 0,
                tool_seq: 0,
                saw_json: false,
                saw_text: false,
                saw_result: false,
                session_sent: false,
                last_error: String::new(),
                plain_buf: String::new(),
                denials: Vec::new(),
                tools: HashMap::new(),
            };

            if let Some(out) = stdout_pipe {
                let mut reader = BufReader::new(out);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 {
                        break;
                    }
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        parse_stream_line(trimmed, &mut st, emit_arc.as_ref());
                    }
                    line.clear();
                }
            }

            let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
            let stderr = err_handle.join().unwrap_or_default();
            let was_stopped = stopped_arc.load(Ordering::SeqCst);

            if st.provider == "gemini" && !st.saw_json && !st.plain_buf.trim().is_empty() {
                st.saw_text = true;
                emit_arc(json!({ "kind": "textFull", "msgId": st.msg_id, "text": st.plain_buf.trim() }));
            }
            if (st.provider == "gemini" || st.provider == "codex")
                && !st.saw_result
                && !was_stopped
                && code == 0
                && st.saw_text
            {
                emit_arc(json!({
                    "kind": "result",
                    "ok": true,
                    "text": "",
                    "ms": st.started.elapsed().as_millis() as u64,
                    "cost": 0,
                    "denials": []
                }));
            }

            {
                let mut g = runner_arc.active.lock().unwrap();
                if g.as_ref().map(|a| a.pid) == Some(pid) {
                    *g = None;
                }
            }

            let tail_err = if stderr.len() > 4000 {
                let mut idx = stderr.len() - 4000;
                while !stderr.is_char_boundary(idx) && idx < stderr.len() {
                    idx += 1;
                }
                stderr[idx..].to_string()
            } else {
                stderr
            };
            emit_arc(json!({
                "kind": "end",
                "code": code,
                "stderr": tail_err,
                "stopped": was_stopped,
            }));
        });

        json!({
            "started": true,
            "provider": provider,
            "kind": kind_owned,
            "model": model,
            "effort": effort,
        })
    }
}

struct ToolRecord {
    name: String,
    input: Map<String, Value>,
    done: bool,
}

struct ParseState {
    provider: String,
    output_only: bool,
    folder: PathBuf,
    started: Instant,
    msg_id: String,
    claude_msg_id: String,
    msg_seq: u64,
    tool_seq: u64,
    saw_json: bool,
    saw_text: bool,
    saw_result: bool,
    session_sent: bool,
    last_error: String,
    plain_buf: String,
    denials: Vec<Value>,
    tools: HashMap<String, ToolRecord>,
}

fn parse_stream_line<F: Fn(Value)>(text: &str, st: &mut ParseState, emit: &F) {
    let j: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => {
            if st.provider == "gemini" && !st.saw_json {
                if !st.plain_buf.is_empty() {
                    st.plain_buf.push('\n');
                }
                st.plain_buf.push_str(text);
            }
            return;
        }
    };
    st.saw_json = true;
    match st.provider.as_str() {
        "codex" => parse_codex_line(&j, st, emit),
        "gemini" => parse_gemini_line(&j, st, emit),
        _ => parse_claude_line(&j, st, emit),
    }
}

fn parse_claude_line<F: Fn(Value)>(j: &Value, st: &mut ParseState, emit: &F) {
    let ty = j.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if ty == "system" && j.get("subtype").and_then(|v| v.as_str()) == Some("init") {
        if let Some(sid) = j.get("session_id").and_then(|v| v.as_str()) {
            let model = j.get("model").and_then(|v| v.as_str()).unwrap_or("");
            emit(json!({ "kind": "session", "id": sid, "model": model }));
        }
    } else if ty == "stream_event" {
        if let Some(e) = j.get("event") {
            let ety = e.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ety == "message_start" {
                if let Some(id) = e.get("message").and_then(|m| m.get("id")).and_then(|v| v.as_str()) {
                    st.claude_msg_id = id.to_string();
                }
            } else if ety == "content_block_delta" {
                if let Some(d) = e.get("delta") {
                    if d.get("type").and_then(|v| v.as_str()) == Some("text_delta") {
                        if let Some(t) = d.get("text").and_then(|v| v.as_str()) {
                            emit(json!({ "kind": "text", "msgId": st.claude_msg_id, "text": t }));
                        }
                    }
                }
            }
        }
    } else if ty == "assistant" {
        if j.get("parent_tool_use_id").map(|v| !v.is_null()).unwrap_or(false) {
            return;
        }
        let msg_id = j
            .get("message")
            .and_then(|m| m.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if let Some(arr) = j.get("message").and_then(|m| m.get("content")).and_then(|v| v.as_array()) {
            for c in arr {
                let cty = c.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if cty == "text" {
                    if let Some(t) = c.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        emit(json!({ "kind": "textFull", "msgId": msg_id, "text": t }));
                    }
                } else if cty == "tool_use" {
                    let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let input = c.get("input").and_then(|v| v.as_object()).cloned().unwrap_or_default();
                    st.tools.insert(
                        id.clone(),
                        ToolRecord {
                            name: name.clone(),
                            input: input.clone(),
                            done: false,
                        },
                    );
                    emit(json!({ "kind": "tool", "id": id, "name": name, "input": input }));
                }
            }
        }
    } else if ty == "user" {
        if let Some(arr) = j.get("message").and_then(|m| m.get("content")).and_then(|v| v.as_array()) {
            for c in arr {
                if c.get("type").and_then(|v| v.as_str()) == Some("tool_result") {
                    if let Some(tid) = c.get("tool_use_id").and_then(|v| v.as_str()) {
                        if let Some(t) = st.tools.get(tid) {
                            let is_err = c.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false);
                            let file = if !is_err && is_write_tool(&t.name) {
                                t.input
                                    .get("file_path")
                                    .or_else(|| t.input.get("notebook_path"))
                                    .and_then(|v| v.as_str())
                                    .map(|s| Value::String(s.to_string()))
                                    .unwrap_or(Value::Null)
                            } else {
                                Value::Null
                            };
                            emit(json!({ "kind": "toolDone", "id": tid, "error": is_err, "file": file }));
                        }
                    }
                }
            }
        }
    } else if ty == "result" {
        st.saw_result = true;
        let is_err = j.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false);
        let sub = j.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
        let denials: Vec<Value> = j
            .get("permission_denials")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|d| {
                        json!({
                            "tool": d.get("tool_name").and_then(|v| v.as_str()).unwrap_or(""),
                            "input": d.get("tool_input").cloned().unwrap_or_else(|| json!({})),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        emit(json!({
            "kind": "result",
            "ok": !is_err && sub == "success",
            "text": j.get("result").and_then(|v| v.as_str()).unwrap_or(""),
            "ms": j.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0),
            "cost": j.get("total_cost_usd").and_then(|v| v.as_f64()).unwrap_or(0.0),
            "denials": denials,
        }));
        if let Some(sid) = j.get("session_id").and_then(|v| v.as_str()) {
            emit(json!({ "kind": "session", "id": sid }));
        }
    }
}

fn parse_codex_line<F: Fn(Value)>(j: &Value, st: &mut ParseState, emit: &F) {
    let ty = j.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if ty == "thread.started" {
        if let Some(tid) = j.get("thread_id").and_then(|v| v.as_str()) {
            st.session_sent = true;
            emit(json!({ "kind": "session", "id": tid, "model": "" }));
        }
        return;
    }
    if matches!(ty, "item.started" | "item.updated" | "item.completed") {
        let it = match j.get("item") {
            Some(v) => v,
            None => return,
        };
        let done = ty == "item.completed";
        let base = it
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                st.tool_seq += 1;
                format!("codex-{}", st.tool_seq)
            });
        let ity = it.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match ity {
            "agent_message" => {
                if let Some(txt) = it.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    if done || st.output_only {
                        st.saw_text = true;
                        let mid = if st.output_only {
                            it.get("id").and_then(|v| v.as_str()).unwrap_or("response").to_string()
                        } else {
                            st.msg_seq += 1;
                            format!("c{}", st.msg_seq)
                        };
                        emit(json!({ "kind": "textFull", "msgId": mid, "text": txt }));
                    }
                }
            }
            "command_execution" => {
                let cmd_txt = codex_command_text(it.get("command").and_then(|v| v.as_str()).unwrap_or(""));
                let mut input = Map::new();
                input.insert("command".into(), Value::String(cmd_txt.clone()));
                if !st.tools.contains_key(&base) {
                    st.tools.insert(
                        base.clone(),
                        ToolRecord {
                            name: "Bash".into(),
                            input: input.clone(),
                            done: false,
                        },
                    );
                    emit(json!({ "kind": "tool", "id": base, "name": "Bash", "input": input }));
                }
                if done {
                    let status = it.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    let declined = status == "declined";
                    if declined {
                        st.denials.push(json!({ "tool": "Bash", "input": { "command": cmd_txt } }));
                    }
                    let failed = declined
                        || status == "failed"
                        || it.get("exit_code").and_then(|v| v.as_i64()).map(|c| c != 0).unwrap_or(false);
                    if let Some(t) = st.tools.get_mut(&base) {
                        if !t.done {
                            t.done = true;
                            emit(json!({ "kind": "toolDone", "id": base, "error": failed, "file": Value::Null }));
                        }
                    }
                }
            }
            "file_change" => {
                if let Some(changes) = it.get("changes").and_then(|v| v.as_array()) {
                    let status = it.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    for (i, c) in changes.iter().enumerate() {
                        let cid = format!("{}:{}", base, i);
                        let raw_p = c.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let file = if raw_p.is_empty() {
                            String::new()
                        } else {
                            let p = Path::new(raw_p);
                            if p.is_absolute() {
                                resolve_lexical(p).to_string_lossy().into_owned()
                            } else {
                                resolve_lexical(&st.folder.join(p)).to_string_lossy().into_owned()
                            }
                        };
                        let name = match c.get("kind").and_then(|v| v.as_str()) {
                            Some("add") => "Write",
                            Some("delete") => "Delete",
                            _ => "Edit",
                        };
                        let mut input = Map::new();
                        if !file.is_empty() {
                            input.insert("file_path".into(), Value::String(file.clone()));
                        }
                        if !st.tools.contains_key(&cid) {
                            st.tools.insert(
                                cid.clone(),
                                ToolRecord {
                                    name: name.into(),
                                    input: input.clone(),
                                    done: false,
                                },
                            );
                            emit(json!({ "kind": "tool", "id": cid, "name": name, "input": input }));
                        }
                        if done {
                            if let Some(t) = st.tools.get_mut(&cid) {
                                if !t.done {
                                    t.done = true;
                                    let is_err = status == "failed" || status == "declined";
                                    let fval = if status == "completed" && !file.is_empty() {
                                        Value::String(file)
                                    } else {
                                        Value::Null
                                    };
                                    emit(json!({ "kind": "toolDone", "id": cid, "error": is_err, "file": fval }));
                                }
                            }
                        }
                    }
                }
            }
            "web_search" => {
                let q = it.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let mut input = Map::new();
                input.insert("query".into(), Value::String(q.into()));
                if !st.tools.contains_key(&base) {
                    st.tools.insert(base.clone(), ToolRecord { name: "WebSearch".into(), input: input.clone(), done: false });
                    emit(json!({ "kind": "tool", "id": base, "name": "WebSearch", "input": input }));
                }
                if done {
                    if let Some(t) = st.tools.get_mut(&base) {
                        if !t.done {
                            t.done = true;
                            emit(json!({ "kind": "toolDone", "id": base, "error": false, "file": Value::Null }));
                        }
                    }
                }
            }
            "error" => {
                if let Some(m) = it.get("message").and_then(|v| v.as_str()) {
                    st.last_error = m.to_string();
                }
            }
            _ => {}
        }
        return;
    }
    if ty == "turn.completed" {
        st.saw_result = true;
        emit(json!({
            "kind": "result",
            "ok": true,
            "text": "",
            "ms": st.started.elapsed().as_millis() as u64,
            "cost": 0,
            "denials": st.denials,
        }));
    } else if ty == "turn.failed" {
        st.saw_result = true;
        let msg = j
            .get("error")
            .and_then(|e| e.get("message").and_then(|v| v.as_str()).or_else(|| e.as_str()))
            .or_else(|| if !st.last_error.is_empty() { Some(st.last_error.as_str()) } else { None })
            .unwrap_or("Codex가 일을 끝내지 못했습니다.");
        emit(json!({
            "kind": "result",
            "ok": false,
            "text": msg,
            "ms": st.started.elapsed().as_millis() as u64,
            "cost": 0,
            "denials": st.denials,
        }));
    } else if ty == "error" {
        if let Some(m) = j
            .get("message")
            .and_then(|v| v.as_str())
            .or_else(|| j.get("error").and_then(|e| e.get("message")).and_then(|v| v.as_str()))
        {
            st.last_error = m.to_string();
        }
    }
}

fn parse_gemini_line<F: Fn(Value)>(j: &Value, st: &mut ParseState, emit: &F) {
    let emit_tool = |st: &mut ParseState, raw_id: Option<&str>, raw_name: &str, raw_input: &Value| -> String {
        let id = raw_id
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                st.tool_seq += 1;
                format!("gtool-{}", st.tool_seq)
            });
        if !st.tools.contains_key(&id) {
            let (name, input) = normalize_tool(raw_name, raw_input, &st.folder);
            st.tools.insert(
                id.clone(),
                ToolRecord {
                    name: name.clone(),
                    input: input.clone(),
                    done: false,
                },
            );
            emit(json!({ "kind": "tool", "id": id, "name": name, "input": input }));
            st.msg_seq += 1;
            st.msg_id = format!("m{}", st.msg_seq);
        }
        id
    };
    let finish_tool = |st: &mut ParseState, id: &str, is_err: bool| {
        if let Some(t) = st.tools.get_mut(id) {
            if !t.done {
                t.done = true;
                let file = if !is_err && is_write_tool(&t.name) {
                    t.input
                        .get("file_path")
                        .and_then(|v| v.as_str())
                        .map(|s| Value::String(s.to_string()))
                        .unwrap_or(Value::Null)
                } else {
                    Value::Null
                };
                emit(json!({ "kind": "toolDone", "id": id, "error": is_err, "file": file }));
            }
        }
    };

    // Antigravity CLI (agy)
    if let Some(ev) = j.get("event").and_then(|v| v.as_str()) {
        if ev == "init" {
            let cid = j
                .get("conversation_id")
                .or_else(|| j.get("session_id"))
                .or_else(|| j.get("init").and_then(|i| i.get("conversation_id").or_else(|| i.get("session_id"))))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let model = j
                .get("init")
                .and_then(|i| i.get("model"))
                .or_else(|| j.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !cid.is_empty() || !model.is_empty() {
                if !cid.is_empty() {
                    st.session_sent = true;
                }
                emit(json!({ "kind": "session", "id": cid, "model": model }));
            }
            return;
        }
        if ev == "step_update" {
            let u = match j.get("step_update") {
                Some(v) => v,
                None => return,
            };
            if let Some(cid) = u.get("conversation_id").and_then(|v| v.as_str()) {
                if !cid.is_empty() && !st.session_sent {
                    st.session_sent = true;
                    let model = u.get("model").and_then(|v| v.as_str()).unwrap_or("");
                    emit(json!({ "kind": "session", "id": cid, "model": model }));
                }
            }
            let step_type = u.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
            let delta = if step_type == "agent_response" {
                u.get("text_delta").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
            } else {
                None
            }
            .or_else(|| u.get("delta").and_then(|v| v.as_str()).filter(|s| !s.is_empty()));

            if let Some(d) = delta {
                st.saw_text = true;
                emit(json!({ "kind": "text", "msgId": st.msg_id, "text": d }));
            } else if let Some(t) = u.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                st.saw_text = true;
                emit(json!({ "kind": "textFull", "msgId": st.msg_id, "text": t }));
            } else if let Some(t) = u
                .get("response")
                .and_then(|r| r.get("text"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                st.saw_text = true;
                emit(json!({ "kind": "textFull", "msgId": st.msg_id, "text": t }));
            }

            let mut calls: Vec<Value> = Vec::new();
            if let Some(a) = u.get("tool_calls").and_then(|v| v.as_array()) {
                calls.extend(a.iter().cloned());
            }
            if let Some(a) = u.get("response").and_then(|r| r.get("tool_calls")).and_then(|v| v.as_array()) {
                calls.extend(a.iter().cloned());
            }
            if let Some(tc) = u.get("tool_call") {
                if !tc.is_null() {
                    calls.push(tc.clone());
                }
            } else if u.get("tool_name").is_some() || step_type == "tool_call" {
                let idx = u
                    .get("step_index")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(st.tool_seq);
                calls.push(json!({
                    "id": u.get("tool_id").and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_else(|| format!("step-{}", idx)),
                    "name": u.get("tool_name").or_else(|| u.get("name")).and_then(|v| v.as_str()).unwrap_or("tool"),
                    "input": u.get("parameters").or_else(|| u.get("input")).or_else(|| u.get("args")).cloned().unwrap_or(Value::Null),
                }));
            }
            let state_str = u
                .get("state")
                .or_else(|| u.get("status"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_uppercase();
            let done_state = matches!(state_str.as_str(), "DONE" | "COMPLETED" | "SUCCESS" | "ERROR" | "FAILED");
            let err_state = matches!(state_str.as_str(), "ERROR" | "FAILED");
            for tc in calls {
                let fn_obj = tc.get("function");
                let tid = tc.get("id").or_else(|| tc.get("tool_id")).and_then(|v| v.as_str());
                let tname = tc
                    .get("name")
                    .or_else(|| tc.get("tool_name"))
                    .or_else(|| fn_obj.and_then(|f| f.get("name")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                let tinput = tc
                    .get("input")
                    .or_else(|| tc.get("parameters"))
                    .or_else(|| tc.get("args"))
                    .or_else(|| fn_obj.and_then(|f| f.get("arguments")))
                    .unwrap_or(&Value::Null);
                let id = emit_tool(st, tid, tname, tinput);
                if done_state {
                    finish_tool(st, &id, err_state);
                }
            }
            return;
        }
        if ev == "result" {
            let r = j.get("result").unwrap_or(j);
            st.saw_result = true;
            let cid = r
                .get("conversation_id")
                .or_else(|| j.get("conversation_id"))
                .or_else(|| r.get("session_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !cid.is_empty() {
                st.session_sent = true;
                let model = r.get("model").and_then(|v| v.as_str()).unwrap_or("");
                emit(json!({ "kind": "session", "id": cid, "model": model }));
            }
            let resp = r
                .get("response")
                .or_else(|| r.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !resp.is_empty() && (!st.saw_text || st.output_only) {
                st.saw_text = true;
                emit(json!({ "kind": "textFull", "msgId": st.msg_id, "text": resp }));
            }
            let ok = match r.get("status").and_then(|v| v.as_str()) {
                Some(s) => s.eq_ignore_ascii_case("SUCCESS"),
                None => !r.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false),
            };
            let ms = r
                .get("duration_seconds")
                .and_then(|v| v.as_f64())
                .map(|s| (s * 1000.0).round() as u64)
                .or_else(|| r.get("duration_ms").and_then(|v| v.as_u64()))
                .unwrap_or_else(|| st.started.elapsed().as_millis() as u64);
            let err_txt = if ok {
                ""
            } else {
                r.get("error")
                    .and_then(|v| v.as_str())
                    .or(if !resp.is_empty() { Some(resp) } else { None })
                    .unwrap_or(st.last_error.as_str())
            };
            emit(json!({ "kind": "result", "ok": ok, "text": err_txt, "ms": ms, "cost": 0, "denials": [] }));
            return;
        }
    }

    // @google/gemini-cli
    let ty = j.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match ty {
        "init" => {
            let sid = j.get("session_id").and_then(|v| v.as_str()).unwrap_or("");
            let model = j.get("model").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() || !model.is_empty() {
                if !sid.is_empty() {
                    st.session_sent = true;
                }
                emit(json!({ "kind": "session", "id": sid, "model": model }));
            }
        }
        "message" => {
            if j.get("role").and_then(|v| v.as_str()) == Some("assistant") {
                if let Some(c) = j.get("content").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    st.saw_text = true;
                    if j.get("delta").and_then(|v| v.as_bool()).unwrap_or(false) {
                        emit(json!({ "kind": "text", "msgId": st.msg_id, "text": c }));
                    } else {
                        emit(json!({ "kind": "textFull", "msgId": st.msg_id, "text": c }));
                        st.msg_seq += 1;
                        st.msg_id = format!("m{}", st.msg_seq);
                    }
                }
            }
        }
        "tool_use" => {
            let tid = j.get("tool_id").or_else(|| j.get("id")).and_then(|v| v.as_str());
            let tname = j
                .get("tool_name")
                .or_else(|| j.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool");
            let tinput = j.get("parameters").or_else(|| j.get("input")).unwrap_or(&Value::Null);
            emit_tool(st, tid, tname, tinput);
        }
        "tool_result" => {
            if let Some(tid) = j.get("tool_id").or_else(|| j.get("id")).and_then(|v| v.as_str()) {
                let is_err = j.get("status").and_then(|v| v.as_str()) == Some("error")
                    || j.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false)
                    || j.get("error").map(|v| !v.is_null() && v != &Value::Bool(false)).unwrap_or(false);
                finish_tool(st, tid, is_err);
            }
        }
        "error" => {
            if let Some(m) = j
                .get("message")
                .and_then(|v| v.as_str())
                .or_else(|| j.get("error").and_then(|e| e.get("message").and_then(|v| v.as_str()).or_else(|| e.as_str())))
            {
                st.last_error = m.to_string();
            }
        }
        "result" => {
            st.saw_result = true;
            let ok = match j.get("status").and_then(|v| v.as_str()) {
                Some(s) => s == "success",
                None => !j.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false),
            };
            let stats = j.get("stats");
            let ms = stats
                .and_then(|s| s.get("duration_ms").or_else(|| s.get("latency_ms")))
                .or_else(|| j.get("duration_ms"))
                .and_then(|v| v.as_u64())
                .unwrap_or_else(|| st.started.elapsed().as_millis() as u64);
            let err_txt = if ok {
                ""
            } else {
                j.get("error")
                    .and_then(|e| e.get("message").and_then(|v| v.as_str()).or_else(|| e.as_str()))
                    .or(if !st.last_error.is_empty() { Some(st.last_error.as_str()) } else { None })
                    .or_else(|| j.get("result").and_then(|v| v.as_str()))
                    .unwrap_or("")
            };
            emit(json!({ "kind": "result", "ok": ok, "text": err_txt, "ms": ms, "cost": 0, "denials": [] }));
            if let Some(sid) = j.get("session_id").and_then(|v| v.as_str()) {
                emit(json!({ "kind": "session", "id": sid }));
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_validation_checks_magic_and_count() {
        let png_b64 = base64::engine::general_purpose::STANDARD.encode([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        let good = format!("data:image/png;base64,{}", png_b64);
        assert!(parse_images(&[good.clone()]).is_ok());
        assert!(parse_images(&[good.clone(), good.clone(), good.clone(), good.clone(), good]).is_err());
        let bad_magic = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b"notapng!"));
        assert!(parse_images(&[bad_magic]).is_err());
    }

    #[test]
    fn model_parsers_match_expected() {
        let agy = parse_agy_models("Fetching...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-3-7\tClaude\n");
        assert_eq!(agy.len(), 1);
        assert_eq!(agy[0]["id"], "gemini-4-neon-high");

        let cx = parse_codex_models(r#"{"models":[{"slug":"gpt-5","display_name":"GPT-5","visibility":"list","default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]}]}"#);
        assert_eq!(cx.len(), 1);
        assert_eq!(cx[0]["id"], "gpt-5");
    }

    #[test]
    fn read_rule_formats_windows_drive() {
        if cfg!(windows) {
            assert_eq!(read_rule(Path::new(r"Y:\game-dev\Sofia")), "Read(//y/game-dev/Sofia/**)");
        }
    }
}
