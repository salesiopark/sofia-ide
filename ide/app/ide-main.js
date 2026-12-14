// Sofia IDE, the main process: the window, the files, the runs. Loaded by start.js (startIde(profile)): a product's own
// main file (main.js: the pixel IDE, core-main.js: the core by itself) says what plugins it has.
//
// The page (renderer.js) asks for everything through preload.js; this side reads and writes files and runs
// programs with the run core (../core/runcore.js).
//
//   electron .                      the IDE (the folder opened last time)
//   electron . --open DIR [FILE]    open a folder (and a file in it)
//   electron . --selftest           the automatic checks (the product's selftest), with a hidden window
//   electron . --measure [DIR FILE] how long until the editor is ready, then the memory after 10 s idle
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const core = require('../core/runcore.js');
const { getProfile } = require('./start.js');
const { webOf, pageHtml, pluginFile, insideRoot } = require('./plugin-web.js');
const catalog = require('./plugin-catalog.js');
const remote = require('./plugin-remote.js');
const {
  AiRunner, AI_IMAGE_LIMITS, findClaude, findGemini, findCodex, listAllModels,
  DEFAULT_CLAUDE_MODELS, DEFAULT_GEMINI_MODELS, DEFAULT_AGY_MODELS, DEFAULT_CODEX_MODELS,
} = require('./ai.js');

const AI_PROVIDERS = ['claude', 'gemini', 'codex'];

const IDE_ROOT = path.resolve(__dirname, '..');
const IDE_VERSION = app.getVersion();            // (the product's: the package.json of the folder Electron started)
const argv = process.argv.slice(app.isPackaged ? 1 : 2);
const SELFTEST = argv.includes('--selftest');
const MEASURE = argv.includes('--measure');

// The tools: in the Sofia folder this IDE folder lies in (a developer's copy), else the bundled runtime
// (tools/make_release.py puts the sofia-script release in resources/runtime).
const SOFIA_ROOT = path.resolve(IDE_ROOT, '..');

// The profile: what kind of IDE this is. The code of this file is the IDE's own (files, tabs, runs of Sofia programs,
// the AI window); a plugin adds what a kind of program needs: its hosts (run core), channels of the page, project
// kinds, examples, libraries, documents for the AI. The pixel IDE is the core IDE with the pixel plugin
// (pixel-plugin.js lists what it gives). A plugin's lent values are read when used, so they may be set later.
const PROFILE = getProfile();
const PLUGIN_CTX = {
  app,
  dialog,
  core,                      // the run core this IDE runs on: the one module (a plugin must not require() its own copy: the hosts are registered in this one)
  sofiaRoot: SOFIA_ROOT,
  bundled: () => BUNDLED,
  window: () => win,
  settings: () => settings,
  folder: () => currentFolder,
  testing: () => SELFTEST || MEASURE,
  startRun: (req) => startRun(req),
};

// The plugins are taken one at a time (plugin-catalog.js checks a plugin first, so that one that is refused leaves nothing of itself:
// no host, no channel). The core's own channels are registered before any plugin's, so a plugin that answers one of them is refused.
registerIpc();
const PLUGINS = [];
const TAKEN = { ids: new Set(), channels: new Set() };
function takePlugin(plugin) {
  catalog.checkPlugin(plugin, TAKEN, core);
  const opened = [];
  try {
    for (const [channel, handler] of Object.entries(plugin.ipc || {})) {
      ipcMain.handle(channel, handler);          // (throws when the core or another handler has the channel)
      opened.push(channel);
    }
  } catch (e) {
    opened.forEach((channel) => ipcMain.removeHandler(channel));
    throw new Error(`plugin ${plugin.id}: ${e.message}`);
  }
  catalog.takePlugin(plugin, TAKEN, core);
  PLUGINS.push(plugin);
}
// the product's own plugins: a fault in one is the product's, and stops the start
for (const create of PROFILE.plugins) {
  takePlugin(create(PLUGIN_CTX));
}
const BUILTIN = new Set(PLUGINS.map((p) => p.id));

// the plugin packages the user can install, and the ones installed (settings.json: installedPlugins; --plugins=a,b for one run);
// an installed plugin that fails to load is noted, not fatal: the IDE starts without it and the Host view says why
const CLI = catalog.optionsOf(argv);
// where the Host view puts the packages it downloads (plugin-remote.js): the user's plugin folder; a run of the checks gets an
// empty one of its own, looked in as well, so that what it downloads is found and nothing of this PC is touched
const INSTALL_DIR = SELFTEST ? fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-ide-plugins-')) : path.join(app.getPath('userData'), 'plugins');
const ROOTS = catalog.pluginRoots({
  testing: SELFTEST,
  sofiaRoot: SOFIA_ROOT,
  userData: app.getPath('userData'),
  // the core's own checks come with test packages (a working one, a broken one, one that is only listed)
  own: SELFTEST && !PROFILE.selftest ? [path.join(IDE_ROOT, 'core', 'test', 'fixtures', 'plugins')] : [],
  extra: SELFTEST ? [...CLI.dirs, INSTALL_DIR] : CLI.dirs,
});
let FOUND = catalog.discover(ROOTS);           // (found again after a download)
let wanted = CLI.plugins !== null ? CLI.plugins
  : SELFTEST ? (PROFILE.selftest ? [] : ['demo', 'broken'])
    : catalog.idsOf(loadSettings().installedPlugins);
const LOADED = catalog.loadInstalled({ wanted, packages: FOUND.packages, builtin: BUILTIN, ctx: PLUGIN_CTX, take: takePlugin });
for (const [id, why] of LOADED.failed) {
  console.error(`plugin ${id} was not loaded: ${why}`);
}
// the parts of the page the plugins bring (scripts, styles): plugin-web.js checks them, serveApp gives them
const WEB = webOf(PLUGINS);
// the channels the plugins have, listed once (preload.js lets the page ask for these through plugin.invoke)
const PLUGIN_CHANNELS = [...TAKEN.channels];
const LAYOUT = core.resolveLayout(SOFIA_ROOT);
const BUNDLED = fs.existsSync(LAYOUT.astRunPy)
  ? SOFIA_ROOT : path.join(process.resourcesPath || IDE_ROOT, 'runtime');

function runtimeVersion() {
  return remote.runtimeVersion(core.resolveLayout(BUNDLED).coreRoot);
}

