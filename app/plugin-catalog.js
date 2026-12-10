// Plugin packages: how the IDE finds the plugins it could have, which of them the user installed, and how it loads them.
// Used by ide-main.js; it needs nothing but Node, so the rules are tested without Electron (core/test/plugin-catalog.test.js).
//
// A package is a folder with a manifest, sofia-plugin.json:
//   { "id": "pixel", "name": "Pixel", "version": "0.1.0", "description": "...",
//     "main": "ide/app/pixel-plugin.js", "export": "createPixelPlugin",
//     "hosts": [{ "id": "pixel", "label": "Pixel 게임 창" }], "libs": [{ "name": "pixel.ui", "description": "..." }] }
//   id, name, main   required (main: a .js file inside the folder that exports the plugin's factory: createPlugin(ctx) -> plugin)
//   export           the factory's name in main's exports (the default: exports.createPlugin, or the exports themselves)
//   hosts, libs      only for the lists the page shows before the plugin is loaded; the plugin itself says what it has
// The packages are looked for in the folders beside this IDE (the Sofia folder), in <userData>/plugins, and in --plugin-dir=DIR.
// In each of those folders a package is a folder of it, or the folder itself; or a collection: a folder with a sofia-plugins.json
// ({ "dir": "hosts" }) whose folder `dir` holds a package in each of its folders (the repository sofia-host/ keeps the hosts so).
// Which packages are installed is the user's choice (settings.json: installedPlugins; --plugins=a,b says it for one run). The
// plugins of the installed packages are loaded when the IDE starts: installing or removing one takes effect at the next start.
// A plugin is the program's own code, run with the same rights as the IDE: only packages the user put in those folders are loaded
// (or downloaded into <userData>/plugins from the Host view, after the user said yes: plugin-remote.js).
//
// A plugin that cannot be taken (a fault in its manifest, its code, its hosts or its channels) is that plugin's fault alone: it is
// noted for the page and the IDE starts without it, so it can still be removed. The product's own plugins (startIde) are not
// treated so: a fault there is the product's and stops the start.
'use strict';

const fs = require('fs');
const path = require('path');
const { webOf, insideRoot } = require('./plugin-web.js');

const MANIFEST = 'sofia-plugin.json';
const COLLECTION = 'sofia-plugins.json';
const ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const HOST_ID_RE = /^[a-z][a-z0-9_]*$/;
const CHANNEL_RE = /^[a-z]+:[A-Za-z]+$/;
const LIB_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const LIB_DIR_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EXPORT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const optText = (v, max) => v === undefined || isText(v, max);
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------- the manifest

// The manifest of the package in `dir`: { manifest } (checked, with hosts and libs as lists) or { error }
function readManifest(dir) {
  let m;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    return { error: `${MANIFEST}을(를) 읽지 못했습니다: ${e.message}` };
  }
  const bad = (what) => ({ error: `${MANIFEST}: ${what}` });
  if (!isMap(m)) {
    return bad('JSON 객체가 아닙니다');
  }
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) {
    return bad(`id는 소문자로 시작하는 짧은 이름이어야 합니다 (${ID_RE})`);
  }
  if (!isText(m.name, 60) || !optText(m.version, 20) || !optText(m.description, 300)) {
    return bad('name은 꼭 있어야 하고, name·version·description은 짧은 글이어야 합니다');
  }
  if (typeof m.main !== 'string' || !/\.js$/.test(m.main) || path.isAbsolute(m.main)) {
    return bad('main은 플러그인 폴더 안의 .js 파일 경로여야 합니다');
  }
  const file = insideRoot(dir, m.main);
  if (!file) {
    return bad('main이 플러그인 폴더 밖을 가리킵니다');
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    // not there
  }
  if (!stat || !stat.isFile()) {
    return bad(`main 파일이 없습니다: ${m.main}`);
  }
  if (m.export !== undefined && !(typeof m.export === 'string' && EXPORT_RE.test(m.export))) {
    return bad('export는 이름이어야 합니다');
  }
  const hosts = [];
  for (const h of m.hosts === undefined ? [] : Array.isArray(m.hosts) && m.hosts.length <= 16 ? m.hosts : [null]) {
    if (!isMap(h) || typeof h.id !== 'string' || !HOST_ID_RE.test(h.id) || !optText(h.label, 40)) {
      return bad('hosts는 { id, label? } 목록(16개까지)이어야 합니다');
    }
    hosts.push({ id: h.id, label: h.label || h.id });
  }
  const libs = [];
  for (const l of m.libs === undefined ? [] : Array.isArray(m.libs) && m.libs.length <= 32 ? m.libs : [null]) {
    if (!isMap(l) || typeof l.name !== 'string' || !LIB_NAME_RE.test(l.name) || !optText(l.description, 200)) {
      return bad('libs는 { name, description? } 목록(32개까지)이어야 합니다');
    }
    libs.push({ name: l.name, description: l.description || '' });
  }
  return {
    manifest: {
      id: m.id, name: m.name, version: m.version || '', description: m.description || '', main: m.main, export: m.export || '', hosts, libs,
    },
  };
}

