//! Sofia run core: project root discovery, host detection, execution plans, diagnostic parsing,
//! and single-active process tree management (Win32 Job Object + taskkill fallback).

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};

use crate::paths::{resolve_lexical, PixelPaths};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ---------------------------------------------------------------- Win32 Job Object wrapper

#[cfg(windows)]
pub struct WinJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WinJob {}
#[cfg(windows)]
unsafe impl Sync for WinJob {}

#[cfg(windows)]
impl WinJob {
    pub fn new() -> Option<Self> {
        use std::mem::{size_of, zeroed};
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if h.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(h);
                return None;
            }
            Some(Self { handle: h })
        }
    }

    pub fn assign_child(&self, child: &Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe { AssignProcessToJobObject(self.handle, child.as_raw_handle() as _) != 0 }
    }

    pub fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            let _ = TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WinJob {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            if !self.handle.is_null() {
                CloseHandle(self.handle);
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

pub fn kill_pid_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &format!("-{}", pid)])
            .status();
    }
}

// ---------------------------------------------------------------- rules (matching core/runcore.js)

pub fn find_project_root(start_dir: &Path) -> PathBuf {
    let mut dir = resolve_lexical(start_dir);
    loop {
        if dir.join("main.sf").is_file() {
            return dir;
        }
        match dir.parent() {
            Some(p) if p != dir => dir = p.to_path_buf(),
            _ => return resolve_lexical(start_dir),
        }
    }
}

pub fn host_of(root_dir: &Path, source: &str) -> Option<&'static str> {
    let import_re = Regex::new(r"^import\s+(pixel|px)\b").unwrap();
    for line in source.lines() {
        let t = line.trim();
        if import_re.is_match(t) {
            return Some("pixel");
        }
        if !t.is_empty() && !t.starts_with("--") && !t.starts_with("import") {
            break;
        }
    }
    let conf_re = Regex::new(r#"(?m)^\s*const\s+HOST\s*=\s*\(*\s*(?:'pixel'|"pixel")"#).unwrap();
    for name in ["config.sf", "conf.sf"] {
        if let Ok(conf) = fs::read_to_string(root_dir.join(name)) {
            if conf_re.is_match(&conf) {
                return Some("pixel");
            }
            break;
        }
    }
    None
}

pub fn choose_runner(requested: &str, root_dir: &Path, source: &str) -> String {
    if let Some(h) = host_of(root_dir, source) {
        return h.to_string();
    }
    match requested {
        "c" | "pixel" => requested.to_string(),
        _ => "ast".to_string(),
    }
}

pub fn sfc_path_for(file: &Path, root_dir: &Path, make_dir: bool) -> PathBuf {
    let rel = file
        .strip_prefix(root_dir)
        .unwrap_or(file)
        .to_string_lossy()
        .replace('\\', "/");
    let mut name = rel.strip_suffix(".sf").unwrap_or(&rel).replace('/', ".");
    let mut dir = root_dir.join("build");

    if let Some(lib_dir) = root_dir.parent() {
        if lib_dir.file_name().and_then(|n| n.to_str()) == Some("lib") {
            if let Some(outer) = lib_dir.parent() {
                if outer != lib_dir && outer.join("main.sf").is_file() {
                    dir = outer.join("build");
                    let lib_name = root_dir
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    name = format!("lib.{}.{}", lib_name, name);
                }
            }
        }
    }
    if make_dir {
        let _ = fs::create_dir_all(&dir);
    }
    dir.join(format!("{}.sfc", name))
}

#[derive(Debug, Clone, Serialize)]
pub struct DiagnosticItem {
    pub file: String,
    pub line: usize,
    pub severity: String,
    pub message: String,
}