// ---------------------------------------------------------------- settings (the user's folder)

function SETTINGS_FILE() {              // (a function declaration: the plugins are taken above, and ask for the installed ones)
  return path.join(app.getPath('userData'), 'settings.json');
}
const AI_MODELS_CACHE = () => path.join(app.getPath('userData'), 'ai-models.json');

function loadCachedAiModels() {
  if (SELFTEST || MEASURE) {
    return null;
  }
  try {
    const j = JSON.parse(fs.readFileSync(AI_MODELS_CACHE(), 'utf8'));
    if (j && Array.isArray(j.claude) && Array.isArray(j.gemini)) {
      return j;
    }
  } catch (e) { /* ignore */ }
  return null;
}

function saveCachedAiModels(data) {
  if (SELFTEST || MEASURE) {
    return;
  }
  try {
    fs.writeFileSync(AI_MODELS_CACHE(), JSON.stringify(data, null, 2));
  } catch (e) { /* ignore */ }
}

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveSettings(s) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  const tmp = SETTINGS_FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE());
}

let settings = {};

// The File menu's recent folders: the last opened first, 10 at most, each once (Windows paths ignore case).
// In settings.json as recentFolders; the self-test keeps its own list in memory only.
const RECENT_MAX = 10;
let recentFolders = [];
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
function addRecent(list, dir) {
  return [dir, ...list.filter((d) => !samePath(d, dir))].slice(0, RECENT_MAX);
}

// ---------------------------------------------------------------- the page's files: app://ide/...

// SOFIA_IDE_NO_GPU=1: draw without the graphics card (a measurement: the GPU process is the largest in memory)
if (process.env.SOFIA_IDE_NO_GPU === '1') {
  app.disableHardwareAcceleration();
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

// app://ide/...: the files of the IDE folder (the grammar and the language settings are in grammar/); app://ide/plugin/<id>/<file>:
// the page parts a plugin listed (plugin-web.js), and only those; app://ide/app/index.html has their tags in its marks.
function serveApp() {
  const notFound = () => new Response('not found', { status: 404 });
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    if (url.host !== 'ide') {
      return notFound();
    }
    let rel;
    try {
      rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch (e) {
      return new Response('bad request', { status: 400 });
    }
    if (rel === 'app/index.html') {
      const html = pageHtml(fs.readFileSync(path.join(IDE_ROOT, 'app', 'index.html'), 'utf8'), WEB);
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (rel.startsWith('plugin/')) {
      const file = pluginFile(WEB, rel);
      return file ? net.fetch(pathToFileURL(file).toString()) : notFound();
    }
    const full = insideRoot(IDE_ROOT, rel);
    return full ? net.fetch(pathToFileURL(full).toString()) : notFound();
  });
}

// ---------------------------------------------------------------- files

// A folder's entries: folders first, then files, by name (case ignored).
function listDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.'))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name), dir: e.isDirectory() }));
  entries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, 'ko', { sensitivity: 'base' })));
  return entries;
}

// An image for the page: a data: URL (the page may show data: images, not files). The picture of a Markdown file is read
// through this (renderer.js, renderMd), and so is a picture tab of a plugin, so it is the core's own.
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.webp': 'image/webp' };

function readImage(file) {
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type) {
    return { error: '그림 파일이 아닙니다' };
  }
  try {
    const st = fs.statSync(file);
    if (st.size > 32 * 1048576) {
      return { error: `그림이 너무 큽니다(${(st.size / 1048576).toFixed(1)} MB)` };
    }
    return { dataUrl: `data:${type};base64,${fs.readFileSync(file).toString('base64')}`, bytes: st.size, mtime: st.mtimeMs };
  } catch (e) {
    return { error: e.message };
  }
}

// A text file: { text, bom } (UTF-8; a byte-order mark is taken off and put back on saving), or { error }.
function readText(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    return { error: e.message };
  }
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bom ? bytes.subarray(3) : bytes);
    return { text, bom };
  } catch (e) {
    return { error: 'UTF-8이 아닌 파일이라 열지 않았습니다.' };
  }
}

// Creates a new empty UTF-8 file inside `dir` (prevents escaping `dir`).
function createTextFile(dir, rawName) {
  const name = String(rawName || '').trim();
  if (!name) {
    return { error: '파일 이름을 입력해 주세요.' };
  }
  if (/^[\\/]|^[A-Za-z]:|[<>:"|?*]/.test(name)) {
    return { error: '파일 이름에 사용할 수 없는 문자가 들어 있습니다.' };
  }
  const base = path.resolve(dir);
  const full = path.resolve(base, name);
  if (!full.startsWith(base + path.sep)) {
    return { error: '연 폴더 밖에는 파일을 만들 수 없습니다.' };
  }
  if (fs.existsSync(full)) {
    return { error: '이미 같은 이름의 파일이나 폴더가 있습니다.' };
  }
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '', 'utf8');
    return { ok: true, path: full };
  } catch (e) {
    return { error: e.message };
  }
}

// Moves a file or a folder (`from`) into the folder `toDir`, both inside the opened folder `root`. Nothing is
// overwritten: a same name there is an error. → { ok, path } (the new place) or { error }
function movePath(root, from, toDir) {
  if (!root || !from || !toDir) {
    return { error: '옮길 곳이 정해지지 않았습니다.' };
  }
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const base = path.resolve(root);
  const src = path.resolve(from);
  const dst = path.resolve(toDir);
  const within = (p, dir) => key(p) === key(dir) || key(p).startsWith(key(dir + path.sep));
  if (!within(src, base) || key(src) === key(base) || !within(dst, base)) {
    return { error: '연 폴더 안에서만 옮길 수 있습니다.' };
  }
  let st;
  let dt;
  try {
    st = fs.statSync(src);
    dt = fs.statSync(dst);
  } catch (e) {
    return { error: e.message };
  }
  if (!dt.isDirectory()) {
    return { error: '옮길 곳이 폴더가 아닙니다.' };
  }
  if (st.isDirectory() && within(dst, src)) {
    return { error: '폴더를 그 안으로는 옮길 수 없습니다.' };
  }
  if (key(path.dirname(src)) === key(dst)) {
    return { error: '이미 그 폴더에 있습니다.' };
  }
  const target = path.join(dst, path.basename(src));
  if (fs.existsSync(target)) {
    return { error: `${path.basename(src)}: 그 폴더에 같은 이름의 파일이나 폴더가 이미 있습니다.` };
  }
  try {
    try {
      fs.renameSync(src, target);
    } catch (e) {
      if (e.code !== 'EXDEV') {
        throw e;
      }
      fs.cpSync(src, target, { recursive: true, errorOnExist: true });   // (another volume: copy, then remove)
      fs.rmSync(src, { recursive: true, force: true });
    }
    return { ok: true, path: target };
  } catch (e) {
    return { error: `${path.basename(src)}: 옮기지 못했습니다 (${e.message})` };
  }
}

