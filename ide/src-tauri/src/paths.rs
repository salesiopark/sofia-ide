//! Path discovery, lexical path normalization (without \\?\ UNC prefixes), and SHA-1 draft keys.

use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PixelPaths {
    pub ide_root: PathBuf,
    pub sofia_root: PathBuf,
    pub core_root: PathBuf,
    pub pixel_root: PathBuf,
    pub python_exe: String,
    pub python_is_embedded: bool,
    pub ast_run_py: PathBuf,
    pub bytecode_run_py: PathBuf,
    pub c_exe: PathBuf,
    pub pixel_py: PathBuf,
    pub pixel_exe: PathBuf,
    pub core_examples: PathBuf,
    pub sofia_ex: PathBuf,
    pub pixel_examples: PathBuf,
    pub pixel_ui_lib: PathBuf,
    pub core_docs_root: PathBuf,
    pub pixel_spec: PathBuf,
    pub pixel_guide: PathBuf,
    pub sofia_script_version: String,
}

impl PixelPaths {
    pub fn discover() -> Self {
        let mut bases: Vec<PathBuf> = Vec::new();
        if let Ok(exe) = env::current_exe() {
            let mut cur = exe.parent().map(Path::to_path_buf);
            for _ in 0..8 {
                if let Some(d) = cur {
                    if !bases.contains(&d) {
                        bases.push(d.clone());
                    }
                    cur = d.parent().map(Path::to_path_buf);
                } else {
                    break;
                }
            }
        }
        if let Ok(cwd) = env::current_dir() {
            let mut cur = Some(cwd);
            for _ in 0..7 {
                if let Some(d) = cur {
                    if !bases.contains(&d) {
                        bases.push(d.clone());
                    }
                    cur = d.parent().map(Path::to_path_buf);
                } else {
                    break;
                }
            }
        }
        if let Ok(sr) = env::var("SOFIA_ROOT") {
            let p = PathBuf::from(sr);
            if p.is_dir() && !bases.contains(&p) {
                bases.insert(0, p);
            }
        }

        let ide_root = bases
            .iter()
            .find(|b| b.join("src-tauri").join("Cargo.toml").is_file() || b.join("sofia-host-pixel").join("pixel.py").is_file())
            .cloned()
            .unwrap_or_else(|| bases.first().cloned().unwrap_or_else(|| PathBuf::from(".")));

        let repo_root = ide_root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| ide_root.clone());

        let sofia_root = env::var("SOFIA_ROOT")
            .ok()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .or_else(|| {
                bases
                    .iter()
                    .find(|b| b.join("sofia-script").join("0-AST-interpreter").join("run.py").is_file())
                    .cloned()
            })
            .or_else(|| repo_root.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| repo_root.clone());

        let core_root = env::var("SOFIA_SCRIPT_DIR")
            .ok()
            .map(PathBuf::from)
            .filter(|p| p.join("0-AST-interpreter").join("run.py").is_file())
            .or_else(|| {
                let mut roots = vec![ide_root.clone(), sofia_root.clone()];
                for b in &bases {
                    if !roots.contains(b) {
                        roots.push(b.clone());
                    }
                }
                for r in &roots {
                    for cand in [
                        r.join("runtime"),
                        r.join("sofia-script"),
                        r.clone(),
                    ] {
                        if cand.join("0-AST-interpreter").join("run.py").is_file() {
                            return Some(cand);
                        }
                    }
                }
                None
            })
            .unwrap_or_else(|| sofia_root.join("sofia-script"));

