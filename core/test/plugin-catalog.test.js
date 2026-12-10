'use strict';
// How the IDE finds, checks and loads plugin packages (app/plugin-catalog.js): the manifest, the folders searched, what a plugin
// that is not taken leaves behind (nothing), and the lists the Host and Lib views show.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../runcore.js');
const cat = require('../../app/plugin-catalog.js');

const FIXTURES = path.join(__dirname, 'fixtures', 'plugins');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia catalog '));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// a package folder under tmp: files = { name: text }
function make(name, manifest, files = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sofia-plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
const GOOD = { id: 'good', name: 'Good', main: 'good.js' };
const host = (id, extra = {}) => Object.assign({
  id, toolCandidates: [[`${id}-tool`, 'run.py']], importRe: new RegExp(`^import\\s+${id}\\b`), confRe: /NEVER_X/, missingRe: /NEVER_Y/,
}, extra);

test('readManifest: a good manifest is read with its defaults; each fault is named', () => {
  const ok = cat.readManifest(make('m-ok', GOOD, { 'good.js': '' }));
  assert.deepStrictEqual(ok.manifest, { id: 'good', name: 'Good', version: '', description: '', main: 'good.js', export: '', hosts: [], libs: [] });
  const withLists = cat.readManifest(make('m-lists', { ...GOOD, hosts: [{ id: 'h1' }], libs: [{ name: 'a.b', description: 'd' }] }, { 'good.js': '' }));
  assert.deepStrictEqual(withLists.manifest.hosts, [{ id: 'h1', label: 'h1' }]);
  assert.deepStrictEqual(withLists.manifest.libs, [{ name: 'a.b', description: 'd' }]);
  const bad = (manifest, why, files = { 'good.js': '' }) => {
    const r = cat.readManifest(make(`m-${why.replace(/\W+/g, '-')}`, manifest, files));
    assert.ok(r.error && !r.manifest, `${why}: expected an error, got ${JSON.stringify(r)}`);
    return r.error;
  };
  bad('{ not json', 'broken json');
  bad('[1]', 'not an object');
  bad({ ...GOOD, id: 'Bad Id' }, 'bad id');
  bad({ ...GOOD, id: undefined }, 'no id');
  bad({ ...GOOD, name: '' }, 'no name');
  bad({ ...GOOD, version: 3 }, 'version not text');
  bad({ ...GOOD, main: '../out.js' }, 'main leaves', { 'good.js': '' });
  bad({ ...GOOD, main: path.join(tmp, 'm-ok', 'good.js') }, 'main absolute');
  bad({ ...GOOD, main: 'good.txt' }, 'main not js', { 'good.txt': '' });
  bad({ ...GOOD, main: 'missing.js' }, 'main missing', {});
  bad({ ...GOOD, export: 'a b' }, 'export not a name');
  bad({ ...GOOD, hosts: [{ id: 'Bad' }] }, 'host id');
  bad({ ...GOOD, hosts: 'x' }, 'hosts not a list');
  bad({ ...GOOD, libs: [{ name: '1x' }] }, 'lib name');
  bad({ ...GOOD, libs: Array.from({ length: 33 }, (_, i) => ({ name: `l${i}` })) }, 'too many libs');
  assert.ok(cat.readManifest(path.join(tmp, 'nowhere')).error, 'a folder without a manifest is an error of readManifest');
});

test('readManifest: a manifest with a BOM is read', () => {
  const dir = make('m-bom', '﻿' + JSON.stringify(GOOD), { 'good.js': '' });
  assert.strictEqual(cat.readManifest(dir).manifest.id, 'good');
});

test('discover: packages in the folders searched; a bad manifest is a problem, a second id is refused, other folders are ignored', () => {
  const root = path.join(tmp, 'sofia-root');
  fs.mkdirSync(path.join(root, 'plain-folder'), { recursive: true });
  fs.mkdirSync(path.join(root, '.hidden'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(root, '.hidden', 'sofia-plugin.json'), JSON.stringify({ ...GOOD, id: 'hidden' }));
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'sofia-plugin.json'), JSON.stringify({ ...GOOD, id: 'nm' }));
  for (const [dir, manifest] of [['one', { ...GOOD, id: 'one', main: 'a.js' }], ['two', { ...GOOD, id: 'two', main: 'a.js' }],
    ['dupe', { ...GOOD, id: 'one', main: 'a.js' }], ['broken-manifest', '{ nope']]) {
    const d = path.join(root, dir);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'sofia-plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    fs.writeFileSync(path.join(d, 'a.js'), '');
  }
  const self = make('single-package', { ...GOOD, id: 'self', main: 'a.js' }, { 'a.js': '' });
  const r = cat.discover([root, self, path.join(tmp, 'not-there'), 'relative/dir', 7]);
  assert.deepStrictEqual(r.packages.map((p) => p.id).sort(), ['one', 'self', 'two']);
  assert.strictEqual(r.packages.filter((p) => p.id === 'one').length, 1, 'the id one is the id of one package');
  assert.strictEqual(r.problems.length, 2, JSON.stringify(r.problems));
  assert.ok(r.problems.some((p) => p.dir === path.join(root, 'broken-manifest')));
  assert.ok(r.problems.some((p) => /같은 id/.test(p.error)));
});

