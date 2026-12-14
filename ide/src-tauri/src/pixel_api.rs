//! Pixel host API loader: executes `pixel.exe --hostlist <tmp>`, merges parameter names & docs
//! from `pixel모듈-명세.md` Chapter 10 (10.4–10.11), and caches in `pixel-api.json`.

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

use regex::Regex;
use serde_json::{json, Map, Value};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use crate::runcore::CREATE_NO_WINDOW;
use crate::settings::write_json_atomic;

#[derive(Debug, Clone)]
struct Sig {
    req: Vec<String>,
    opt: Vec<String>,
    rest: bool,
}

#[derive(Debug, Clone)]
enum MemberKind {
    Func(Option<Sig>),
    Other(String),
}

#[derive(Debug, Clone, Default)]
struct ClassInfo {
    parent: Option<String>,
    fields: Vec<String>,
    methods: HashMap<String, MemberKind>,
}

#[derive(Debug, Clone, Default)]
struct ModuleInfo {
    members: HashMap<String, MemberKind>,
    classes: HashMap<String, ClassInfo>,
}

#[derive(Debug, Clone, Default)]
struct DocEntry {
    params: Vec<Vec<String>>,
    doc: String,
}

fn type_name(ch: char) -> String {
    match ch {
        'n' => "num",
        'i' => "int",
        's' => "str",
        'b' => "bool",
        'l' => "list",
        'd' => "dict",
        'f' => "func",
        'c' => "class",
        'o' => "obj",
        'a' => "any",
        _ => return ch.to_string(),
    }
    .to_string()
}

fn parse_sig(sig: Option<&str>) -> Option<Sig> {
    let s = sig?;
    let mut out = Sig {
        req: Vec::new(),
        opt: Vec::new(),
        rest: false,
    };
    let mut in_opt = false;
    for ch in s.chars() {
        if ch == '|' {
            in_opt = true;
        } else if ch == '*' {
            out.rest = true;
        } else if in_opt {
            out.opt.push(type_name(ch));
        } else {
            out.req.push(type_name(ch));
        }
    }
    Some(out)
}

fn parse_members(text: &str) -> HashMap<String, MemberKind> {
    let re = Regex::new(r"^([A-Za-z_]\w*):(\w+)(?:\(([^)]*)\))?$").unwrap();
    let mut out = HashMap::new();
    for part in text.split(',') {
        let p = part.trim();
        if let Some(cap) = re.captures(p) {
            let name = cap[1].to_string();
            let kind = &cap[2];
            if kind == "func" {
                let sig = cap.get(3).map(|m| m.as_str());
                out.insert(name, MemberKind::Func(parse_sig(sig)));
            } else {
                out.insert(name, MemberKind::Other(kind.to_string()));
            }
        }
    }
    out
}

fn parse_hostlist(text: &str) -> HashMap<String, ModuleInfo> {
    let class_re = Regex::new(r"^class (\S+) parent=(\S*) fields=(\S*) methods=(\S*)$").unwrap();
    let mod_re = Regex::new(r"^module (\S+) ?(.*)$").unwrap();
    let mut modules: HashMap<String, ModuleInfo> = HashMap::new();
    for line in text.lines() {
        if let Some(cap) = class_re.captures(line) {
            let full = &cap[1];
            let parent_raw = &cap[2];
            let fields_raw = &cap[3];
            let methods_raw = &cap[4];
            if let Some(dot) = full.rfind('.') {
                let mod_name = full[..dot].to_string();
                let cls_name = full[dot + 1..].to_string();
                let parent = if parent_raw.is_empty() {
                    None
                } else {
                    Some(
                        parent_raw
                            .rfind('.')
                            .map(|i| &parent_raw[i + 1..])
                            .unwrap_or(parent_raw)
                            .to_string(),
                    )
                };
                let fields: Vec<String> = fields_raw
                    .split(',')
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .collect();
                let methods = parse_members(methods_raw);
                modules.entry(mod_name).or_default().classes.insert(
                    cls_name,
                    ClassInfo {
                        parent,
                        fields,
                        methods,
                    },
                );
            }
        } else if let Some(cap) = mod_re.captures(line) {
            let mod_name = cap[1].to_string();
            let members = parse_members(&cap[2]);
            modules.entry(mod_name).or_default().members.extend(members);
        }
    }
    modules
}

