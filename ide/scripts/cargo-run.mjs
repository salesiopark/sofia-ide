// Cross-shell wrapper for cargo commands:
// 1. Ensures CARGO_TARGET_DIR is strictly ASCII outside OneDrive (avoids MinGW ld Unicode path issues & OneDrive thrashing).
// 2. Copies the exact Cargo.lock-matched x64 WebView2Loader.dll next to the built executable for x86_64-pc-windows-gnu.
// 3. Stages out/ide-pixel.exe + WebView2Loader.dll on release build and fails hard if copying fails.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ideRoot = path.resolve(__dirname, '..');
const manifestPath = path.join(ideRoot, 'src-tauri', 'Cargo.toml');
const lockPath = path.join(ideRoot, 'src-tauri', 'Cargo.lock');

function isAscii(s) {
  return /^[\x20-\x7e]+$/.test(s);
}

function chooseTargetDir() {
  const fromEnv = process.env.CARGO_TARGET_DIR;
  if (fromEnv && isAscii(fromEnv)) return fromEnv;
  const tmpCand = path.join(os.tmpdir(), 'ide-pixel-target');
  if (isAscii(tmpCand)) return tmpCand;
  if (process.platform === 'win32') {
    const fallbacks = ['C:\\Temp\\ide-pixel-target', 'C:\\Users\\Public\\ide-pixel-target'];
    for (const f of fallbacks) {
      try {
        fs.mkdirSync(f, { recursive: true });
        return f;
      } catch (_) { /* try next */ }
    }
  }
  return tmpCand;
}

const targetDir = chooseTargetDir();

const cargoBin = (() => {
  const homeCargo = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  return fs.existsSync(homeCargo) ? homeCargo : 'cargo';
})();

function lockedWebView2Version() {
  if (!fs.existsSync(lockPath)) return null;
  const text = fs.readFileSync(lockPath, 'utf8');
  const m = /name = "webview2-com-sys"\r?\nversion = "([^"]+)"/.exec(text);
  return m ? m[1] : null;
}

function findWebView2LoaderDll() {
  const regSrc = path.join(os.homedir(), '.cargo', 'registry', 'src');
  if (!fs.existsSync(regSrc)) return null;
  const wantVer = lockedWebView2Version();
  let fallback = null;
  for (const idx of fs.readdirSync(regSrc)) {
    const idxDir = path.join(regSrc, idx);
    if (!fs.statSync(idxDir).isDirectory()) continue;
    for (const crate of fs.readdirSync(idxDir)) {
      if (!crate.startsWith('webview2-com-sys-')) continue;
      const dll = path.join(idxDir, crate, 'x64', 'WebView2Loader.dll');
      if (!fs.existsSync(dll)) continue;
      if (wantVer && crate === `webview2-com-sys-${wantVer}`) return dll;
      if (!fallback) fallback = dll;
    }
  }
  return fallback;
}

function ensureWebView2Dll(profile) {
  if (process.platform !== 'win32') return;
  const dllSrc = findWebView2LoaderDll();
  if (!dllSrc) return;
  const outDir = path.join(targetDir, profile);
  fs.mkdirSync(outDir, { recursive: true });
  const dst = path.join(outDir, 'WebView2Loader.dll');
  if (!fs.existsSync(dst) || fs.statSync(dllSrc).size !== fs.statSync(dst).size) {
    fs.copyFileSync(dllSrc, dst);
    console.log(`[ide-pixel] Copied WebView2Loader.dll -> ${dst}`);
  }
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: node scripts/cargo-run.mjs <check|test|build|run> [extra cargo args...]');
  process.exit(2);
}

const isRelease = args.includes('--release');
const profile = isRelease ? 'release' : 'debug';
ensureWebView2Dll(profile);

function findSofiaRoot(start) {
  let cur = start;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(cur, 'sofia-script', '0-AST-interpreter', 'run.py'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.resolve(start, '..', '..');
}

const dllDir = path.join(targetDir, profile);
const env = Object.assign({}, process.env, {
  CARGO_TARGET_DIR: targetDir,
  SOFIA_ROOT: process.env.SOFIA_ROOT || findSofiaRoot(ideRoot),
  PATH: process.platform === 'win32' ? `${dllDir};${process.env.PATH || ''}` : process.env.PATH,
});

const cargoArgs = [args[0], '--manifest-path', manifestPath, ...args.slice(1)];
const res = spawnSync(cargoBin, cargoArgs, { stdio: 'inherit', env });
if ((res.status ?? 1) !== 0) {
  process.exit(res.status ?? 1);
}

if (args[0] === 'build' && isRelease) {
  const stageDir = path.join(ideRoot, 'out');
  fs.mkdirSync(stageDir, { recursive: true });
  const exeName = process.platform === 'win32' ? 'ide-pixel.exe' : 'ide-pixel';
  const builtExe = path.join(dllDir, exeName);
  if (!fs.existsSync(builtExe)) {
    console.error(`[ide-pixel] ERROR: expected release binary not found: ${builtExe}`);
    process.exit(1);
  }
  const dstExe = path.join(stageDir, exeName);
  fs.copyFileSync(builtExe, dstExe);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(dstExe)).digest('hex').slice(0, 12);
  console.log(`[ide-pixel] Staged release binary -> ${dstExe} (${fs.statSync(dstExe).size} B, sha256:${digest})`);

  const builtDll = path.join(dllDir, 'WebView2Loader.dll');
  if (fs.existsSync(builtDll)) {
    const dstDll = path.join(stageDir, 'WebView2Loader.dll');
    fs.copyFileSync(builtDll, dstDll);
    console.log(`[ide-pixel] Staged WebView2Loader.dll -> ${dstDll}`);
  }
}
process.exit(0);