test('discover: a collection (sofia-plugins.json) holds a package in each folder of its dir; it is found as a root and beside others', () => {
  const coll = path.join(tmp, 'host-repo');
  const pkg = (id) => make(`host-repo/hosts/${id}`, { ...GOOD, id, main: 'a.js' }, { 'a.js': '' });
  pkg('alpha');
  pkg('beta');
  fs.mkdirSync(path.join(coll, 'hosts', 'no-manifest'), { recursive: true });
  fs.mkdirSync(path.join(coll, 'other', 'gamma'), { recursive: true });                           // (not in dir: not looked at)
  fs.writeFileSync(path.join(coll, 'other', 'gamma', 'sofia-plugin.json'), JSON.stringify({ ...GOOD, id: 'gamma', main: 'a.js' }));
  fs.writeFileSync(path.join(coll, 'sofia-plugins.json'), JSON.stringify({ dir: 'hosts' }));

  const asRoot = cat.discover([coll]);
  assert.deepStrictEqual(asRoot.packages.map((p) => p.id).sort(), ['alpha', 'beta']);
  assert.deepStrictEqual(asRoot.problems, []);
  assert.strictEqual(asRoot.packages.find((p) => p.id === 'alpha').dir, path.join(coll, 'hosts', 'alpha'));

  // the Sofia folder holds it beside the IDE folders: the folders of a root are looked at one by one
  const around = path.join(tmp, 'around');
  fs.mkdirSync(around, { recursive: true });
  fs.cpSync(coll, path.join(around, 'host-repo'), { recursive: true });
  make('around/solo', { ...GOOD, id: 'solo', main: 'a.js' }, { 'a.js': '' });
  assert.deepStrictEqual(cat.discover([around]).packages.map((p) => p.id).sort(), ['alpha', 'beta', 'solo']);

  // a collection that cannot be read is a problem of its own, and holds no package
  for (const [name, text] of [['bad-json', '{ no'], ['bad-dir-up', JSON.stringify({ dir: '../x' })], ['bad-dir-type', JSON.stringify({ dir: 3 })]]) {
    const d = path.join(tmp, name);
    fs.mkdirSync(path.join(d, 'hosts', 'p'), { recursive: true });
    fs.writeFileSync(path.join(d, 'hosts', 'p', 'sofia-plugin.json'), JSON.stringify({ ...GOOD, id: 'p-' + name, main: 'a.js' }));
    fs.writeFileSync(path.join(d, 'sofia-plugins.json'), text);
    const r = cat.discover([d]);
    assert.deepStrictEqual(r.packages, [], name);
    assert.strictEqual(r.problems.length, 1, `${name}: ${JSON.stringify(r.problems)}`);
    assert.strictEqual(r.problems[0].dir, d);
  }
});