fn plain_doc(s: &str) -> String {
    let cleaned = s.replace("**", "").replace('`', "");
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn param_names(text: &str) -> Vec<String> {
    let valid_re = Regex::new(r"^[A-Za-z_]\w*$|^\.\.\.$").unwrap();
    text.replace(['[', ']'], " ")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| valid_re.is_match(s))
        .collect()
}

fn parse_spec_docs(text: &str) -> (HashMap<String, DocEntry>, HashMap<String, DocEntry>) {
    let mut fn_docs: HashMap<String, DocEntry> = HashMap::new();
    let mut method_docs: HashMap<String, DocEntry> = HashMap::new();

    let start_re = Regex::new(r"(?m)^### 10\.4 ").unwrap();
    let end_re = Regex::new(r"(?m)^### 10\.12 ").unwrap();
    let start = start_re.find(text).map(|m| m.start());
    let end = end_re.find(text).map(|m| m.start());
    let body = match (start, end) {
        (Some(s), Some(e)) if e > s => &text[s..e],
        (Some(s), _) => &text[s..],
        _ => text,
    };

    let call_re = Regex::new(r"`((?:px\.)?[A-Za-z_]\w*)(\(([^`)]*)\))?[^`]*`").unwrap();
    let cls_re = Regex::new(r"`px\.([A-Z]\w*)").unwrap();
    let sep_re = Regex::new(r"^\|[-| ]+\|$").unwrap();
    let dash_re = Regex::new(r"^(?:#+ [\d.]+ .*?|\*\*`px\.[^`]+`\*\*(?:, \*\*`px\.[^`]+`\*\*)*)\s+—\s+(.*)$").unwrap();
    let head_doc_re = Regex::new(r"^#+ [\d.]+ (.*?) `").unwrap();

    let mut owners: Vec<String> = Vec::new();
    let mut in_code = false;

    let put = |fn_map: &mut HashMap<String, DocEntry>,
                   m_map: &mut HashMap<String, DocEntry>,
                   owners: &[String],
                   name: &str,
                   params: Option<Vec<String>>,
                   doc: &str| {
        let insert_into = |map: &mut HashMap<String, DocEntry>, key: String, params: Option<Vec<String>>, doc: &str| {
            let entry = map.entry(key).or_default();
            if let Some(p) = params {
                entry.params.push(p);
            }
            if entry.doc.is_empty() && !doc.is_empty() {
                entry.doc = doc.to_string();
            }
        };
        if let Some(_) = name.strip_prefix("px.") {
            insert_into(fn_map, name.to_string(), params, doc);
        } else if owners.is_empty() {
            insert_into(m_map, format!("*.{}", name), params, doc);
        } else {
            for o in owners {
                insert_into(m_map, format!("{}.{}", o, name), params.clone(), doc);
            }
        }
    };

    for line in body.lines() {
        if line.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        if line.starts_with("# ") || line.starts_with("## ") || line.starts_with("### ") || line.starts_with("#### ") {
            owners = cls_re.captures_iter(line).map(|c| c[1].to_string()).collect();
            if owners.is_empty() && (line.starts_with("### 10.5 ") || line.starts_with("### 10.6 ")) {
                owners.push("Display".into());
            }
        } else if line.starts_with("**`px.") && line.as_bytes().get(6).map(|b| b.is_ascii_uppercase()).unwrap_or(false) {
            let left = line.split('—').next().unwrap_or(line);
            owners = cls_re.captures_iter(left).map(|c| c[1].to_string()).collect();
        }

        let mut doc = String::new();
        let mut scan_end = line.len();
        if line.starts_with('|') && !sep_re.is_match(line) {
            let cells: Vec<&str> = line.split('|').collect();
            if cells.len() >= 4 {
                let inner = &cells[1..cells.len() - 1];
                if inner.len() >= 2 {
                    doc = plain_doc(inner[inner.len() - 1]);
                    let joined_prefix = inner[..inner.len() - 1].join("|");
                    for cap in call_re.captures_iter(&joined_prefix) {
                        let params = cap.get(3).map(|m| param_names(m.as_str()));
                        put(&mut fn_docs, &mut method_docs, &owners, &cap[1], params, &doc);
                    }
                    let rest = inner[inner.len() - 1];
                    for cap in call_re.captures_iter(rest) {
                        if let Some(m) = cap.get(3) {
                            put(&mut fn_docs, &mut method_docs, &owners, &cap[1], Some(param_names(m.as_str())), "");
                        }
                    }
                    continue;
                }
            }
        } else if let Some(cap) = dash_re.captures(line) {
            if line.contains("`px.") {
                doc = plain_doc(&cap[1]);
                if let Some(idx) = line.find('—') {
                    scan_end = idx;
                }
            }
        } else if line.starts_with('#') {
            if let Some(cap) = head_doc_re.captures(line) {
                doc = plain_doc(&cap[1]);
            }
        }

        let scan = &line[..scan_end];
        for cap in call_re.captures_iter(scan) {
            let params = cap.get(3).map(|m| param_names(m.as_str()));
            put(&mut fn_docs, &mut method_docs, &owners, &cap[1], params, &doc);
        }
        if scan_end < line.len() {
            for cap in call_re.captures_iter(&line[scan_end..]) {
                if let Some(m) = cap.get(3) {
                    put(&mut fn_docs, &mut method_docs, &owners, &cap[1], Some(param_names(m.as_str())), "");
                }
            }
        }
    }

    (fn_docs, method_docs)
}

