'use strict';
// The page parts the pixel plugin brings (app/pixel-plugin.js web): the files exist, load in an order that works, and the core's
// index.html (sofia-ide) has the marks they are put into. The rules of the guard itself are the core's (sofia-ide/core/test/plugin-web.test.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const W = require('./_sofia.js').fromCore('app/plugin-web.js');
const { createPixelPlugin } = require('../../app/pixel-plugin.js');

const ROOT = path.resolve(__dirname, '..', '..', 'app');
const CORE_APP = path.join(require('./_sofia.js').CORE_ROOT, 'app');

test('the pixel plugin lists page parts that exist, and index.html has the marks for them', () => {
  const p = createPixelPlugin({ core: require('./_sofia.js').fromCore('core/runcore.js'), app: {}, dialog: {}, sofiaRoot: ROOT, bundled: () => ROOT, window: () => null, settings: () => ({}),
    folder: () => null, testing: () => true, startRun: async () => ({}) });
  const [web] = W.webOf([p]);
  assert.strictEqual(web.id, 'pixel');
  for (const f of [...web.scripts, ...web.styles]) {
    assert.ok(fs.existsSync(path.join(web.root, f)), `${f} is not in ${web.root}`);
    assert.ok(W.pluginFile([web], `plugin/pixel/${f}`));
  }
  assert.strictEqual(web.scripts[web.scripts.length - 1], 'pixel-renderer.js', 'the plugin of the page loads after the editors it uses');
  const html = fs.readFileSync(path.join(CORE_APP, 'index.html'), 'utf8');
  assert.ok(html.includes(W.STYLES_MARK) && html.includes(W.SCRIPTS_MARK));
  const page = W.pageHtml(html, [web]);
  assert.ok(page.indexOf('plugin/pixel/pixel-renderer.js') < page.indexOf('src="renderer.js"'), 'plugins load before renderer.js');
  assert.ok(page.indexOf('src="ide-api.js"') < page.indexOf('plugin/pixel/shape-core.js'), 'ide-api.js loads before the plugins');
});