const WIN_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

// Renames a file or folder (`from`) in-place to `newName` inside the opened folder `root`.
// Supports case-only renames on Windows and never overwrites an existing sibling. → { ok, path, unchanged? } or { error }
function renamePath(root, from, newName) {
  if (!root || !from) {
    return { error: '이름을 바꿀 대상이 정해지지 않았습니다.' };
  }
  const trimmed = String(newName || '').trim();
  if (!trimmed) {
    return { error: '새 이름을 입력하세요.' };
  }
  if (trimmed === '.' || trimmed === '..' || /[\\/]/.test(trimmed)) {
    return { error: '이름에 경로 구분자(/, \\)나 상위 폴더(..)를 넣을 수 없습니다.' };
  }
  if (/[<>:"|?*\x00-\x1f]/.test(trimmed) || (process.platform === 'win32' && (/[. ]$/.test(trimmed) || WIN_RESERVED_NAME.test(trimmed)))) {
    return { error: '파일 이름에 사용할 수 없는 문자가 들어 있습니다.' };
  }
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const base = path.resolve(root);
  const src = path.resolve(from);
  const within = (p, dir) => key(p) === key(dir) || key(p).startsWith(key(dir + path.sep));
  if (!within(src, base) || key(src) === key(base)) {
    return { error: '연 폴더 안에서만 이름을 바꿀 수 있습니다.' };
  }
  if (!fs.existsSync(src)) {
    return { error: `${path.basename(src)}: 파일이나 폴더를 찾지 못했습니다.` };
  }
  const target = path.join(path.dirname(src), trimmed);
  if (!within(target, base)) {
    return { error: '연 폴더 안에서만 이름을 바꿀 수 있습니다.' };
  }
  if (src === target) {
    return { ok: true, path: target, unchanged: true };
  }
  const caseOnly = key(src) === key(target);
  if (!caseOnly && fs.existsSync(target)) {
    return { error: `${trimmed}: 같은 이름의 파일이나 폴더가 이미 있습니다.` };
  }
  try {
    fs.renameSync(src, target);
    return { ok: true, path: target };
  } catch (e) {
    return { error: `${path.basename(src)}: 이름을 바꾸지 못했습니다 (${e.message})` };
  }
}

// Lists example project folders (subfolders holding main.sf) for the 예제 menu (one kind: sofia, pixel, ...).
function scanExamples(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'build') {
      continue;
    }
    const full = path.join(dir, e.name);
    const mainFile = path.join(full, 'main.sf');
    if (fs.existsSync(mainFile)) {
      out.push({ name: e.name, label: e.name, dir: full, file: mainFile });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' }));
  return out;
}

// → { sofia: [example], pixel: [example], ..., groups: { sofia: [group] | null, ... } }: the core's kind, then each
// plugin's (examples: { kind: () => folder })
function listExamples() {
  const lay = core.resolveLayout(BUNDLED);
  const sofiaDir = lay.sofiaEx;
  const sofia = scanExamples(sofiaDir);
  const multiDir = path.join(lay.coreExamples, '폴더구조');
  const multiMain = path.join(multiDir, 'main.sf');
  if (fs.existsSync(multiMain)) {
    sofia.push({ name: '폴더구조', label: '폴더구조 (모듈·라이브러리)', dir: multiDir, file: multiMain });
  }
  const lists = { sofia };
  const groups = { sofia: groupExamples(sofiaDir, sofia) };
  for (const plugin of PLUGINS) {
    for (const [kind, folderOf] of Object.entries(plugin.examples || {})) {
      const dir = folderOf();
      lists[kind] = scanExamples(dir);
      groups[kind] = groupExamples(dir, lists[kind]);
    }
  }
  return Object.assign(lists, { groups });
}

// The topic groups of the 예제 menu for one kind, from categories.json in its folder:
// { groups: [{ name, items: [folder] }], titles: { folder: one line }, rest? }. Groups keep the file's order;
// folders that are not there are skipped, and a folder named twice stays in its first group. Folders no group
// names (a new example) go to the last group, `rest` (기타 when not given). Each example gets its title as
// `detail`. No file, or one that does not parse, gives null: the menu then lists the examples flat.
function groupExamples(dir, list) {
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(path.join(dir, 'categories.json'), 'utf8'));
  } catch (e) {
    return null;
  }
  if (!spec || !Array.isArray(spec.groups)) {
    return null;
  }
  const titles = spec.titles && typeof spec.titles === 'object' ? spec.titles : {};
  for (const ex of list) {
    if (typeof titles[ex.name] === 'string' && titles[ex.name]) {
      ex.detail = titles[ex.name];
    }
  }
  const byName = new Map(list.map((ex) => [ex.name, ex]));
  const used = new Set();
  const groups = [];
  for (const g of spec.groups) {
    if (!g || typeof g.name !== 'string' || !Array.isArray(g.items)) {
      continue;
    }
    const items = [];
    for (const name of g.items) {
      if (byName.has(name) && !used.has(name)) {
        used.add(name);
        items.push(byName.get(name));
      }
    }
    if (items.length > 0) {
      groups.push({ name: g.name, items });
    }
  }
  const rest = list.filter((ex) => !used.has(ex.name));
  if (rest.length > 0) {
    const restName = typeof spec.rest === 'string' && spec.rest ? spec.rest : '기타';
    const last = groups.find((g) => g.name === restName);
    if (last) {
      last.items.push(...rest);
    } else {
      groups.push({ name: restName, items: rest });
    }
  }
  return groups;
}

// The Lib menu: libraries copied into the open project's lib/ (lib/ made when missing). Each is a folder of
// Sofia files the programs import (pixel.ui: `import lib.ui as ui`); the plugins give them (libs: { name: { srcOf, to, use } }).
const LIBS = Object.assign({}, ...PLUGINS.map((p) => p.libs || {}));

