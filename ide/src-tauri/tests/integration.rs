//! End-to-end Rust backend integration tests against the embedded sofia-host-pixel assets.

use std::env;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ide_pixel_lib::dot_ops::{
    dot_draft_clear_sync, dot_draft_save_sync, dot_open_draft_sync, dot_open_sync, dot_save_sync,
    dot_stat_sync, unpack_binary_frame,
};
use ide_pixel_lib::fs_ops::{copy_lib, list_examples, list_libs};
use ide_pixel_lib::paths::{dot_draft_key, PixelPaths};
use ide_pixel_lib::pixel_api::load_pixel_api;
use ide_pixel_lib::png_codec::{decode_png, encode_png};
use ide_pixel_lib::runcore::Runner;

#[test]
fn pixel_api_loads_from_embedded_pixel_exe_and_caches() {
    let paths = PixelPaths::discover();
    assert!(
        paths.pixel_exe.is_file(),
        "embedded pixel.exe not found at {:?}",
        paths.pixel_exe
    );
    let tmp = env::temp_dir().join(format!("sofia-int-papi-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let cache = tmp.join("pixel-api.json");

    let r1 = load_pixel_api(&paths.pixel_exe, Some(&paths.pixel_spec), Some(&cache));
    assert_eq!(r1.get("from").and_then(|v| v.as_str()), Some("host"), "r1={}", r1);
    let api = r1.get("api").expect("api missing");
    assert!(api["functions"].get("run").is_some(), "px.run missing");
    assert!(api["classes"].get("Display").is_some(), "Display class missing");
    assert!(api["classes"].get("PointLight").is_some(), "PointLight class missing");

    let r2 = load_pixel_api(&paths.pixel_exe, Some(&paths.pixel_spec), Some(&cache));
    assert_eq!(r2.get("from").and_then(|v| v.as_str()), Some("cache"));
    assert_eq!(r1["api"], r2["api"]);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn png_codec_roundtrips_real_dot_samples() {
    let paths = PixelPaths::discover();
    let samples = paths.pixel_root.join("tests_data").join("dot-samples");
    assert!(samples.is_dir(), "dot-samples dir missing at {:?}", samples);

    let mut checked = 0usize;
    for name in ["dog1.png", "dot1.png", "explorer.png"] {
        let p = samples.join(name);
        if !p.is_file() {
            continue;
        }
        let raw = fs::read(&p).unwrap();
        let dec = decode_png(&raw).unwrap_or_else(|e| panic!("decode {} failed: {}", name, e));
        assert!(dec.w > 0 && dec.h > 0);
        assert_eq!(dec.rgba.len(), (dec.w as usize) * (dec.h as usize) * 4);
        let text_pairs: Vec<(&str, &str)> = dec
            .text
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let enc = encode_png(dec.w, dec.h, &dec.rgba, &text_pairs, 6).unwrap();
        let dec2 = decode_png(&enc).unwrap();
        assert_eq!(dec.w, dec2.w);
        assert_eq!(dec.h, dec2.h);
        assert_eq!(dec.rgba, dec2.rgba);
        assert_eq!(dec.text, dec2.text);
        checked += 1;
    }
    assert!(checked >= 2, "expected at least 2 real dot sample PNGs");
}

#[test]
fn dot_ops_binary_frame_and_draft_lifecycle() {
    let tmp = env::temp_dir().join(format!("sofia-int-dot-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let drafts = tmp.join("drafts");
    fs::create_dir_all(&drafts).unwrap();
    let png_path = tmp.join("hero.png");
    let png_str = png_path.to_string_lossy().into_owned();

    let rgba = vec![255, 10, 20, 255, 0, 128, 255, 200, 1, 2, 3, 4, 9, 8, 7, 255];
    let saved = dot_save_sync(&png_str, 2, 2, &rgba, Some(r#"{"fw":2,"fh":2}"#), true, &drafts);
    assert_eq!(saved.get("ok").and_then(|v| v.as_bool()), Some(true), "saved={}", saved);

    // create_only must reject overwriting existing file
    let dup = dot_save_sync(&png_str, 2, 2, &rgba, None, true, &drafts);
    assert!(dup.get("error").is_some());

    // Open returns binary frame with exact rgba + metadata
    let frame = dot_open_sync(&png_str, &drafts);
    let (meta, got_rgba) = unpack_binary_frame(&frame).unwrap();
    assert_eq!(meta["w"], 2);
    assert_eq!(meta["h"], 2);
    assert_eq!(meta["meta"], r#"{"fw":2,"fh":2}"#);
    assert_eq!(got_rgba, rgba.as_slice());

    // Save draft, verify stat & openDraft, then clear
    let mut draft_rgba = rgba.clone();
    draft_rgba[0] = 42;
    let ds = dot_draft_save_sync(&png_str, 2, 2, &draft_rgba, Some(r#"{"fw":2,"fh":2,"d":1}"#), &drafts);
    assert_eq!(ds.get("ok").and_then(|v| v.as_bool()), Some(true));
    let df = dot_open_draft_sync(&png_str, &drafts);
    let (dmeta, dbytes) = unpack_binary_frame(&df).unwrap();
    assert_eq!(dmeta["meta"], r#"{"fw":2,"fh":2,"d":1}"#);
    assert_eq!(dbytes[0], 42);
    assert!(dot_draft_clear_sync(&png_str, &drafts));

    let st = dot_stat_sync(&png_str, &drafts);
    assert!(st.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0) > 0);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn examples_and_pixel_ui_lib_work() {
    let paths = PixelPaths::discover();
    let ex = list_examples(&paths);
    let px_list = ex["pixel"].as_array().expect("pixel examples array");
    assert!(!px_list.is_empty(), "expected embedded pixel examples");
    assert!(ex["groups"]["pixel"].is_array(), "expected categorized pixel examples");

    let tmp = env::temp_dir().join(format!("sofia-int-lib-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let proj = tmp.to_string_lossy().into_owned();
    let before = list_libs(Some(&proj));
    assert_eq!(before[0]["installed"], false);

    let copied = copy_lib(&paths, &proj, "pixel.ui", false);
    assert!(copied.get("files").and_then(|v| v.as_u64()).unwrap_or(0) > 0, "copied={}", copied);
    let after = list_libs(Some(&proj));
    assert_eq!(after[0]["installed"], true);
    let exists_check = copy_lib(&paths, &proj, "pixel.ui", false);
    assert!(exists_check.get("exists").is_some());

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn runner_executes_ast_script_in_order() {
    let paths = PixelPaths::discover();
    if !paths.ast_run_py.is_file() || !Path::new(&paths.python_exe).is_file() {
        eprintln!("Skipping AST run test (python/ast not found at {:?})", paths.python_exe);
        return;
    }
    let tmp = env::temp_dir().join(format!("sofia-int-run-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let main_sf = tmp.join("main.sf");
    fs::write(&main_sf, "print('hello-rust-ide')\n").unwrap();

    let events: Arc<Mutex<Vec<(String, serde_json::Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    let runner = Arc::new(Runner::new());
    let info = runner.start_run(
        &main_sf.to_string_lossy(),
        Some("ast"),
        "ast",
        None,
        None,
        &paths,
        move |ch, payload| {
            ev_clone.lock().unwrap().push((ch.to_string(), payload));
        },
    );
    assert!(info.get("error").is_none(), "info={}", info);

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let done = events.lock().unwrap().iter().any(|(c, _)| c == "run:end");
        if done {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    let evs = events.lock().unwrap();
    assert_eq!(evs.first().map(|(c, _)| c.as_str()), Some("run:begin"));
    assert_eq!(evs.last().map(|(c, _)| c.as_str()), Some("run:end"));
    assert_eq!(evs.last().unwrap().1["code"], 0);
    let stdout_all: String = evs
        .iter()
        .filter(|(c, p)| c == "run:output" && p["stream"] == "stdout")
        .filter_map(|(_, p)| p["text"].as_str())
        .collect();
    assert!(stdout_all.contains("hello-rust-ide"), "stdout={:?}", stdout_all);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn dot_draft_key_is_24_lowercase_hex() {
    let k = dot_draft_key(Path::new(r"C:\Temp\한글\hero.png"));
    assert_eq!(k.len(), 24);
    assert!(k.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
}
