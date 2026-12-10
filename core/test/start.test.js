'use strict';
// app/start.js: how an IDE starts. A product calls startIde(profile) first thing; a profile that is not well formed is refused before
// anything is loaded, the IDE's code (ide-main.js) asks for the profile and refuses to run without one, and it starts once.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const path = require('path');

const START = path.resolve(__dirname, '..', '..', 'app', 'start.js');

// each case in a process of its own: start.js keeps the profile in the module, and a good profile would load ide-main.js (Electron's)
function inChild(body) {
  const code = `const { startIde, getProfile } = require(${JSON.stringify(START)});\n${body}`;
  const r = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

test('startIde: a profile that is not { id, plugins: [functions], selftest?: file } is refused before anything loads', () => {
  const bad = ['null', '{}', "{ id: 'Pixel', plugins: [] }", "{ id: 'x' }", "{ id: 'x', plugins: {} }", "{ id: 'x', plugins: ['a'] }",
    "{ id: 'x', plugins: [], selftest: 3 }", "{ id: '', plugins: [] }"];
  const r = inChild(`const bad = [${bad.join(', ')}];\n`
    + "const out = bad.map((p) => { try { startIde(p); return 'started'; } catch (e) { return String(e.message).slice(0, 12); } });\n"
    + 'console.log(JSON.stringify(out));');
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(JSON.parse(r.out), bad.map(() => 'startIde: a '));
});

test('getProfile: the IDE\'s code cannot run before a product has started it', () => {
  const r = inChild("try { getProfile(); console.log('gave one'); } catch (e) { console.log(/startIde/.test(e.message) ? 'refused' : e.message); }");
  assert.strictEqual(r.out, 'refused');
  const direct = cp.spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(path.dirname(START), 'ide-main.js'))})`], { encoding: 'utf8' });
  assert.notStrictEqual(direct.status, 0, 'ide-main.js ran without a profile');
});
