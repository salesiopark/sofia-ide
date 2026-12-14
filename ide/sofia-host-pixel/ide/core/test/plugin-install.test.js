'use strict';
// The pixel host is a plugin package (sofia-plugin.json): the core IDE finds it, and when the user installs it, loads it through
// plugin-catalog.js. The plugin it makes this way must be the one the IDE's checks run with (ide/tools/selftest.js): the same run core (one module,
// not a copy under another spelling of its path), so that the host the plugin brings is the host the core runs.
// This file does NOT register the pixel host itself (registerPixel): the catalog does, as the core IDE does at its start.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HOST_ROOT, SOFIA, fromCore } = require('./_sofia.js');
const core = fromCore('core/runcore.js');
const cat = fromCore('app/plugin-catalog.js');

// what ide-main.js lends to a plugin (the core of the IDE is its `core`)
const ctxOf = (over = {}) => Object.assign({
  core, app: { getPath: () => os.tmpdir() }, dialog: {}, sofiaRoot: SOFIA, bundled: () => SOFIA, window: () => null,
  settings: () => ({}), folder: () => null, testing: () => true, startRun: async () => ({ error: 'not in this test' }),
}, over);

test('sofia-ide finds the pixel host as a plugin package, as itself and in the Sofia workspace folder, with what its manifest says', () => {
  for (const root of [HOST_ROOT, SOFIA]) {
    const found = cat.discover([root]);
    assert.deepStrictEqual(found.problems.filter((p) => p.dir === HOST_ROOT), [], 'the manifest of the pixel host has a fault');
    const pkg = found.packages.find((p) => p.id === 'pixel');
    assert.ok(pkg, `no pixel package in ${found.packages.map((p) => p.id)} (looked in ${root})`);
    assert.strictEqual(pkg.dir, HOST_ROOT);
    assert.strictEqual(pkg.manifest.main, 'ide/app/pixel-plugin.js');
    assert.deepStrictEqual(pkg.manifest.hosts.map((h) => h.id), ['pixel']);
    assert.deepStrictEqual(pkg.manifest.libs.map((l) => l.name), ['pixel.ui']);
  }
  // the Sofia folder holds sofia-host-pixel beside the IDE folder: no duplicate from another folder wins over HOST_ROOT
  assert.ok(cat.discover([SOFIA]).packages.some((p) => p.id === 'pixel' && p.dir === HOST_ROOT));
});

test('loaded through the catalog, the plugin\'s host is the one the run core of this IDE runs, and its parts are there', () => {
  const found = cat.discover([HOST_ROOT]);
  const taken = { ids: new Set(), channels: new Set() };
  let plugin = null;
  const r = cat.loadInstalled({
    wanted: ['pixel'], packages: found.packages, builtin: new Set(), ctx: ctxOf(),
    take: (p) => {
      cat.checkPlugin(p, taken, core);
      cat.takePlugin(p, taken, core);
      plugin = p;
    },
  });
  assert.deepStrictEqual([...r.failed], [], 'the pixel plugin was not loaded');
  assert.ok(plugin && plugin.id === 'pixel');

  // one run core: the plugin is given it (ctx.core) and asks for no copy of its own
  const cores = Object.keys(require.cache).filter((k) => /[\\/]core[\\/]runcore\.js$/.test(k));
  assert.strictEqual(cores.length, 1, `the run core is loaded ${cores.length} times: ${cores.join(' | ')}`);
  assert.strictEqual(core.hostOf(os.tmpdir(), "import pixel as px\nprint('x')\n"), 'pixel', 'the host the plugin brought is not known to this run core');
  assert.strictEqual(core.chooseRunner('ast', os.tmpdir(), 'import pixel\n'), 'pixel');
  const lay = core.resolveLayout(SOFIA);
  for (const key of ['pixelExamples', 'pixelUiLib', 'pixelSpec']) {
    assert.ok(lay[key] && fs.existsSync(lay[key]), `${key} is not in the layout: ${lay[key]}`);
  }
  assert.strictEqual(lay.pixelRoot, HOST_ROOT, 'the files of the host are those of the folder it lies in');
  // its tool is found where the host lies, whatever the program's folder holds
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-pixel-install-'));
  try {
    assert.strictEqual(core.findTool(elsewhere, core.TOOLS.pixel, '', null), path.join(HOST_ROOT, 'pixel.py'));
  } finally {
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
  // what the plugin gives is found through that core
  assert.strictEqual(plugin.examples.pixel(), lay.pixelExamples);
  assert.strictEqual(plugin.libs['pixel.ui'].srcOf(), lay.pixelUiLib);
  assert.ok(plugin.libs['pixel.ui'].description);
  assert.ok(fs.existsSync(path.join(plugin.web.root, plugin.web.scripts[0])), 'a page script of the plugin is not where web.root says');
  assert.ok(taken.channels.has('dot:open') && taken.channels.has('editor:pixelApi'), `the channels: ${[...taken.channels]}`);
  assert.strictEqual(typeof plugin.ipc['fs:readAudio'], 'function');
});

test('the manifest and the plugin say the same: the plugin\'s hosts and libraries are the manifest\'s; it needs the core it is given', () => {
  const pkg = cat.discover([HOST_ROOT]).packages.find((p) => p.id === 'pixel');
  const create = require('../../app/pixel-plugin.js').createPixelPlugin;
  const plugin = create(ctxOf({ startRun: async () => ({}) }));
  assert.deepStrictEqual(plugin.hosts.map((h) => h.id), pkg.manifest.hosts.map((h) => h.id));
  assert.deepStrictEqual(Object.keys(plugin.libs), pkg.manifest.libs.map((l) => l.name));
  assert.strictEqual(plugin.id, pkg.manifest.id);
  assert.throws(() => create(ctxOf({ core: undefined })), /ctx\.core/, 'a plugin made with no core refuses at once, not at its first use');
});