pub fn parse_diagnostics(stderr: &str, root_dir: &Path) -> Vec<DiagnosticItem> {
    let line_re = Regex::new(r"^(warning: )?((?:[A-Za-z]:[\\/])?[^:\r\n]+\.sf):(\d+): (.*)$").unwrap();
    let mut out = Vec::new();
    for raw in stderr.lines() {
        let t = raw.trim();
        if let Some(cap) = line_re.captures(t) {
            let severity = if cap.get(1).is_some() { "warning" } else { "error" };
            let rel_or_abs = Path::new(&cap[2]);
            let file = if rel_or_abs.is_absolute() {
                resolve_lexical(rel_or_abs)
            } else {
                resolve_lexical(&root_dir.join(rel_or_abs))
            };
            let line_num = cap[3].parse::<usize>().unwrap_or(1).saturating_sub(1);
            out.push(DiagnosticItem {
                file: file.to_string_lossy().into_owned(),
                line: line_num,
                severity: severity.to_string(),
                message: cap[4].to_string(),
            });
        }
    }
    out
}

pub fn host_args_from_env() -> Vec<String> {
    env::var("SOFIA_IDE_HOST_ARGS")
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

pub fn runner_display_name(runner: &str) -> &'static str {
    match runner {
        "c" => "C 실행기",
        "pixel" => "pixel 호스트",
        _ => "AST 인터프리터",
    }
}

#[derive(Debug, Clone)]
pub struct RunStep {
    pub cmd: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub quiet: bool,
    pub hold_err: bool,
    pub env_extra: HashMap<String, String>,
}

// ---------------------------------------------------------------- Runner

struct ActiveChild {
    pid: u32,
    stdin: Option<ChildStdin>,
    #[cfg(windows)]
    job: Option<WinJob>,
}

pub struct Runner {
    seq: AtomicU64,
    active: Mutex<Option<ActiveChild>>,
}