test('the command line: --plugins=, --plugin-dir=; the folders searched; the ids that can be installed', () => {
  assert.deepStrictEqual(cat.optionsOf(['--selftest']), { plugins: null, dirs: [] });
  assert.deepStrictEqual(cat.optionsOf(['--plugins=a,b,a,Bad Id,', '--plugin-dir=' + tmp]), { plugins: ['a', 'b'], dirs: [path.resolve(tmp)] });
  assert.deepStrictEqual(cat.optionsOf(['--plugins=']), { plugins: [], dirs: [] });
  assert.deepStrictEqual(cat.optionsOf(['--plugin-dir=']), { plugins: null, dirs: [] });
  assert.deepStrictEqual(cat.idsOf(['x', 7, 'x', 'Y', 'ok-1', null]), ['x', 'ok-1']);
  assert.deepStrictEqual(cat.idsOf('x'), []);
  const base = { sofiaRoot: path.join(tmp, 'S'), userData: path.join(tmp, 'U'), own: [path.join(tmp, 'own')], extra: [path.join(tmp, 'extra')] };
  assert.deepStrictEqual(cat.pluginRoots({ ...base, testing: false }), [path.join(tmp, 'S'), path.join(tmp, 'U', 'plugins'), path.join(tmp, 'extra')]);
  assert.deepStrictEqual(cat.pluginRoots({ ...base, testing: true }), [path.join(tmp, 'own'), path.join(tmp, 'extra')], 'a checks run sees only what it is told');
});

test('checkPlugin: what a plugin may be; a fault changes nothing, so a plugin that fails leaves no host behind', () => {
  const taken = () => ({ ids: new Set(['p0']), channels: new Set(['a:b']) });
  const refused = (plugin, re, t = taken()) => assert.throws(() => cat.checkPlugin(plugin, t, core), re);
  refused(null, /object/);
  refused({}, /id of its own/);
  refused({ id: 'Bad' }, /id of its own/);
  refused({ id: 'p0' }, /id of its own/);
  refused({ id: 'p1', hosts: 'x' }, /hosts must be a list/);
  refused({ id: 'p1', ipc: [] }, /ipc must be an object/);
  refused({ id: 'p1', ipc: { 'a:b': () => {} } }, /channel a:b is taken/);
  refused({ id: 'p1', ipc: { 'no-colon': () => {} } }, /not a name like owner:action/);
  refused({ id: 'p1', ipc: { 'x:y': 'nope' } }, /no handler/);
  refused({ id: 'p1', libs: { 'a.b': { srcOf: () => '', to: '../up' } } }, /needs a name, srcOf/);
  refused({ id: 'p1', libs: { 'a.b': { to: 'x' } } }, /needs a name, srcOf/);
  refused({ id: 'p1', web: { root: 'relative', scripts: [] } }, /absolute/);
  refused({ id: 'p1', hosts: [host('ast')] }, /needs its own id/);
  assert.doesNotThrow(() => cat.checkPlugin({ id: 'p1', hosts: [host('okhost')], ipc: { 'x:y': () => {} }, libs: { 'a.b': { srcOf: () => '', to: 'x' } } }, taken(), core));

  // a second host that is bad: the first one must not stay registered
  const before = Object.keys(core.HOSTS);
  refused({ id: 'p2', hosts: [host('firsthost'), host('firsthost')] }, /given twice/);
  refused({ id: 'p2', hosts: [host('secondhost'), { id: 'badhost' }] }, /toolCandidates/);
  assert.deepStrictEqual(Object.keys(core.HOSTS), before, 'a rejected plugin registered a host');
  assert.ok(!('secondhost' in core.HOSTS));
});

test('takePlugin: the hosts are registered, the id and the channels are noted; a host of another plugin under the same id is refused', () => {
  const t = { ids: new Set(), channels: new Set() };
  const p = { id: 'tk1', hosts: [host('tkhost')], ipc: { 'tk:one': () => 1, 'tk:two': () => 2 } };
  cat.checkPlugin(p, t, core);
  cat.takePlugin(p, t, core);
  assert.ok(core.HOSTS.tkhost === p.hosts[0]);
  assert.deepStrictEqual([...t.ids], ['tk1']);
  assert.deepStrictEqual([...t.channels].sort(), ['tk:one', 'tk:two']);
  assert.throws(() => cat.checkPlugin({ id: 'tk2', hosts: [host('tkhost')] }, t, core), /taken by another host/);
  assert.throws(() => cat.checkPlugin({ id: 'tk3', ipc: { 'tk:one': () => 3 } }, t, core), /taken/);
});