fn fitting_ways(sig: &Sig, ways: &[Vec<String>]) -> Vec<Vec<String>> {
    let max = sig.req.len() + sig.opt.len();
    let mut fit: Vec<Vec<String>> = Vec::new();
    for names in ways {
        let n: Vec<String> = names.iter().filter(|x| x.as_str() != "...").cloned().collect();
        if n.len() >= sig.req.len() && (n.len() <= max || sig.rest) && !fit.contains(&n) {
            let take = std::cmp::max(max, sig.req.len()).min(n.len());
            fit.push(n[..take].to_vec());
        }
    }
    let cloned = fit.clone();
    fit.into_iter()
        .filter(|a| !cloned.iter().any(|b| a.len() < b.len() && b[..a.len()] == a[..]))
        .collect()
}

fn fn_value(sig: Option<&Sig>, doc_entry: Option<&DocEntry>, allow_overloads: bool) -> Value {
    let doc = doc_entry.map(|d| d.doc.as_str()).unwrap_or("");
    let sig = match sig {
        Some(s) => s,
        None => return json!({ "params": Value::Null, "rest": true, "doc": doc }),
    };
    let ways_raw = doc_entry.map(|d| d.params.as_slice()).unwrap_or(&[]);
    let ways: Vec<Vec<String>> = fitting_ways(sig, ways_raw)
        .into_iter()
        .filter(|w| allow_overloads || w.len() == sig.req.len() + sig.opt.len())
        .collect();
    let mut types: Vec<(&str, bool)> = Vec::new();
    for t in &sig.req {
        types.push((t.as_str(), false));
    }
    for t in &sig.opt {
        types.push((t.as_str(), true));
    }
    let full = ways.iter().find(|w| w.len() == types.len());
    let params: Vec<Value> = types
        .iter()
        .enumerate()
        .map(|(k, &(ty, opt))| {
            let name = full.and_then(|f| f.get(k)).map(|s| s.as_str()).unwrap_or(ty);
            json!({ "name": name, "type": ty, "optional": opt })
        })
        .collect();
    let mut obj = Map::new();
    obj.insert("params".into(), Value::Array(params));
    obj.insert("rest".into(), Value::Bool(sig.rest));
    obj.insert("doc".into(), Value::String(doc.to_string()));
    if ways.len() > 1 {
        let ovs: Vec<Value> = ways
            .iter()
            .map(|w| {
                Value::Array(
                    types
                        .iter()
                        .take(w.len())
                        .enumerate()
                        .map(|(k, &(ty, _))| {
                            let name = w.get(k).map(|s| s.as_str()).unwrap_or(ty);
                            json!({ "name": name, "type": ty, "optional": false })
                        })
                        .collect(),
                )
            })
            .collect();
        obj.insert("overloads".into(), Value::Array(ovs));
    }
    Value::Object(obj)
}