// { dest, files, use }, { exists: dest } when it is there and overwrite is not given, or { error }
function copyLib(projectDir, name, overwrite) {
  const lib = LIBS[name];
  if (!lib) {
    return { error: `모르는 라이브러리: ${name}` };
  }
  const proj = path.resolve(String(projectDir || ''));
  if (!projectDir || !fs.existsSync(proj) || !fs.statSync(proj).isDirectory()) {
    return { error: '먼저 프로젝트 폴더를 열어 주세요.' };
  }
  const src = lib.srcOf();
  if (!fs.existsSync(src)) {
    return { error: `라이브러리 원본을 찾지 못했습니다: ${src}` };
  }
  const libDir = path.join(proj, 'lib');
  const dest = path.join(libDir, lib.to);
  if (fs.existsSync(libDir) && !fs.statSync(libDir).isDirectory()) {
    return { error: `lib가 폴더가 아니라 파일입니다: ${libDir}` };
  }
  if (fs.existsSync(dest) && !overwrite) {
    return { exists: dest };
  }
  let files = 0;
  try {
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(src, dest, {
      recursive: true,
      force: true,
      filter: (f) => {
        const base = path.basename(f);
        if (f !== src && (base === 'build' || base.startsWith('.'))) {
          return false;
        }
        if (fs.statSync(f).isFile()) {
          files++;
        }
        return true;
      },
    });
  } catch (e) {
    return { error: `복사하지 못했습니다: ${e.message}` };
  }
  return { dest, files, use: lib.use };
}

// ---------------------------------------------------------------- the plugin packages (the Host view)

// what the Host view shows (plugin-catalog.js describe)
// installed packages a download replaced by a newer version: the new one is taken at the next start
const UPDATED = new Set();

function packagesView() {
  const view = catalog.describe({
    packages: FOUND.packages, problems: FOUND.problems, builtin: BUILTIN, loaded: LOADED.loaded, wanted,
    failed: LOADED.failed, plugins: PLUGINS,
  });
  for (const e of view.entries) {
    e.updated = UPDATED.has(e.id) && (e.state === 'installed' || e.state === 'error');
  }
  view.restartNeeded = view.restartNeeded || view.entries.some((e) => e.updated);
  return view;
}

// ---------------------------------------------------------------- the hosts on GitHub (plugin-remote.js)

// The catalog of the repository of hosts, read when the Host view asks (kept 10 minutes; ⟳ reads it again). A run of the checks
// never goes to the internet: it reads only a catalog it serves itself (SOFIA_PLUGIN_CATALOG).
let remoteCache = null;                  // { at, source, packages, problems }
const netFetch = (url, opts) => net.fetch(url, opts);

async function remoteView({ refresh = false } = {}) {
  if ((SELFTEST || MEASURE) && !process.env.SOFIA_PLUGIN_CATALOG) {
    return { off: true, source: '', entries: [], problems: [], error: '' };
  }
  let source = null;
  try {
    source = remote.catalogSource();
    if (refresh || !remoteCache || remoteCache.source.url !== source.url || Date.now() - remoteCache.at > 10 * 60 * 1000) {
      const text = await remote.fetchCatalog({ fetch: netFetch, url: source.url });
      remoteCache = { at: Date.now(), source, ...remote.parseCatalog(text, { allow: source.allow, platform: remote.platformId() }) };
    }
  } catch (e) {
    remoteCache = null;                  // (a failure is not kept: the next look tries again)
    return { source: source ? source.url : '', entries: [], problems: [], error: e.message };
  }
  return {
    source: remoteCache.source.url,
    entries: remote.remoteEntries({
      packages: remoteCache.packages, local: FOUND.packages, builtin: BUILTIN, installDir: INSTALL_DIR,
      runtime: runtimeVersion(),
    }),
    problems: remoteCache.problems,
    error: '',
  };
}

// Downloads a host of the catalog into INSTALL_DIR (the user says yes first), and installs it: it is taken at the next start, as
// one installed from the list. -> the Host view's list (packagesView), { cancelled: true, ... } or { error }
let downloading = null;
async function downloadPackage(id) {
  if (downloading) {
    return { error: `${downloading}을(를) 내려받는 중입니다` };
  }
  const view = await remoteView();
  if (view.error || view.off) {
    return { error: view.error || '호스트 목록을 읽지 않았습니다' };
  }
  const entry = view.entries.find((e) => e.id === id);
  if (!entry) {
    return { error: `목록에 없는 호스트입니다: ${id}` };
  }
  if (entry.blocked) {
    return { error: `${entry.name}: ${entry.blocked}` };
  }
  if (entry.action === 'none') {
    return { error: `${entry.name} ${entry.haveVersion}이(가) 이미 있습니다` };
  }
  if (!SELFTEST && !MEASURE) {
    const u = new URL(entry.url);
    const answer = await dialog.showMessageBox(win, {
      type: 'question', buttons: [entry.action === 'update' ? '내려받아 업데이트' : '내려받아 설치', '취소'], defaultId: 0, cancelId: 1, noLink: true,
      title: '호스트 설치',
      message: entry.action === 'update'
        ? `${entry.name}을(를) ${entry.haveVersion}에서 ${entry.version}(으)로 업데이트할까요?`
        : `${entry.name} ${entry.version}을(를) 내려받아 설치할까요?`,
      detail: [
        `받는 곳: ${u.host}${u.pathname.split('/').slice(0, 3).join('/')}`,
        `파일: ${decodeURIComponent(u.pathname.split('/').pop())} (${(entry.size / 1e6).toFixed(1)} MB)`,
        '받은 파일은 목록의 SHA-256과 맞춰 본 뒤에 설치합니다.',
        '호스트는 IDE와 같은 권한으로 실행되는 프로그램입니다.',
      ].join('\n'),
    });
    if (answer.response !== 0) {
      return Object.assign(packagesView(), { cancelled: true });
    }
  }
  downloading = id;
  try {
    const buf = await remote.download(entry, { fetch: netFetch, allow: remoteCache.source.allow });
    const done = remote.installZip(buf, id, INSTALL_DIR);
    FOUND = catalog.discover(ROOTS);
    const pkg = FOUND.packages.find((p) => p.id === id);
    if (!pkg || path.resolve(pkg.dir) !== path.resolve(done.dir)) {
      return { error: `${entry.name}을(를) 내려받았지만, 다른 곳에 있는 같은 id의 플러그인이 먼저 쓰입니다: ${pkg ? pkg.dir : '?'}` };
    }
    if (wanted.includes(id)) {
      UPDATED.add(id);
      return packagesView();
    }
    const r = changePackages(id, true);
    return r.error ? Object.assign(packagesView(), { note: r.error }) : r;
  } catch (e) {
    return { error: `${entry.name}: ${e.message}` };
  } finally {
    downloading = null;
  }
}