        // Prefer embedded sofia-ide-pixel/sofia-host-pixel, then bundled runtime/pixel, then sibling sofia-host-pixel
        let pixel_root = env::var("SOFIA_PIXEL_DIR")
            .ok()
            .map(PathBuf::from)
            .filter(|p| p.join("pixel.py").is_file())
            .or_else(|| {
                let mut cands: Vec<PathBuf> = Vec::new();
                cands.push(ide_root.join("sofia-host-pixel"));
                for b in &bases {
                    cands.push(b.join("runtime").join("pixel"));
                    cands.push(b.join("sofia-host-pixel"));
                }
                cands.push(sofia_root.join("sofia-ide-pixel").join("ide").join("sofia-host-pixel"));
                cands.push(sofia_root.join("sofia-ide-pixel").join("sofia-host-pixel"));
                cands.push(sofia_root.join("sofia-host-pixel"));
                cands.into_iter().find(|p| p.join("pixel.py").is_file())
            })
            .unwrap_or_else(|| ide_root.join("sofia-host-pixel"));

        let exe_ext = if cfg!(windows) { ".exe" } else { "" };
        let pixel_py = pixel_root.join("pixel.py");
        let pixel_exe = env::var("SOFIA_PIXEL_EXE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| pixel_root.join("build").join(format!("pixel{}", exe_ext)));

        let (python_exe, python_is_embedded) = discover_python(&bases, &ide_root, &sofia_root, &core_root);

        let core_examples = core_root.join("예제");
        let sofia_ex = core_examples.join("sofia-ex");
        let pixel_examples = if pixel_root.join("examples").join("pixel-ex").is_dir() {
            pixel_root.join("examples").join("pixel-ex")
        } else {
            core_examples.join("pixel-ex")
        };
        let pixel_ui_lib = if pixel_root.join("lib").join("ui").join("main.sf").is_file() {
            pixel_root.join("lib").join("ui")
        } else {
            pixel_examples.join("39-ui-kit").join("lib").join("ui")
        };
        let pixel_spec = if pixel_root.join("docs").join("pixel모듈-명세.md").is_file() {
            pixel_root.join("docs").join("pixel모듈-명세.md")
        } else {
            sofia_root.join("pixel모듈-명세.md")
        };
        let pixel_guide = if ide_root.join("규격.md").is_file() {
            ide_root.join("규격.md")
        } else if repo_root.join("규격.md").is_file() {
            repo_root.join("규격.md")
        } else {
            pixel_root.join("규격.md")
        };
        let sofia_script_version = read_sofia_version(&core_root);

        Self {
            ide_root,
            sofia_root,
            ast_run_py: core_root.join("0-AST-interpreter").join("run.py"),
            bytecode_run_py: core_root.join("1-bytecode").join("run.py"),
            c_exe: core_root.join("2-c").join("build").join(format!("sofia{}", exe_ext)),
            core_docs_root: core_root.clone(),
            core_root,
            pixel_root,
            python_exe,
            python_is_embedded,
            pixel_py,
            pixel_exe,
            core_examples,
            sofia_ex,
            pixel_examples,
            pixel_ui_lib,
            pixel_spec,
            pixel_guide,
            sofia_script_version,
        }
    }
}

fn discover_python(bases: &[PathBuf], ide_root: &Path, sofia_root: &Path, core_root: &Path) -> (String, bool) {
    if let Ok(p) = env::var("SOFIA_PYTHON") {
        let trimmed = p.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return (trimmed.to_string(), true);
        }
    }
    let mut cands: Vec<PathBuf> = vec![
        ide_root.join("runtime").join("python").join("python.exe"),
        core_root.join("python").join("python.exe"),
    ];
    for b in bases {
        cands.push(b.join("runtime").join("python").join("python.exe"));
        cands.push(b.join("python").join("python.exe"));
    }
    cands.push(
        sofia_root
            .join("sofia-ide")
            .join("out")
            .join("Sofia Core IDE-win32-x64")
            .join("resources")
            .join("runtime")
            .join("python")
            .join("python.exe"),
    );
    for c in cands {
        if c.is_file() {
            return (c.to_string_lossy().into_owned(), true);
        }
    }
    let fallback = if cfg!(windows) { "python" } else { "python3" };
    (fallback.to_string(), false)
}