pub fn build_pixel_api(hostlist_text: &str, spec_text: Option<&str>) -> Value {
    let modules = parse_hostlist(hostlist_text);
    let empty = ModuleInfo::default();
    let pixel = modules.get("pixel").unwrap_or(&empty);
    let (fn_docs, method_docs) = spec_text
        .map(parse_spec_docs)
        .unwrap_or_default();

    let mut functions = Map::new();
    let mut constants = Map::new();
    for (name, m) in &pixel.members {
        let d = fn_docs.get(&format!("px.{}", name));
        match m {
            MemberKind::Func(sig) => {
                functions.insert(name.clone(), fn_value(sig.as_ref(), d, true));
            }
            MemberKind::Other(ty) => {
                constants.insert(
                    name.clone(),
                    json!({ "type": ty, "doc": d.map(|x| x.doc.as_str()).unwrap_or("") }),
                );
            }
        }
    }

    let mut classes = Map::new();
    for (name, c) in &pixel.classes {
        let d = fn_docs.get(&format!("px.{}", name));
        let mut methods = Map::new();
        for (mname, mm) in &c.methods {
            if mname == "init" {
                continue;
            }
            let mut md: Option<&DocEntry> = None;
            let mut cur = Some(name.as_str());
            while let Some(k) = cur {
                if let Some(found) = method_docs.get(&format!("{}.{}", k, mname)) {
                    md = Some(found);
                    break;
                }
                cur = pixel.classes.get(k).and_then(|ci| ci.parent.as_deref());
            }
            if md.map(|e| e.params.is_empty()).unwrap_or(true) {
                if let Some(fallback) = method_docs.get(&format!("*.{}", mname)) {
                    md = Some(fallback);
                }
            }
            let sig = match mm {
                MemberKind::Func(s) => s.as_ref(),
                MemberKind::Other(_) => None,
            };
            methods.insert(mname.clone(), fn_value(sig, md, false));
        }
        let init_val = match c.methods.get("init") {
            Some(MemberKind::Func(sig)) => fn_value(sig.as_ref(), d, true),
            _ => json!({ "params": [], "rest": false, "doc": d.map(|x| x.doc.as_str()).unwrap_or("") }),
        };
        classes.insert(
            name.clone(),
            json!({
                "parent": c.parent,
                "fields": c.fields,
                "init": init_val,
                "doc": d.map(|x| x.doc.as_str()).unwrap_or(""),
                "methods": methods,
            }),
        );
    }

    json!({
        "functions": functions,
        "constants": constants,
        "classes": classes,
    })
}

fn file_stamp(p: &Path) -> Option<String> {
    let m = fs::metadata(p).ok()?;
    let ms = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some(format!("{}:{}", m.len(), ms))
}

pub fn load_pixel_api(exe: &Path, spec: Option<&Path>, cache_file: Option<&Path>) -> Value {
    if !exe.is_file() {
        return json!({ "error": format!("pixel 호스트가 없습니다: {}", exe.display()) });
    }
    let exe_stamp = file_stamp(exe).unwrap_or_default();
    let (spec_text, spec_key) = match spec.filter(|p| p.is_file()) {
        Some(p) => (fs::read_to_string(p).ok(), file_stamp(p).unwrap_or_default()),
        None => (None, String::new()),
    };
    let key = format!("{}|{}|{}|2", exe.to_string_lossy(), exe_stamp, spec_key);

    if let Some(cf) = cache_file {
        if let Ok(raw) = fs::read_to_string(cf) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v.get("key").and_then(|k| k.as_str()) == Some(key.as_str()) {
                    if let Some(api) = v.get("api") {
                        return json!({ "api": api, "from": "cache" });
                    }
                }
            }
        }
    }

    let tmp_dir = env::temp_dir().join(format!(
        "sofia-hostlist-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = fs::create_dir_all(&tmp_dir);
    let out_file = tmp_dir.join("pixel.hostlist");

    let mut cmd = Command::new(exe);
    cmd.args(["--hostlist", &out_file.to_string_lossy()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let res = cmd.output();
    let ret = match res {
        Ok(o) if o.status.success() && out_file.is_file() => match fs::read_to_string(&out_file) {
            Ok(hl) => {
                let api = build_pixel_api(&hl, spec_text.as_deref());
                if let Some(cf) = cache_file {
                    let _ = write_json_atomic(cf, &json!({ "key": key, "api": api }));
                }
                json!({ "api": api, "from": "host" })
            }
            Err(e) => json!({ "error": format!("pixel --hostlist 읽기 실패: {}", e) }),
        },
        Ok(o) => {
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            json!({ "error": format!("pixel --hostlist가 실패했습니다: {}", if err.is_empty() { format!("{:?}", o.status.code()) } else { err }) })
        }
        Err(e) => json!({ "error": format!("pixel --hostlist가 실패했습니다: {}", e) }),
    };

    let _ = fs::remove_dir_all(&tmp_dir);
    ret
}