// ---------------------------------------------------------------- finding the packages

// The packages in the folders `roots` (a root that is a package itself counts, else each folder in it that is one):
// { packages: [{ id, dir, manifest }], problems: [{ dir, error }] }. The first package of an id is the one; a package with a
// bad manifest is a problem the page shows, not a package.
function discover(roots) {
  const packages = [];
  const problems = [];
  const seen = new Set();
  const consider = (dir) => {
    if (!fs.existsSync(path.join(dir, MANIFEST))) {
      return false;
    }
    const r = readManifest(dir);
    if (r.error) {
      problems.push({ dir, error: r.error });
    } else if (seen.has(r.manifest.id)) {
      problems.push({ dir, error: `${r.manifest.id}: 같은 id의 다른 플러그인이 이미 있습니다` });
    } else {
      seen.add(r.manifest.id);
      packages.push({ id: r.manifest.id, dir, manifest: r.manifest });
    }
    return true;
  };
  const foldersIn = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(dir, e.name));
    } catch (e) {
      return [];                         // (a folder that is not there: no packages)
    }
  };
  // A collection is a folder that keeps several packages together (one repository of hosts): its sofia-plugins.json names the folder
  // inside it where each package has a folder of its own: { "dir": "hosts" }.
  const collect = (dir) => {
    const file = path.join(dir, COLLECTION);
    if (!fs.existsSync(file)) {
      return false;
    }
    let sub;
    try {
      sub = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')).dir;
    } catch (e) {
      problems.push({ dir, error: `${COLLECTION}을(를) 읽지 못했습니다: ${e.message}` });
      return true;
    }
    if (typeof sub !== 'string' || !LIB_DIR_RE.test(sub)) {
      problems.push({ dir, error: `${COLLECTION}: dir은 폴더 이름이어야 합니다` });
      return true;
    }
    foldersIn(path.join(dir, sub)).forEach(consider);
    return true;
  };
  for (const root of roots) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || consider(root) || collect(root)) {
      continue;
    }
    for (const dir of foldersIn(root)) {
      if (!consider(dir)) {
        collect(dir);
      }
    }
  }
  return { packages, problems };
}

// What the command line says: { plugins: [id] | null, dirs: [folder] }
//   --plugins=a,b       these are the installed ones for this run (--plugins= alone: none); the saved list is not used
//   --plugin-dir=DIR    one more folder to look for packages in (a package under development; repeatable)
function optionsOf(argv) {
  const out = { plugins: null, dirs: [] };
  for (const a of argv) {
    if (a.startsWith('--plugins=')) {
      out.plugins = idsOf(a.slice('--plugins='.length).split(','));
    } else if (a.startsWith('--plugin-dir=') && a.length > '--plugin-dir='.length) {
      out.dirs.push(path.resolve(a.slice('--plugin-dir='.length)));
    }
  }
  return out;
}

