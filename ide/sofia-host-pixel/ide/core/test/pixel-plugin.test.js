'use strict';
// The pixel plugin of the main process (app/pixel-plugin.js): what it gives to the profile in main.js,
// and that the page asks for every channel it has through the core's preload, which names none of them (plugin.invoke).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPixelPlugin, gameProjectFiles } = require('../../app/pixel-plugin.js');
const core = require('../hosts/pixel.js').registerPixel(require('./_sofia.js').fromCore('core/runcore.js'));   // (the run core knows pixel only when it is registered)

const APP = path.resolve(__dirname, '..', '..', 'app');
const CORE_APP = path.join(require('./_sofia.js').CORE_ROOT, 'app');
const SOFIA = require('./_sofia.js').SOFIA;

function plugin(overrides = {}) {
  return createPixelPlugin(Object.assign({
    core,
    app: { getPath: () => path.join(os.tmpdir(), 'sofia-pixel-plugin-test') },
    dialog: {},
    sofiaRoot: SOFIA,
    bundled: () => SOFIA,
    window: () => null,
    settings: () => ({}),
    folder: () => null,
    testing: () => true,
    startRun: async () => ({ error: 'none' }),
  }, overrides));
}

test('the plugin: its host, runner name, kinds and channels', () => {
  const p = plugin();
  assert.strictEqual(p.id, 'pixel');
  assert.strictEqual(p.hosts[0].id, 'pixel');
  assert.deepStrictEqual(p.hostNames, { pixel: 'pixel 호스트' });
  assert.deepStrictEqual(Object.keys(p.templates), ['pixel']);
  assert.deepStrictEqual(Object.keys(p.examples), ['pixel']);
  assert.deepStrictEqual(Object.keys(p.libs), ['pixel.ui']);
  assert.deepStrictEqual(Object.keys(p.ipc).sort(), [
    'comp:import', 'comp:pick', 'comp:preview', 'dot:draftClear', 'dot:draftSave', 'dot:open', 'dot:openDraft', 'dot:save',
    'dot:stat', 'editor:pixelApi', 'fs:readAudio', 'shape:preview',
  ]);
  for (const f of Object.values(p.ipc)) {
    assert.strictEqual(typeof f, 'function');
  }
});

test('the page asks for every channel of the plugin through plugin.invoke, and the core preload names none of them', () => {
  const p = plugin();
  const preload = fs.readFileSync(path.join(CORE_APP, 'preload.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(APP, 'pixel-renderer.js'), 'utf8');
  for (const channel of Object.keys(p.ipc)) {
    assert.ok(renderer.includes(`ask('${channel}')`), `pixel-renderer.js never asks for ${channel}`);
    assert.ok(!preload.includes(channel), `the core preload names the plugin channel ${channel}`);
  }
});

test('the Game project: config.sf then main.sf, with the name in them', () => {
  const files = gameProjectFiles('내 게임', "it\\'s");
  assert.deepStrictEqual(files.map((f) => f[0]), ['config.sf', 'main.sf']);
  assert.ok(files[0][1].startsWith("const HOST = 'pixel'\n"));
  assert.ok(files[0][1].includes("const TITLE = 'it\\'s'\n"));
  assert.ok(files[1][1].startsWith('-- 내 게임\nimport pixel as px\n'));
  assert.strictEqual(core.hostOf('.', files[1][1]), 'pixel');
});

test('the plugin: the examples, the library and the documents of the AI are those of the layout', () => {
  const p = plugin();
  const lay = core.resolveLayout(SOFIA);
  assert.strictEqual(p.examples.pixel(), lay.pixelExamples);
  assert.strictEqual(p.libs['pixel.ui'].srcOf(), lay.pixelUiLib);
  assert.deepStrictEqual(p.aiDocs(SOFIA), [lay.pixelSpec, lay.pixelGuide]);
  assert.deepStrictEqual(p.aiExamples(SOFIA), [{ label: 'Pixel 예제', dir: lay.pixelExamples }]);
});

test('the system prompt of the AI names the core documents, and the plugin documents when it gives them', () => {
  const ai = require('./_sofia.js').fromCore('app/ai.js');
  const lay = core.resolveLayout(SOFIA);
  const p = plugin();
  const plain = ai.systemPrompt('X:\\proj', SOFIA);
  const full = ai.systemPrompt('X:\\proj', SOFIA, { docs: p.aiDocs(SOFIA), examples: p.aiExamples(SOFIA) });
  assert.ok(plain.includes(path.join(lay.coreDocsRoot, '언어명세.md')));
  assert.ok(plain.includes(`Sofia 예제: ${lay.sofiaEx}`));
  assert.ok(!plain.includes('Pixel 예제') && !plain.includes('pixel모듈-명세'), 'the core alone does not know pixel');
  assert.ok(full.includes(`Pixel 예제: ${lay.pixelExamples}`));
  assert.ok(full.includes(lay.pixelSpec));
  assert.ok(full.includes(lay.pixelGuide));
});