// Installs (on) or removes a package: the list of the installed is kept in settings.json, and the plugin itself comes or goes at
// the next start (a plugin's hosts, channels and page parts are taken when the window opens). → the new view, or { error }
function changePackages(id, on) {
  if (CLI.plugins !== null) {
    return { error: '이 실행은 --plugins=로 설치 목록을 정해서 시작했습니다. 목록을 바꾸려면 그 옵션 없이 다시 시작하세요.' };
  }
  if (typeof id !== 'string' || BUILTIN.has(id)) {
    return { error: '이 IDE에 들어 있는 플러그인은 설치하거나 제거할 수 없습니다.' };
  }
  if (on && !FOUND.packages.some((p) => p.id === id)) {
    return { error: `설치할 수 있는 플러그인이 아닙니다: ${id}` };
  }
  wanted = on ? [...wanted.filter((x) => x !== id), id] : wanted.filter((x) => x !== id);
  if (!SELFTEST && !MEASURE) {
    settings.installedPlugins = wanted;
    saveSettings(settings);
  }
  return packagesView();
}

// Closes the window (the page asks first when files are unsaved) and starts the IDE again; a run of the checks only says so
let restartAfterClose = false;
function restartIde() {
  if (SELFTEST || MEASURE) {
    return { restarting: false, test: true };
  }
  restartAfterClose = true;
  win.close();
  return { restarting: true };
}

// Creates a new project subfolder inside `parentDir` with a starter main.sf (a plugin's template gives its own files:
// config.sf and main.sf for the pixel game).
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function createProject(parentDir, rawName, template = 'console') {
  const name = String(rawName || '').trim();
  if (!name) {
    return { error: '프로젝트 이름을 입력해 주세요.' };
  }
  if (name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || /[. ]$/.test(name) || WIN_RESERVED.test(name)) {
    return { error: '폴더 이름으로 사용할 수 없는 문자가 들어 있습니다.' };
  }
  const base = path.resolve(String(parentDir || ''));
  if (!base || !fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
    return { error: '선택한 상위 폴더를 찾지 못했습니다.' };
  }
  const dir = path.join(base, name);
  if (fs.existsSync(dir)) {
    return { error: '이미 같은 이름의 폴더나 파일이 있습니다.' };
  }
  const mainFile = path.join(dir, 'main.sf');
  const safeTitle = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const templates = Object.assign({}, ...PLUGINS.map((p) => p.templates || {}));
  try {
    fs.mkdirSync(dir, { recursive: false });
    const makeFiles = Object.prototype.hasOwnProperty.call(templates, template) ? templates[template] : null;
    if (makeFiles) {
      for (const [file, text] of makeFiles(name, safeTitle)) {
        fs.writeFileSync(path.join(dir, file), text, 'utf8');
      }
    } else {
      const mainSrc = [
        `-- ${name}`,
        "print('안녕, Sofia!')",
        '',
      ].join('\n');
      fs.writeFileSync(mainFile, mainSrc, 'utf8');
    }
    return { ok: true, dir, file: mainFile };
  } catch (e) {
    return { error: e.message };
  }
}

// Writes through a temporary file, so a failed write leaves the old file.
function writeText(file, text, bom) {
  const tmp = `${file}.sofia-tmp`;
  try {
    fs.writeFileSync(tmp, bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]) : text, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (e2) {
      // (none was made)
    }
    return { error: e.message };
  }
}

// ---------------------------------------------------------------- runs

let win = null;
const send = (channel, data) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
};
// One run at a time. Every message about a run carries its number, so the page shows nothing of an older one.
let runId = 0;
// SOFIA_SCRIPT_DIR tells the tools (a host's run tool, e.g. pixel.py) where the Sofia core is, so that a tool does not have to guess it from
// the place it lies in: a host kept in a folder of its own (sofia-host/hosts/<id>, or an installed package) finds the core all the same.
const runner = new core.Runner({
  input: 'pipe',
  onOutput: (text, stream) => send('run:output', { id: runId, text, stream }),
  env: Object.assign({}, process.env, { SOFIA_SCRIPT_DIR: core.resolveLayout(BUNDLED).coreRoot }),
});
let currentFolder = null;                  // the folder the page has open (folder:opened)
// the AI panel (ai.js): Claude Code in the open project folder
const aiRunner = new AiRunner((ev) => send('ai:event', ev));
// the Sofia documents the AI may read: this Sofia folder's, else the bundled runtime's
const DOCS_ROOT = fs.existsSync(path.join(LAYOUT.coreDocsRoot, '언어명세.md')) ? SOFIA_ROOT : BUNDLED;
const NAMES = Object.assign({ ast: 'AST 인터프리터', c: 'C 실행기' }, ...PLUGINS.map((p) => p.hostNames || {}));

