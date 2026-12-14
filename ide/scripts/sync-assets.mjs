// Syncs vendor libraries (Monaco, marked, DOMPurify, TextMate, Oniguruma), grammar,
// core language assets, icons, and embedded sofia-host-pixel UI files into ui/ and src-tauri/icons/.
// Usage: node scripts/sync-assets.mjs [--check]
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ideRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(ideRoot, '..');
const sofiaRoot = path.resolve(repoRoot, '..');
const checkOnly = process.argv.includes('--check');

function firstExisting(cands) {
  return cands.find((p) => fs.existsSync(p)) || null;
}

const nodeModulesRoot = firstExisting([
  path.join(ideRoot, 'node_modules'),
  path.join(repoRoot, 'node_modules'),
  path.join(sofiaRoot, 'sofia-ide', 'node_modules'),
]);

const pixelIdeAppRoot = firstExisting([
  path.join(ideRoot, 'sofia-host-pixel', 'ide', 'app'),
  path.join(sofiaRoot, 'sofia-host-pixel', 'ide', 'app'),
]);

const LEAVE_OUT_MONACO = [
  /^\/assets\/(ts|css|html|json)\.worker-[\w-]+\.js$/,
  /^\/nls\/lang\/(?!ko\.)/,
];

let drift = 0;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function syncFile(src, dst) {
  if (!src || !fs.existsSync(src)) {
    console.error(`[missing] ${src || dst}`);
    drift++;
    return;
  }
  if (checkOnly) {
    if (!fs.existsSync(dst) || sha256(src) !== sha256(dst)) {
      console.error(`[drift] ${path.relative(ideRoot, dst)}`);
      drift++;
    }
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function syncDir(src, dst, skipFn = () => false) {
  if (!src || !fs.existsSync(src)) {
    console.error(`[missing dir] ${src || dst}`);
    drift++;
    return;
  }
  if (!checkOnly) {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });
  }
  function walk(curSrc, curDst, rel) {
    for (const e of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const subRel = `${rel}/${e.name}`;
      if (skipFn(subRel)) continue;
      const s = path.join(curSrc, e.name);
      const d = path.join(curDst, e.name);
      if (e.isDirectory()) {
        walk(s, d, subRel);
      } else if (e.isFile()) {
        syncFile(s, d);
      }
    }
  }
  walk(src, dst, '');
}

if (!nodeModulesRoot) {
  console.error('node_modules not found in sofia-ide-pixel or sibling sofia-ide. Run `npm install` first.');
  process.exit(1);
}

// 1. Vendor assets (Monaco + marked + DOMPurify + TextMate + Oniguruma)
const monacoDst = path.join(ideRoot, 'ui', 'vendor', 'monaco', 'vs');
syncDir(
  path.join(nodeModulesRoot, 'monaco-editor', 'min', 'vs'),
  monacoDst,
  (rel) => LEAVE_OUT_MONACO.some((re) => re.test(rel)),
);
syncFile(
  path.join(nodeModulesRoot, 'marked', 'lib', 'marked.umd.js'),
  path.join(ideRoot, 'ui', 'vendor', 'marked.umd.js'),
);
syncFile(
  path.join(nodeModulesRoot, 'dompurify', 'dist', 'purify.min.js'),
  path.join(ideRoot, 'ui', 'vendor', 'purify.min.js'),
);
syncFile(
  path.join(nodeModulesRoot, 'vscode-textmate', 'release', 'main.js'),
  path.join(ideRoot, 'ui', 'vendor', 'vscode-textmate', 'main.js'),
);
syncFile(
  path.join(nodeModulesRoot, 'vscode-oniguruma', 'release', 'main.js'),
  path.join(ideRoot, 'ui', 'vendor', 'vscode-oniguruma', 'main.js'),
);
syncFile(
  path.join(nodeModulesRoot, 'vscode-oniguruma', 'release', 'onig.wasm'),
  path.join(ideRoot, 'ui', 'vendor', 'vscode-oniguruma', 'onig.wasm'),
);

// Record exact Monaco editor.worker filename at sync time (bundled frontend cannot readdirSync at runtime)
const assetsDir = path.join(monacoDst, 'assets');
if (fs.existsSync(assetsDir)) {
  const worker = fs.readdirSync(assetsDir).find((n) => /^editor\.worker-[\w-]+\.js$/.test(n));
  if (!worker) {
    console.error('[missing] Monaco editor.worker-*.js in', assetsDir);
    drift++;
  } else {
    const manifestPath = path.join(ideRoot, 'ui', 'vendor', 'worker-manifest.json');
    const content = JSON.stringify({ workerPath: `vendor/monaco/vs/assets/${worker}` }, null, 2) + '\n';
    if (checkOnly) {
      if (!fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, 'utf8') !== content) {
        console.error('[drift] ui/vendor/worker-manifest.json');
        drift++;
      }
    } else {
      fs.writeFileSync(manifestPath, content, 'utf8');
    }
  }
}

// 2. Grammar & core shared frontend files
syncFile(path.join(ideRoot, 'grammar', 'sofia.tmLanguage.json'), path.join(ideRoot, 'ui', 'grammar', 'sofia.tmLanguage.json'));
syncFile(path.join(ideRoot, 'grammar', 'language-configuration.json'), path.join(ideRoot, 'ui', 'grammar', 'language-configuration.json'));
for (const f of ['style.css', 'ide-api.js', 'sofia-language.js', 'sofia-complete.js', 'stdlib-api.json']) {
  syncFile(path.join(ideRoot, 'app', f), path.join(ideRoot, 'ui', f));
}

// 3. Embedded Pixel UI files (single editable source: sofia-host-pixel/ide/app)
const PIXEL_UI_FILES = [
  'pixel.css',
  'shape-core.js',
  'shape-editor.js',
  'dot-core.js',
  'dot-anim.js',
  'dot-editor.js',
  'dot-ai.js',
  'comp-core.js',
  'comp-editor.js',
  'pixel-renderer.js',
];
for (const f of PIXEL_UI_FILES) {
  syncFile(pixelIdeAppRoot ? path.join(pixelIdeAppRoot, f) : null, path.join(ideRoot, 'ui', 'pixel', f));
}

// 4. Tauri icons
syncFile(path.join(ideRoot, 'assets', 'icon.ico'), path.join(ideRoot, 'src-tauri', 'icons', 'icon.ico'));
syncFile(path.join(ideRoot, 'assets', 'icon.png'), path.join(ideRoot, 'src-tauri', 'icons', 'icon.png'));

if (drift > 0) {
  console.error(`[sync-assets] ${drift} issue(s) found.`);
  process.exit(1);
}
console.log(checkOnly ? '[sync-assets] OK (all assets in sync)' : '[sync-assets] Done.');