test('createPlugin: the factory is found by export, else createPlugin or the exports; the plugin must be the package\'s', () => {
  const pkgOf = (name, manifest, files) => {
    const dir = make(name, manifest, files);
    return { id: manifest.id, dir, manifest: cat.readManifest(dir).manifest };
  };
  const ctx = { tag: 'ctx' };
  const named = pkgOf('c-named', { id: 'named', name: 'N', main: 'm.js', export: 'build' }, { 'm.js': "exports.build = (ctx) => ({ id: 'named', got: ctx.tag });" });
  assert.strictEqual(cat.createPlugin(named, ctx).got, 'ctx');
  const dflt = pkgOf('c-default', { id: 'dflt', name: 'D', main: 'm.js' }, { 'm.js': "exports.createPlugin = () => ({ id: 'dflt' });" });
  assert.strictEqual(cat.createPlugin(dflt, ctx).id, 'dflt');
  const direct = pkgOf('c-direct', { id: 'direct', name: 'D', main: 'm.js' }, { 'm.js': "module.exports = () => ({ id: 'direct' });" });
  assert.strictEqual(cat.createPlugin(direct, ctx).id, 'direct');
  const noFactory = pkgOf('c-none', { id: 'nofac', name: 'D', main: 'm.js' }, { 'm.js': 'module.exports = {};' });
  assert.throws(() => cat.createPlugin(noFactory, ctx), /찾지 못했습니다/);
  const wrongId = pkgOf('c-wrong', { id: 'wrong', name: 'D', main: 'm.js' }, { 'm.js': "module.exports = () => ({ id: 'other' });" });
  assert.throws(() => cat.createPlugin(wrongId, ctx), /id/);
  const throwing = pkgOf('c-throw', { id: 'throws', name: 'D', main: 'm.js' }, { 'm.js': "throw new Error('boom');" });
  assert.throws(() => cat.createPlugin(throwing, ctx), /boom/);
  // the manifest may be changed after it was listed: main is checked again
  assert.throws(() => cat.createPlugin({ id: 'x', dir: path.join(tmp, 'c-named'), manifest: { ...named.manifest, main: '../c-default/m.js' } }, ctx), /밖/);
});

test('loadInstalled: one package that fails does not stop the others; a missing folder and a broken plugin are noted with their reasons', () => {
  const found = cat.discover([FIXTURES]);
  assert.deepStrictEqual(found.problems, []);
  assert.deepStrictEqual(found.packages.map((p) => p.id).sort(), ['broken', 'demo', 'extra']);
  const taken = { ids: new Set(['product']), channels: new Set() };
  const took = [];
  const r = cat.loadInstalled({
    wanted: ['demo', 'broken', 'gone', 'product', 'demo'],
    packages: found.packages,
    builtin: new Set(['product']),
    ctx: {},
    take: (plugin) => {
      cat.checkPlugin(plugin, taken, core);
      cat.takePlugin(plugin, taken, core);
      took.push(plugin);
    },
  });
  assert.deepStrictEqual([...r.loaded], ['demo']);
  assert.deepStrictEqual([...r.failed.keys()].sort(), ['broken', 'gone']);
  assert.match(r.failed.get('broken'), /고장 난 플러그인/);
  assert.match(r.failed.get('gone'), /폴더를 찾지 못했습니다/);
  assert.deepStrictEqual(took.map((p) => p.id), ['demo']);
  assert.strictEqual(core.hostOf(tmp, 'import demo\nprint(1)\n'), 'demo', 'the run core of this process sees the host the loaded plugin has');
  // a plugin that is made but not taken (take throws) is a failure too
  const r2 = cat.loadInstalled({ wanted: ['extra'], packages: found.packages, builtin: new Set(), ctx: {}, take: () => { throw new Error('채널이 겹칩니다'); } });
  assert.match(r2.failed.get('extra'), /채널이 겹칩니다/);
});