pub fn read_sofia_version(core_root: &Path) -> String {
    let py = core_root.join("sofia.py");
    if let Ok(text) = fs::read_to_string(py) {
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("VERSION = ") {
                let v = rest.trim().trim_matches(|c| c == '\'' || c == '"');
                if !v.is_empty() {
                    return v.to_string();
                }
            }
        }
    }
    String::new()
}

/// Strip `\\?\` extended-length prefix if present.
pub fn strip_unc_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

/// Lexical path normalization equivalent to Node's `path.resolve`:
/// resolves `.` and `..` without hitting disk (so non-existent paths work and no `\\?\` prefix is added).
pub fn resolve_lexical(p: &Path) -> PathBuf {
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(p)
    };
    let clean = strip_unc_prefix(&joined);
    let mut out = PathBuf::new();
    for comp in clean.components() {
        match comp {
            Component::Prefix(pref) => {
                out.push(pref.as_os_str());
            }
            Component::RootDir => {
                out.push(comp.as_os_str());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                // Only pop normal segments; never pop root/prefix
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Normal(seg) => {
                out.push(seg);
            }
        }
    }
    out
}

pub fn path_key(p: &Path) -> String {
    let s = resolve_lexical(p).to_string_lossy().into_owned();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

pub fn same_path(a: &Path, b: &Path) -> bool {
    path_key(a) == path_key(b)
}

/// True if `candidate` is equal to `dir` or strictly inside `dir` (lexical, safe against `..` bypass).
pub fn is_within_dir(candidate: &Path, dir: &Path) -> bool {
    let base = path_key(dir);
    let target = path_key(candidate);
    if target == base {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let base_with_sep = if base.ends_with(sep) {
        base
    } else {
        format!("{}{}", base, sep)
    };
    target.starts_with(&base_with_sep)
}

pub fn is_win_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul"
            | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9"
            | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9"
    )
}

/// Validates a single file/folder name (for rename / createProject).
pub fn validate_single_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("새 이름을 입력하세요.".into());
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("이름에 경로 구분자(/, \\)나 상위 폴더(..)를 넣을 수 없습니다.".into());
    }
    if trimmed.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20) {
        return Err("파일 이름에 사용할 수 없는 문자가 들어 있습니다.".into());
    }
    if cfg!(windows) && (trimmed.ends_with('.') || trimmed.ends_with(' ') || is_win_reserved_name(trimmed)) {
        return Err("파일 이름에 사용할 수 없는 문자가 들어 있습니다.".into());
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------- SHA-1 (matching Node crypto.createHash('sha1'))

pub fn sha1_bytes(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, h) in [h0, h1, h2, h3, h4].iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&h.to_be_bytes());
    }
    out
}

pub fn sha1_hex(data: &[u8]) -> String {
    let digest = sha1_bytes(data);
    let mut s = String::with_capacity(40);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

/// Exact match to Node's `crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 24)`.
pub fn dot_draft_key(file: &Path) -> String {
    let resolved = resolve_lexical(file).to_string_lossy().to_lowercase();
    sha1_hex(resolved.as_bytes())[..24].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_matches_standard_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn lexical_within_blocks_traversal() {
        let root = if cfg!(windows) { Path::new(r"C:\work\proj") } else { Path::new("/work/proj") };
        let inside = root.join("sub").join("..").join("a.sf");
        let outside = root.join("..").join("secret.sf");
        assert!(is_within_dir(&inside, root));
        assert!(!is_within_dir(&outside, root));
    }

    #[test]
    fn validate_name_blocks_bad_names() {
        assert!(validate_single_name("main.sf").is_ok());
        assert!(validate_single_name("..").is_err());
        assert!(validate_single_name("a/b").is_err());
        assert!(validate_single_name("a:stream").is_err());
        if cfg!(windows) {
            assert!(validate_single_name("CON.sf").is_err());
            assert!(validate_single_name("foo.").is_err());
        }
    }
}
