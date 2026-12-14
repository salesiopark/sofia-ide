'use strict';
// The core's preload (app/preload.js): what the page may ask of the main process. It has no method of a plugin; a plugin's channels
// pass only when the window was opened with them (--sofia-plugin-ipc, which main gives from the plugins), and plugin.invoke refuses the rest.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const APP = path.resolve(__dirname, '..', '..', 'app');

// preload.js run with a stand-in for electron: what it gives the page, for a window whose command line lists some channels
function loadPreload(argv) {
  const Module = require('module');
  const exposed = {};
  const calls = [];
  const fake = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: { invoke: (...a) => { calls.push(a); return Promise.resolve('ok'); }, send() {}, on() {} },
  };
  const realLoad = Module._load;
  const realArgv = process.argv;
  Module._load = function (request, ...rest) {
    return request === 'electron' ? fake : realLoad.call(this, request, ...rest);
  };
  process.argv = realArgv.concat(argv);
  try {
    delete require.cache[path.join(APP, 'preload.js')];
    require(path.join(APP, 'preload.js'));
  } finally {
    Module._load = realLoad;
    process.argv = realArgv;
    delete require.cache[path.join(APP, 'preload.js')];
  }
  return { sofia: exposed.sofia, calls };
}

test('the preload lets through only the plugin channels the window was opened with, and has no pixel method of its own', async () => {
  const { sofia, calls } = loadPreload(['--sofia-plugin-ipc=dot:open,dot:save']);
  for (const name of ['dotOpen', 'dotSave', 'pixelApi', 'readAudio', 'shapePreview', 'compPick']) {
    assert.strictEqual(sofia[name], undefined, `the core preload has ${name}`);
  }
  assert.strictEqual(typeof sofia.readImage, 'function', 'the picture of a Markdown file is the core\'s');
  assert.deepStrictEqual(sofia.plugin.channels, ['dot:open', 'dot:save']);
  assert.strictEqual(await sofia.plugin.invoke('dot:open', 'a.png'), 'ok');
  assert.deepStrictEqual(calls, [['dot:open', 'a.png']]);
  await assert.rejects(() => sofia.plugin.invoke('fs:write', 'x', 'y'), /not open/);
  await assert.rejects(() => sofia.plugin.invoke('dot:stat', 'a.png'), /not open/);
  assert.strictEqual(calls.length, 1, 'a channel that is not listed never reaches the main process');
  const none = loadPreload([]).sofia;
  assert.deepStrictEqual(none.plugin.channels, []);
  await assert.rejects(() => none.plugin.invoke('dot:open', 'a.png'), /not open/);
});