function pythonCommand() {
  if (settings.python) {
    return settings.python;
  }
  if (process.env.SOFIA_PYTHON) {
    return process.env.SOFIA_PYTHON;
  }
  const own = path.join(BUNDLED, 'python', 'python.exe');
  if (process.platform === 'win32' && fs.existsSync(own)) {
    return own;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

// Options for the hosts' run tools (the checks run pixel without a window: SOFIA_IDE_HOST_ARGS='["--headless"]').
function hostArgs() {
  try {
    const a = JSON.parse(process.env.SOFIA_IDE_HOST_ARGS || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch (e) {
    return [];
  }
}

// Starts a run of `file` (the start file). runner: null (the setting, a host program on its host) or 'c'.
async function startRun({ file, runner: asked }) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { error: `${file}을(를) 읽지 못했습니다: ${e.message}` };
  }
  const here = path.dirname(file);
  const rootDir = core.findProjectRoot(here);
  const name = core.chooseRunner(asked || settings.runner || 'ast', rootDir, source);
  const tools = {};
  for (const k of Object.keys(core.TOOLS)) {
    tools[k] = core.findTool(here, core.TOOLS[k], settings[k + 'Path'], BUNDLED);
  }
  const need = core.HOSTS[name] ? [name] : name === 'c' ? ['bytecode', 'c'] : ['ast'];
  const missing = need.filter((k) => !tools[k]);
  if (missing.length > 0) {
    return { error: `실행 도구를 찾지 못했습니다: ${missing.map((k) => core.TOOLS[k].join('/')).join(', ')}` };
  }
  const plan = core.planRun({ file, rootDir, runner: name, python: pythonCommand(), tools, hostArgs: hostArgs() });
  const started = Date.now();
  const id = ++runId;
  const info = { id, runner: name, name: NAMES[name], rootDir, file, rel: path.relative(rootDir, file).split(path.sep).join('/') };
  send('run:begin', info);
  const going = runner.run(plan, {
    onSwitch(h, mod) {
      send('run:output', { id, text: `(${mod} 모듈을 쓰는 프로그램이라 ${NAMES[h]}로 실행합니다)\n`, stream: 'info' });
    },
    onStartError(cmd, e) {
      send('run:output', { id, text: `${cmd}을(를) 실행하지 못했습니다: ${e.message}\n`, stream: 'stderr' });
    },
  });
  going.then((result) => {
    if (result.stale) {
      return;                         // stopped, or a newer run started
    }
    const diagnostics = [];
    for (const [f, list] of core.parseDiagnostics(result.stderr, rootDir)) {
      for (const d of list) {
        diagnostics.push(Object.assign({ file: f }, d));
      }
    }
    send('run:end', { id, code: result.code, runner: result.runner, secs: (Date.now() - started) / 1000, diagnostics });
  });
  return info;
}

// ---------------------------------------------------------------- the window

function createWindow(show) {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    backgroundColor: '#1e1e1e',
    title: 'Sofia IDE',
    // (the program made by tools/pack.js shows its .exe's icon; run from the folder, the window takes the same one from assets/)
    ...(app.isPackaged ? {} : { icon: path.join(IDE_ROOT, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png') }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--sofia-plugin-ipc=${PLUGIN_CHANNELS.join(',')}`],   // (preload.js: the channels the page may ask for)
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.code === 'F12') {
      win.webContents.toggleDevTools();     // (the page's console, for finding faults)
    }
  });
  if (show) {
    win.once('ready-to-show', () => win.show());
  }
  // closing with unsaved files: the page says so (beforeunload), this asks
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['저장하지 않고 닫기', '취소'],
      defaultId: 1,
      cancelId: 1,
      message: '저장하지 않은 파일이 있습니다.',
      detail: '닫으면 바뀐 내용이 사라집니다.',
    });
    if (choice === 0) {
      event.preventDefault();
    } else {
      restartAfterClose = false;        // (a restart that was asked for is called off with the closing)
    }
  });
  win.loadURL('app://ide/app/index.html');
  return win;
}