// the ids of a list, as ids that can be installed: valid ones, each once, in order
function idsOf(list) {
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    if (typeof id === 'string' && ID_RE.test(id) && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

// The folders the packages are looked for in. A run of the automatic checks looks only where it is told (its own folder of
// test packages, --plugin-dir), so that what is on this PC does not change what the checks see.
function pluginRoots({ testing, sofiaRoot, userData, own = [], extra = [] }) {
  return testing ? [...own, ...extra] : [sofiaRoot, path.join(userData, 'plugins'), ...extra];
}

// ---------------------------------------------------------------- taking a plugin in

// Whether the IDE may take this plugin: throws when not; changes nothing. `taken` is { ids, channels } (sets) of what the
// plugins before it hold; the channels of the core's own are refused by whoever registers them (ipcMain.handle). core: the run core.
function checkPlugin(plugin, taken, core) {
  if (!isMap(plugin)) {
    throw new Error('a plugin is an object');
  }
  if (typeof plugin.id !== 'string' || !ID_RE.test(plugin.id) || taken.ids.has(plugin.id)) {
    throw new Error(`a plugin needs an id of its own: ${plugin.id}`);
  }
  for (const key of ['hostNames', 'ipc', 'templates', 'examples', 'libs']) {
    if (plugin[key] !== undefined && !isMap(plugin[key])) {
      throw new Error(`plugin ${plugin.id}: ${key} must be an object`);
    }
  }
  if (plugin.hosts !== undefined && !Array.isArray(plugin.hosts)) {
    throw new Error(`plugin ${plugin.id}: hosts must be a list`);
  }
  const hostIds = new Set();
  for (const host of plugin.hosts || []) {
    core.checkHost(host);
    if (hostIds.has(host.id)) {
      throw new Error(`plugin ${plugin.id}: the host ${host.id} is given twice`);
    }
    hostIds.add(host.id);
  }
  for (const [channel, handler] of Object.entries(plugin.ipc || {})) {
    if (taken.channels.has(channel) || !CHANNEL_RE.test(channel) || typeof handler !== 'function') {
      throw new Error(`plugin ${plugin.id}: the channel ${channel} is taken, is not a name like owner:action, or has no handler`);
    }
  }
  for (const [name, lib] of Object.entries(plugin.libs || {})) {
    if (!LIB_NAME_RE.test(name) || !isMap(lib) || typeof lib.srcOf !== 'function' || !LIB_DIR_RE.test(String(lib.to))) {
      throw new Error(`plugin ${plugin.id}: the library ${name} needs a name, srcOf() and a folder name (to)`);
    }
  }
  webOf([plugin]);
}

// Takes a plugin that checkPlugin passed: registers its hosts, notes its id and channels
function takePlugin(plugin, taken, core) {
  for (const host of plugin.hosts || []) {
    core.registerHost(host);
  }
  taken.ids.add(plugin.id);
  for (const channel of Object.keys(plugin.ipc || {})) {
    taken.channels.add(channel);
  }
}

// The plugin of a package: its main is loaded and its factory called with ctx. Throws when that fails or the plugin is not the
// package's (another id).
function createPlugin(pkg, ctx) {
  const file = insideRoot(pkg.dir, pkg.manifest.main);
  if (!file) {
    throw new Error('main이 플러그인 폴더 밖을 가리킵니다');
  }
  const mod = require(file);
  const factory = pkg.manifest.export ? mod[pkg.manifest.export] : typeof mod === 'function' ? mod : mod.createPlugin;
  if (typeof factory !== 'function') {
    throw new Error(`${pkg.manifest.main}에서 플러그인을 만드는 함수${pkg.manifest.export ? ` ${pkg.manifest.export}` : ''}를 찾지 못했습니다`);
  }
  const plugin = factory(ctx);
  if (!plugin || plugin.id !== pkg.id) {
    throw new Error(`플러그인의 id(${plugin && plugin.id})가 ${MANIFEST}의 id(${pkg.id})와 다릅니다`);
  }
  return plugin;
}

// Loads the plugins of the installed packages (`wanted`: ids). take(plugin) is what the IDE does with each made plugin (check it,
// open its channels, register its hosts); it throws when the plugin is not taken. → { loaded: Set of ids, failed: Map id -> why }
function loadInstalled({ wanted, packages, builtin, ctx, take }) {
  const loaded = new Set();
  const failed = new Map();
  for (const id of wanted) {
    if (builtin.has(id) || loaded.has(id)) {
      continue;                          // (the product has it already)
    }
    const pkg = packages.find((p) => p.id === id);
    if (!pkg) {
      failed.set(id, '플러그인 폴더를 찾지 못했습니다');
      continue;
    }
    try {
      take(createPlugin(pkg, ctx));
      loaded.add(id);
    } catch (e) {
      failed.set(id, e && e.message ? e.message : String(e));
    }
  }
  return { loaded, failed };
}

// ---------------------------------------------------------------- what the page shows

const RANK = { builtin: 0, installed: 1, removing: 1, adding: 2, error: 3, available: 4 };

// The Host view's list. state of each:
//   builtin     the product has it (not removable)         installed  installed and loaded       available  not installed
//   adding      installed, loaded at the next start         removing   loaded now, gone at the next start
//   error       installed, but it was not loaded (error says why)
// → { entries, problems, restartNeeded }
//   builtin: Set of ids the product's plugins have   loaded: Set of ids of installed plugins loaded now   wanted: ids installed
//   failed: Map id -> why   plugins: the plugin objects taken (for the product's own, which may have no package)
function describe({ packages, problems, builtin, loaded, wanted, failed, plugins }) {
  const want = new Set(wanted);
  const entries = [];
  const listed = new Set();
  for (const pkg of packages) {
    const m = pkg.manifest;
    let state;
    if (builtin.has(pkg.id)) {
      state = 'builtin';
    } else if (loaded.has(pkg.id)) {
      state = want.has(pkg.id) ? 'installed' : 'removing';
    } else if (failed.has(pkg.id)) {
      state = want.has(pkg.id) ? 'error' : 'available';
    } else {
      state = want.has(pkg.id) ? 'adding' : 'available';
    }
    const plugin = plugins.find((p) => p.id === pkg.id);
    const labelOf = (id) => (m.hosts.find((h) => h.id === id) || { label: id }).label;       // (the manifest's name for a host, when it has one)
    entries.push({
      id: pkg.id, name: m.name, version: m.version, description: m.description, dir: pkg.dir, state,
      error: state === 'error' ? failed.get(pkg.id) : '',
      hosts: plugin && plugin.hosts ? plugin.hosts.map((h) => ({ id: h.id, label: labelOf(h.id) })) : m.hosts,
      libs: plugin && plugin.libs ? Object.keys(plugin.libs) : m.libs.map((l) => l.name),
    });
    listed.add(pkg.id);
  }
  for (const plugin of plugins) {          // (a product's own plugin that has no package)
    if (builtin.has(plugin.id) && !listed.has(plugin.id)) {
      entries.push({
        id: plugin.id, name: plugin.id, version: '', description: '이 IDE에 들어 있는 플러그인', dir: '', state: 'builtin', error: '',
        hosts: (plugin.hosts || []).map((h) => ({ id: h.id, label: h.id })), libs: Object.keys(plugin.libs || {}),
      });
      listed.add(plugin.id);
    }
  }
  for (const id of wanted) {                // (installed, but its folder is gone)
    if (!listed.has(id) && !builtin.has(id)) {
      entries.push({ id, name: id, version: '', description: '', dir: '', state: 'error', error: failed.get(id) || '플러그인 폴더를 찾지 못했습니다', hosts: [], libs: [] });
      listed.add(id);
    }
  }
  entries.sort((a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name, 'ko'));
  return { entries, problems, restartNeeded: entries.some((e) => e.state === 'adding' || e.state === 'removing') };
}

// The Lib view's list: the libraries of the plugins taken (state: available, or inproject when the open project has its folder
// in lib/), then those of packages not loaded (needs-plugin: they cannot be used before the plugin is installed).
//   plugins: the plugin objects taken   packages: the packages found   loaded: Set of every plugin id taken   projectDir: the open folder or null
function libsListing({ plugins, packages, loaded, projectDir }) {
  const out = [];
  const names = new Set();
  for (const plugin of plugins) {
    for (const [name, lib] of Object.entries(plugin.libs || {})) {
      if (names.has(name)) {
        continue;
      }
      names.add(name);
      const dest = projectDir ? path.join(projectDir, 'lib', lib.to) : null;
      out.push({
        name, plugin: plugin.id, state: dest && fs.existsSync(dest) ? 'inproject' : 'available',
        detail: `lib/${lib.to}`, use: lib.use || '', description: lib.description || '',
      });
    }
  }
  for (const pkg of packages) {
    if (loaded.has(pkg.id)) {
      continue;
    }
    for (const l of pkg.manifest.libs) {
      if (!names.has(l.name)) {
        names.add(l.name);
        out.push({ name: l.name, plugin: pkg.id, pluginName: pkg.manifest.name, state: 'needs-plugin', detail: '', use: '', description: l.description });
      }
    }
  }
  return out;
}

module.exports = {
  MANIFEST, ID_RE, readManifest, discover, optionsOf, idsOf, pluginRoots, checkPlugin, takePlugin, createPlugin, loadInstalled, describe, libsListing,
};