test('describe: the state of each package, and whether a restart is needed', () => {
  const found = cat.discover([FIXTURES]);
  const demoPlugin = { id: 'demo', hosts: [{ id: 'demo' }], libs: { 'demo.kit': { to: 'demokit', srcOf: () => '' } } };
  const product = { id: 'product', hosts: [{ id: 'prod' }], libs: { 'prod.lib': { to: 'p', srcOf: () => '' } } };
  const stateOf = (r, id) => r.entries.find((e) => e.id === id).state;
  const base = { packages: found.packages, problems: [], builtin: new Set(['product']), plugins: [product, demoPlugin] };

  // demo is loaded and installed; broken failed to load and is installed; extra is not installed
  let r = cat.describe({ ...base, loaded: new Set(['demo']), wanted: ['demo', 'broken'], failed: new Map([['broken', '고장']]) });
  assert.deepStrictEqual(r.entries.map((e) => `${e.id}:${e.state}`), ['product:builtin', 'demo:installed', 'broken:error', 'extra:available']);
  assert.strictEqual(r.restartNeeded, false);
  assert.strictEqual(r.entries.find((e) => e.id === 'broken').error, '고장');
  assert.deepStrictEqual(r.entries.find((e) => e.id === 'demo').hosts, [{ id: 'demo', label: 'Demo 실행기' }], 'a host of a loaded plugin keeps the name its manifest gives');
  assert.deepStrictEqual(r.entries.find((e) => e.id === 'product').hosts, [{ id: 'prod', label: 'prod' }], 'a host with no manifest name is named by its id');
  assert.deepStrictEqual(r.entries.find((e) => e.id === 'extra').libs, ['extra.tools'], 'a package not loaded lists what its manifest says');
  assert.deepStrictEqual(r.entries.find((e) => e.id === 'product').libs, ['prod.lib'], 'a product plugin with no package is listed too');

  // the user installs extra and removes demo: a restart is needed
  r = cat.describe({ ...base, loaded: new Set(['demo']), wanted: ['extra', 'broken'], failed: new Map([['broken', '고장']]) });
  assert.strictEqual(stateOf(r, 'extra'), 'adding');
  assert.strictEqual(stateOf(r, 'demo'), 'removing');
  assert.strictEqual(r.restartNeeded, true);

  // the broken one is removed: nothing to unload, so it is just available and needs no restart
  r = cat.describe({ ...base, loaded: new Set(['demo']), wanted: ['demo'], failed: new Map([['broken', '고장']]) });
  assert.strictEqual(stateOf(r, 'broken'), 'available');
  assert.strictEqual(r.restartNeeded, false);

  // installed, but its folder is gone: an error entry that can be removed
  r = cat.describe({ ...base, loaded: new Set(), wanted: ['vanished'], failed: new Map([['vanished', '플러그인 폴더를 찾지 못했습니다']]) });
  assert.deepStrictEqual(r.entries.filter((e) => e.id === 'vanished').map((e) => e.state), ['error']);
  assert.ok(r.entries.every((e) => e.id !== 'demo' || e.state === 'available'));
  assert.ok(Array.isArray(r.problems));
});

test('libsListing: the libraries of the plugins taken, marked when the project has them; those of packages not loaded wait for their plugin', () => {
  const found = cat.discover([FIXTURES]);
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(project, 'lib', 'demokit'), { recursive: true });
  const demoPlugin = { id: 'demo', libs: { 'demo.kit': { to: 'demokit', use: 'import lib.demokit as kit', srcOf: () => '', description: 'D' } } };
  const second = { id: 'second', libs: { 'second.lib': { to: 'sl', srcOf: () => '' }, 'demo.kit': { to: 'x', srcOf: () => '' } } };
  const list = cat.libsListing({ plugins: [demoPlugin, second], packages: found.packages, loaded: new Set(['demo', 'second']), projectDir: project });
  assert.deepStrictEqual(list.map((l) => `${l.name}:${l.state}`), ['demo.kit:inproject', 'second.lib:available', 'extra.tools:needs-plugin']);
  const [kit, , extra] = list;
  assert.strictEqual(kit.detail, 'lib/demokit');
  assert.strictEqual(kit.use, 'import lib.demokit as kit');
  assert.strictEqual(extra.pluginName, 'Extra 플러그인');
  assert.strictEqual(extra.plugin, 'extra');
  const noProject = cat.libsListing({ plugins: [demoPlugin], packages: [], loaded: new Set(['demo']), projectDir: null });
  assert.deepStrictEqual(noProject.map((l) => l.state), ['available']);
});