function registerIpc() {
  ipcMain.handle('folder:pick', async (e, title) => {
    const opts = { properties: ['openDirectory'] };
    if (typeof title === 'string' && title) {
      opts.title = title;
    }
    const r = await dialog.showOpenDialog(win, opts);
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('folder:opened', (e, dir) => {
    currentFolder = dir || null;
    if (dir) {
      recentFolders = addRecent(recentFolders, dir);
    }
    if (!SELFTEST && !MEASURE) {
      settings.lastFolder = dir;
      settings.recentFolders = recentFolders;
      saveSettings(settings);
    }
    return recentFolders;
  });
  ipcMain.handle('folder:recent', (e, change) => {
    // the File menu's recent folders: { remove: dir } (a folder that is gone) or { clear: true }
    if (change && change.clear) {
      recentFolders = [];
    } else if (change && typeof change.remove === 'string') {
      recentFolders = recentFolders.filter((d) => !samePath(d, change.remove));
    }
    if (!SELFTEST && !MEASURE) {
      settings.recentFolders = recentFolders;
      saveSettings(settings);
    }
    return recentFolders;
  });
  ipcMain.handle('layout:save', (e, sizes) => {
    // the width of the tree and the height of the panel, as the user dragged them
    if (!SELFTEST && !MEASURE && sizes && Number.isFinite(sizes.sidebar) && Number.isFinite(sizes.panel)) {
      settings.layout = { sidebar: Math.round(sizes.sidebar), panel: Math.round(sizes.panel) };
      if (Number.isFinite(sizes.ai)) {
        settings.layout.ai = Math.round(sizes.ai);    // (the AI panel's width)
      }
      saveSettings(settings);
    }
  });
  ipcMain.handle('editor:fontSize', (e, size) => {
    // the code editor's font size (Ctrl+wheel, Ctrl+= / Ctrl+-, the View menu), for the next start
    if (!SELFTEST && !MEASURE && Number.isFinite(size)) {
      settings.fontSize = Math.round(size);
      saveSettings(settings);
    }
  });
  ipcMain.handle('editor:minimap', (e, on) => {
    // the minimap at the right of the code (the View menu), for the next start
    if (!SELFTEST && !MEASURE && typeof on === 'boolean') {
      settings.minimap = on;
      saveSettings(settings);
    }
  });
  ipcMain.handle('toolbar:order', (e, order) => {
    // the order of the toolbar's groups, as the user dragged them (ids: file, run, view, ai, plugin:<id>); [] = the first order
    if (!SELFTEST && !MEASURE && Array.isArray(order) && order.length <= 100
      && order.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 100)) {
      if (order.length) {
        settings.toolbarOrder = order;
      } else {
        delete settings.toolbarOrder;
      }
      saveSettings(settings);
    }
  });
  ipcMain.handle('fs:list', (e, dir) => {
    try {
      return listDir(dir);
    } catch (err) {
      return { error: err.message };
    }
  });
  ipcMain.handle('fs:read', (e, file) => readText(file));
  ipcMain.handle('fs:readImage', (e, file) => readImage(file));
  ipcMain.handle('fs:write', (e, file, text, bom) => writeText(file, text, bom));
  ipcMain.handle('fs:create', (e, dir, name) => createTextFile(dir, name));
  ipcMain.handle('fs:move', (e, root, from, toDir) => movePath(root, from, toDir));
  ipcMain.handle('fs:rename', (e, root, from, newName) => renamePath(root, from, newName));
  ipcMain.handle('project:create', (e, parentDir, name, template) => createProject(parentDir, name, template));
  ipcMain.handle('examples:list', () => listExamples());
  ipcMain.handle('shell:openExternal', (e, url) => (/^(https?|mailto):/i.test(String(url)) ? shell.openExternal(String(url)).then(() => true) : false));
  ipcMain.handle('lib:copy', (e, projectDir, name, overwrite) => copyLib(projectDir, name, !!overwrite));
  ipcMain.handle('lib:list', (e, projectDir) => catalog.libsListing({
    plugins: PLUGINS, packages: FOUND.packages, loaded: new Set(PLUGINS.map((p) => p.id)),
    projectDir: typeof projectDir === 'string' && projectDir ? projectDir : null,
  }));
  // the plugin packages (the Host view): list, install, remove (kept in settings.json; they act at the next start), restart
  ipcMain.handle('packages:list', () => packagesView());
  ipcMain.handle('packages:install', (e, id) => changePackages(id, true));
  ipcMain.handle('packages:uninstall', (e, id) => changePackages(id, false));
  ipcMain.handle('packages:restart', () => restartIde());
  ipcMain.handle('packages:remote', (e, opts) => remoteView({ refresh: !!(opts && opts.refresh) }));
  ipcMain.handle('packages:download', (e, id) => downloadPackage(id));
  ipcMain.handle('win:devtools', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.toggleDevTools();
    }
  });
  ipcMain.handle('win:close', () => {
    if (win && !win.isDestroyed()) {
      win.close();
    }
  });
  ipcMain.handle('run:start', (e, req) => startRun(req));
  ipcMain.handle('run:stop', () => runner.stop());
  ipcMain.handle('ai:send', (e, req) => {
    const provider = req && AI_PROVIDERS.includes(req.provider) ? req.provider : 'claude';
    const hasModel = req && typeof req.model === 'string';
    const model = hasModel
      ? req.model
      : (provider === 'gemini' ? (settings.geminiModel || '')
        : provider === 'codex' ? (settings.codexModel || '') : (settings.aiModel || 'sonnet'));
    return aiRunner.start({
      provider,
      folder: req && req.folder,
      text: String((req && req.text) || ''),
      images: req && req.images,
      outputOnly: !!(req && req.outputOnly),
      fast: !!(req && req.fast),
      session: req && req.session,
      allowBash: !!(req && req.allowBash),
      docsRoot: DOCS_ROOT,
      // what the plugins add to the documents and the examples the AI is told about
      extra: {
        docs: PLUGINS.flatMap((p) => (p.aiDocs ? p.aiDocs(DOCS_ROOT) : [])),
        examples: PLUGINS.flatMap((p) => (p.aiExamples ? p.aiExamples(DOCS_ROOT) : [])),
      },
      claudePath: settings.claudePath,
      geminiPath: settings.geminiPath,
      codexPath: settings.codexPath,
      model,
      effort: provider === 'codex' && req && typeof req.effort === 'string' ? req.effort : '',
    });
  });
  ipcMain.handle('ai:stop', () => aiRunner.stop());
  ipcMain.handle('ai:open', (e, on) => {
    if (!SELFTEST && !MEASURE && typeof on === 'boolean') {
      settings.aiOpen = on;
      saveSettings(settings);
    }
  });
  ipcMain.handle('ai:provider', (e, provider) => {
    if (!SELFTEST && !MEASURE && AI_PROVIDERS.includes(provider)) {
      settings.aiProvider = provider;
      saveSettings(settings);
    }
  });
  ipcMain.handle('ai:model', (e, req) => {
    if (SELFTEST || MEASURE || !req || typeof req.model !== 'string') {
      return;
    }
    if (req.provider === 'gemini') {
      settings.geminiModel = req.model;
      saveSettings(settings);
    } else if (req.provider === 'codex') {
      settings.codexModel = req.model;
      saveSettings(settings);
    } else if (req.provider === 'claude') {
      settings.aiModel = req.model || 'sonnet';
      saveSettings(settings);
    }
  });
  ipcMain.handle('ai:effort', (e, effort) => {
    if (!SELFTEST && !MEASURE && typeof effort === 'string' && /^[a-z]*$/.test(effort)) {
      settings.codexEffort = effort;
      saveSettings(settings);
    }
  });
  ipcMain.handle('ai:models', async (e, opts) => {
    const gem = findGemini(settings.geminiPath);
    if ((SELFTEST || MEASURE) && !(opts && opts.refresh) && !process.env.SOFIA_CLAUDE_EXE && !process.env.SOFIA_GEMINI_EXE
      && !process.env.SOFIA_CODEX_EXE) {
      return {
        claude: DEFAULT_CLAUDE_MODELS,
        gemini: gem && gem.kind === 'agy' ? DEFAULT_AGY_MODELS : DEFAULT_GEMINI_MODELS,
        codex: DEFAULT_CODEX_MODELS,
        geminiKind: gem ? gem.kind : null,
      };
    }
    const fresh = await listAllModels({ claudePath: settings.claudePath, geminiPath: settings.geminiPath, codexPath: settings.codexPath });
    saveCachedAiModels(fresh);
    return fresh;
  });
  ipcMain.handle('run:input', (e, line) => runner.send(line));
  ipcMain.handle('run:eof', () => runner.endInput());
  // (the plugins' channels are opened as each plugin is taken: takePlugin, after these)
  ipcMain.handle('ide:start', () => {
    // what to open first: --open DIR [FILE], --measure DIR FILE, or the folder of last time
    const i = argv.indexOf(MEASURE ? '--measure' : '--open');
    const given = i >= 0 ? argv.slice(i + 1).filter((a) => !a.startsWith('--')) : [];
    const folder = given[0] || (SELFTEST ? null : settings.lastFolder);
    const assets = path.join(IDE_ROOT, 'node_modules', 'monaco-editor', 'min', 'vs', 'assets');
    const worker = fs.readdirSync(assets).find((n) => /^editor\.worker-[\w-]+\.js$/.test(n));
    const gem = findGemini(settings.geminiPath);
    const cachedModels = loadCachedAiModels();
    const geminiKind = gem ? gem.kind : null;
    const initialModels = {
      claude: cachedModels && cachedModels.claude.length ? cachedModels.claude : DEFAULT_CLAUDE_MODELS,
      gemini: cachedModels && cachedModels.gemini.length && (!cachedModels.geminiKind || cachedModels.geminiKind === geminiKind)
        ? cachedModels.gemini
        : (geminiKind === 'agy' ? DEFAULT_AGY_MODELS : DEFAULT_GEMINI_MODELS),
      codex: cachedModels && Array.isArray(cachedModels.codex) && cachedModels.codex.length ? cachedModels.codex : DEFAULT_CODEX_MODELS,
    };
    return {
      workerUrl: `app://ide/node_modules/monaco-editor/min/vs/assets/${worker}`,
      folder: folder && fs.existsSync(folder) ? path.resolve(folder) : null,
      file: given[1] ? path.resolve(given[0], given[1]) : null,
      layout: settings.layout || null,
      fontSize: Number.isFinite(settings.fontSize) ? settings.fontSize : null,
      recentFolders,
      minimap: typeof settings.minimap === 'boolean' && !SELFTEST ? settings.minimap : true,
      toolbarOrder: Array.isArray(settings.toolbarOrder) && !SELFTEST && !MEASURE ? settings.toolbarOrder : null,
      aiOpen: typeof settings.aiOpen === 'boolean' && !SELFTEST ? settings.aiOpen : true,
      aiProvider: AI_PROVIDERS.includes(settings.aiProvider) && !SELFTEST ? settings.aiProvider : 'claude',
      aiModel: typeof settings.aiModel === 'string' && settings.aiModel && !SELFTEST ? settings.aiModel : 'sonnet',
      geminiModel: typeof settings.geminiModel === 'string' && !SELFTEST ? settings.geminiModel : '',
      codexModel: typeof settings.codexModel === 'string' && !SELFTEST ? settings.codexModel : '',
      codexEffort: typeof settings.codexEffort === 'string' && !SELFTEST ? settings.codexEffort : '',
      aiModels: initialModels,
      aiImageLimits: AI_IMAGE_LIMITS,
      aiProviders: { claude: !!findClaude(settings.claudePath), gemini: !!gem, codex: !!findCodex(settings.codexPath), geminiKind },
      platform: process.platform,
      versions: { ide: IDE_VERSION, sofiaScript: runtimeVersion(), electron: process.versions.electron, chrome: process.versions.chrome },
      grammar: process.env.SOFIA_IDE_GRAMMAR || settings.grammar || 'textmate',   // or 'monarch'
      // Monaco's input: Chromium's EditContext (true) or a hidden text area (false); SOFIA_IDE_EDITCONTEXT=0|1
      editContext: process.env.SOFIA_IDE_EDITCONTEXT ? process.env.SOFIA_IDE_EDITCONTEXT === '1'
        : settings.editContext !== undefined ? !!settings.editContext : true,
    };
  });
  ipcMain.on('ide:ready', (e, timings) => {
    if (MEASURE) {
      measureReady(timings);
    }
  });
}