impl Runner {
    pub fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            active: Mutex::new(None),
        }
    }

    pub fn is_busy(&self) -> bool {
        self.active.lock().unwrap().is_some()
    }

    pub fn stop(&self) -> bool {
        self.seq.fetch_add(1, Ordering::SeqCst);
        let prev = self.active.lock().unwrap().take();
        if let Some(mut ac) = prev {
            drop(ac.stdin.take());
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

    pub fn send_input(&self, line: &str) -> bool {
        let mut guard = self.active.lock().unwrap();
        if let Some(ac) = guard.as_mut() {
            if let Some(stdin) = ac.stdin.as_mut() {
                let mut buf = Vec::with_capacity(line.len() + 1);
                buf.extend_from_slice(line.as_bytes());
                buf.push(b'\n');
                if stdin.write_all(&buf).is_ok() && stdin.flush().is_ok() {
                    return true;
                }
            }
        }
        false
    }

    pub fn end_input(&self) -> bool {
        let mut guard = self.active.lock().unwrap();
        if let Some(ac) = guard.as_mut() {
            if ac.stdin.take().is_some() {
                return true;
            }
        }
        false
    }

    /// Starts running `file` on a background thread and streams `run:begin`, `run:output`, `run:end`.
    pub fn start_run<F>(
        self: &Arc<Self>,
        file: &str,
        asked_runner: Option<&str>,
        default_runner: &str,
        python_override: Option<&str>,
        pixel_override: Option<&str>,
        paths: &PixelPaths,
        emit: F,
    ) -> Value
    where
        F: Fn(&str, Value) + Send + Sync + 'static,
    {
        let file_path = PathBuf::from(file);
        let source = match fs::read_to_string(&file_path) {
            Ok(s) => s,
            Err(e) => return json!({ "error": format!("{}을(를) 읽지 못했습니다: {}", file, e) }),
        };
        let here = file_path.parent().unwrap_or_else(|| Path::new("."));
        let root_dir = find_project_root(here);
        let asked = asked_runner
            .filter(|s| !s.is_empty())
            .unwrap_or(if default_runner.is_empty() { "ast" } else { default_runner });
        let runner_name = choose_runner(asked, &root_dir, &source);

        let python = python_override
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| paths.python_exe.clone());
        let pixel_py = pixel_override
            .filter(|s| !s.trim().is_empty() && Path::new(s).is_file())
            .map(PathBuf::from)
            .unwrap_or_else(|| paths.pixel_py.clone());

        let missing: Vec<&str> = match runner_name.as_str() {
            "pixel" => {
                if !pixel_py.is_file() {
                    vec!["sofia-host-pixel/pixel.py"]
                } else {
                    vec![]
                }
            }
            "c" => {
                let mut m = Vec::new();
                if !paths.bytecode_run_py.is_file() {
                    m.push("1-bytecode/run.py");
                }
                if !paths.c_exe.is_file() {
                    m.push("2-c/build/sofia.exe");
                }
                m
            }
            _ => {
                if !paths.ast_run_py.is_file() {
                    vec!["0-AST-interpreter/run.py"]
                } else {
                    vec![]
                }
            }
        };
        if !missing.is_empty() {
            return json!({ "error": format!("실행 도구를 찾지 못했습니다: {}", missing.join(", ")) });
        }

        // Stop previous run before starting new one
        self.stop();
        let run_id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;

        let rel = file_path
            .strip_prefix(&root_dir)
            .unwrap_or(&file_path)
            .to_string_lossy()
            .replace('\\', "/");
        let info = json!({
            "id": run_id,
            "runner": runner_name,
            "name": runner_display_name(&runner_name),
            "rootDir": root_dir.to_string_lossy(),
            "file": file,
            "rel": rel,
        });
        emit("run:begin", info.clone());

        let runner_arc = Arc::clone(self);
        let paths_cloned = paths.clone();
        let host_args = host_args_from_env();
        let file_owned = file_path.clone();
        let root_owned = root_dir.clone();
        let runner_initial = runner_name.clone();
        let emit_arc = Arc::new(emit);

        thread::spawn(move || {
            let started = Instant::now();
            let mut base_env = HashMap::new();
            base_env.insert("PYTHONIOENCODING".into(), "utf-8".into());
            base_env.insert("PYTHONUTF8".into(), "1".into());
            base_env.insert("PYTHONUNBUFFERED".into(), "1".into());
            base_env.insert("SOFIA_SCRIPT_DIR".into(), paths_cloned.core_root.to_string_lossy().into_owned());
            if paths_cloned.pixel_exe.is_file() {
                base_env.insert("SOFIA_PIXEL_EXE".into(), paths_cloned.pixel_exe.to_string_lossy().into_owned());
            }

            let make_pixel_step = || -> RunStep {
                let mut args = vec!["-X".into(), "utf8".into(), pixel_py.to_string_lossy().into_owned()];
                args.extend(host_args.iter().cloned());
                args.push(file_owned.to_string_lossy().into_owned());
                RunStep {
                    cmd: python.clone(),
                    args,
                    cwd: root_owned.clone(),
                    quiet: false,
                    hold_err: false,
                    env_extra: base_env.clone(),
                }
            };

            let mut active_runner = runner_initial.clone();
            let mut err_buf = String::new();
            let missing_pixel_re = Regex::new(r"module '(pixel|px)' not found").unwrap();

            let code_val: Value = match runner_initial.as_str() {
                "pixel" => {
                    match runner_arc.run_step(&make_pixel_step(), run_id, &mut err_buf, &emit_arc) {
                        Some(c) => json!(c),
                        None => Value::Null,
                    }
                }
                "c" => {
                    let sfc = sfc_path_for(&file_owned, &root_owned, true);
                    let compile_step = RunStep {
                        cmd: python.clone(),
                        args: vec![
                            "-X".into(),
                            "utf8".into(),
                            paths_cloned.bytecode_run_py.to_string_lossy().into_owned(),
                            "--save".into(),
                            sfc.to_string_lossy().into_owned(),
                            file_owned.to_string_lossy().into_owned(),
                        ],
                        cwd: root_owned.clone(),
                        quiet: true,
                        hold_err: true,
                        env_extra: base_env.clone(),
                    };
                    let c1 = runner_arc.run_step(&compile_step, run_id, &mut err_buf, &emit_arc);
                    if runner_arc.seq.load(Ordering::SeqCst) != run_id {
                        return;
                    }
                    if c1 != Some(0) && c1.is_some() && pixel_py.is_file() {
                        if let Some(cap) = missing_pixel_re.captures(&err_buf) {
                            emit_arc(
                                "run:output",
                                json!({
                                    "id": run_id,
                                    "text": format!("({} 모듈을 쓰는 프로그램이라 {}로 실행합니다)\n", &cap[1], runner_display_name("pixel")),
                                    "stream": "info",
                                }),
                            );
                            err_buf.clear();
                            active_runner = "pixel".into();
                            match runner_arc.run_step(&make_pixel_step(), run_id, &mut err_buf, &emit_arc) {
                                Some(c) => json!(c),
                                None => Value::Null,
                            }
                        } else {
                            if !err_buf.is_empty() {
                                emit_arc("run:output", json!({ "id": run_id, "text": err_buf, "stream": "stderr" }));
                            }
                            json!("compile")
                        }
                    } else if c1 == Some(0) {
                        if !err_buf.is_empty() {
                            emit_arc("run:output", json!({ "id": run_id, "text": err_buf, "stream": "stderr" }));
                        }
                        let sfc_rel = sfc
                            .strip_prefix(&root_owned)
                            .unwrap_or(&sfc)
                            .to_string_lossy()
                            .into_owned();
                        let run_c = RunStep {
                            cmd: paths_cloned.c_exe.to_string_lossy().into_owned(),
                            args: vec![sfc_rel],
                            cwd: root_owned.clone(),
                            quiet: false,
                            hold_err: false,
                            env_extra: base_env.clone(),
                        };
                        match runner_arc.run_step(&run_c, run_id, &mut err_buf, &emit_arc) {
                            Some(c) => json!(c),
                            None => Value::Null,
                        }
                    } else {
                        if !err_buf.is_empty() {
                            emit_arc("run:output", json!({ "id": run_id, "text": err_buf, "stream": "stderr" }));
                        }
                        Value::Null
                    }
                }
                _ => {
                    let ast_step = RunStep {
                        cmd: python.clone(),
                        args: vec![
                            "-X".into(),
                            "utf8".into(),
                            paths_cloned.ast_run_py.to_string_lossy().into_owned(),
                            file_owned.to_string_lossy().into_owned(),
                        ],
                        cwd: root_owned.clone(),
                        quiet: false,
                        hold_err: true,
                        env_extra: base_env.clone(),
                    };
                    let c1 = runner_arc.run_step(&ast_step, run_id, &mut err_buf, &emit_arc);
                    if runner_arc.seq.load(Ordering::SeqCst) != run_id {
                        return;
                    }
                    if c1 != Some(0) && c1.is_some() && pixel_py.is_file() {
                        if let Some(cap) = missing_pixel_re.captures(&err_buf) {
                            emit_arc(
                                "run:output",
                                json!({
                                    "id": run_id,
                                    "text": format!("({} 모듈을 쓰는 프로그램이라 {}로 실행합니다)\n", &cap[1], runner_display_name("pixel")),
                                    "stream": "info",
                                }),
                            );
                            err_buf.clear();
                            active_runner = "pixel".into();
                            match runner_arc.run_step(&make_pixel_step(), run_id, &mut err_buf, &emit_arc) {
                                Some(c) => json!(c),
                                None => Value::Null,
                            }
                        } else {
                            if !err_buf.is_empty() {
                                emit_arc("run:output", json!({ "id": run_id, "text": err_buf, "stream": "stderr" }));
                            }
                            match c1 {
                                Some(c) => json!(c),
                                None => Value::Null,
                            }
                        }
                    } else {
                        if !err_buf.is_empty() {
                            emit_arc("run:output", json!({ "id": run_id, "text": err_buf, "stream": "stderr" }));
                        }
                        match c1 {
                            Some(c) => json!(c),
                            None => Value::Null,
                        }
                    }
                }
            };

            if runner_arc.seq.load(Ordering::SeqCst) != run_id {
                return;
            }
            let diagnostics = parse_diagnostics(&err_buf, &root_owned);
            emit_arc(
                "run:end",
                json!({
                    "id": run_id,
                    "code": code_val,
                    "runner": active_runner,
                    "secs": started.elapsed().as_secs_f64(),
                    "diagnostics": diagnostics,
                }),
            );
        });

        info
    }

    fn run_step<F>(
        &self,
        step: &RunStep,
        run_id: u64,
        err_buf: &mut String,
        emit: &Arc<F>,
    ) -> Option<i32>
    where
        F: Fn(&str, Value) + Send + Sync + 'static,
    {
        if self.seq.load(Ordering::SeqCst) != run_id {
            return None;
        }
        let mut cmd = Command::new(&step.cmd);
        cmd.args(&step.args)
            .current_dir(&step.cwd)
            .envs(&step.env_extra)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                if self.seq.load(Ordering::SeqCst) == run_id {
                    emit(
                        "run:output",
                        json!({
                            "id": run_id,
                            "text": format!("{}을(를) 실행하지 못했습니다: {}\n", step.cmd, e),
                            "stream": "stderr",
                        }),
                    );
                }
                return None;
            }
        };

        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        #[cfg(windows)]
        let job = WinJob::new().map(|j| {
            j.assign_child(&child);
            j
        });

        {
            let mut guard = self.active.lock().unwrap();
            if self.seq.load(Ordering::SeqCst) != run_id {
                drop(stdin);
                #[cfg(windows)]
                if let Some(j) = job {
                    j.terminate();
                }
                kill_pid_tree(pid);
                let _ = child.wait();
                return None;
            }
            *guard = Some(ActiveChild {
                pid,
                stdin,
                #[cfg(windows)]
                job,
            });
        }

        // Stream stdout/stderr concurrently and join BOTH threads before returning
        let emit_out = Arc::clone(emit);
        let quiet = step.quiet;
        let out_handle = thread::spawn(move || {
            if let Some(out) = stdout {
                let mut reader = BufReader::new(out);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 {
                        break;
                    }
                    if !quiet {
                        emit_out("run:output", json!({ "id": run_id, "text": line, "stream": "stdout" }));
                    }
                    line.clear();
                }
            }
        });

        let emit_err = Arc::clone(emit);
        let hold_err = step.hold_err;
        let err_handle = thread::spawn(move || {
            let mut collected = String::new();
            if let Some(err) = stderr {
                let mut reader = BufReader::new(err);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 {
                        break;
                    }
                    collected.push_str(&line);
                    if !hold_err {
                        emit_err("run:output", json!({ "id": run_id, "text": line, "stream": "stderr" }));
                    }
                    line.clear();
                }
            }
            collected
        });

        let status = child.wait().ok();
        let _ = out_handle.join();
        if let Ok(collected) = err_handle.join() {
            err_buf.push_str(&collected);
        }

        {
            let mut guard = self.active.lock().unwrap();
            if guard.as_ref().map(|ac| ac.pid) == Some(pid) {
                *guard = None;
            }
        }

        if self.seq.load(Ordering::SeqCst) != run_id {
            return None;
        }
        status.and_then(|s| s.code())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_detection_and_diagnostics() {
        let dir = env::temp_dir().join(format!("sofia-runcore-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(host_of(&dir, "import pixel as px\n"), Some("pixel"));
        assert_eq!(host_of(&dir, "print('hi')\n"), None);
        fs::write(dir.join("config.sf"), "const HOST = 'pixel'\n").unwrap();
        assert_eq!(host_of(&dir, "print('hi')\n"), Some("pixel"));

        let diags = parse_diagnostics("warning: util/a.sf:5: unused\nmain.sf:12: syntax error\n", &dir);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].severity, "warning");
        assert_eq!(diags[0].line, 4);
        assert_eq!(diags[1].severity, "error");
        assert_eq!(diags[1].line, 11);

        let _ = fs::remove_dir_all(&dir);
    }
}