// ---------------------------------------------------------------- --measure

// ready_ms: from the start of the program until the editor shows the folder (and the file); the page's
// own times are from its start (monaco_ms: the editor's code read; textmate_ms: the grammar and WebAssembly)
function measureReady(timings) {
  const created = typeof process.getCreationTime === 'function' ? process.getCreationTime() : null;
  const readyMs = created ? Math.round(Date.now() - created) : null;
  console.log(`MEASURE ready_ms=${readyMs} page_ready_ms=${timings.ready} monaco_ms=${timings.monacoLoaded} textmate_ms=${timings.textmateMs}`);
  setTimeout(() => {
    let ws = 0;
    let priv = 0;
    for (const m of app.getAppMetrics()) {
      ws += m.memory.workingSetSize || 0;
      priv += m.memory.privateBytes || 0;
    }
    console.log(`MEASURE idle_working_set_mb=${(ws / 1024).toFixed(1)} idle_private_mb=${(priv / 1024).toFixed(1)} processes=${app.getAppMetrics().length}`);
    for (const m of app.getAppMetrics()) {
      console.log(`MEASURE process ${m.type}${m.serviceName ? ' ' + m.serviceName : ''}: working_set_mb=${(m.memory.workingSetSize / 1024).toFixed(1)} private_mb=${((m.memory.privateBytes || 0) / 1024).toFixed(1)}`);
    }
    win.webContents.executeJavaScript('JSON.stringify([ideTest.errors.length, ideTest.activePath(), ideTest.state.grammar])').then((v) => {
      const [errors, file, grammar] = JSON.parse(v);
      console.log(`MEASURE page_errors=${errors} open_file=${file} grammar=${grammar}`);
      app.quit();
    });
  }, 10000);
}

// ---------------------------------------------------------------- start and end

app.whenReady().then(async () => {
  settings = SELFTEST ? {} : loadSettings();
  recentFolders = Array.isArray(settings.recentFolders)
    ? settings.recentFolders.filter((d) => typeof d === 'string').slice(0, RECENT_MAX) : [];
  Menu.setApplicationMenu(null);          // (no Reload on a key: the keys are the page's)
  serveApp();
  createWindow(!SELFTEST);
  if (SELFTEST) {
    // A window that is not shown gets an animation frame about once a second, so Monaco would draw a
    // newly opened file up to a second late, which use never sees. The test window is shown, but it
    // cannot be seen or clicked, does not take the focus and has no taskbar button.
    win.setSkipTaskbar(true);
    win.setIgnoreMouseEvents(true);
    win.setOpacity(0);
    win.showInactive();
    const code = await require(PROFILE.selftest || path.join(__dirname, 'selftest-core.js')).run(win, { runner, IDE_ROOT, SOFIA_ROOT, BUNDLED, python: pythonCommand(), core, installDir: INSTALL_DIR });
    await Promise.all([runner.stop(), aiRunner.stop()]);
    try {
      fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
    } catch (e) {
      // (the temporary folder stays)
    }
    app.exit(code);
  }
});

let quitting = false;
app.on('before-quit', (event) => {
  if (!quitting && (runner.busy || aiRunner.busy)) {
    event.preventDefault();             // the game, the tools and the AI the IDE started go too
    quitting = true;
    Promise.all([runner.stop(), aiRunner.stop()]).then(() => app.quit());
  }
});

app.on('window-all-closed', () => {
  if (restartAfterClose) {
    app.relaunch();                     // (the same command line: the plugins installed or removed are taken or left at this start)
  }
  app.quit();
});
