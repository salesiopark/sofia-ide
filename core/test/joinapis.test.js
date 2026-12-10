'use strict';
// SofiaComplete.joinApis: the standard library and the modules of hosts.
const test = require('node:test');
const assert = require('node:assert');
const SC = require('../../app/sofia-complete.js');

const STD = {
  modules: { math: { functions: {}, constants: {}, classes: {}, preloaded: true } },
  colon: { s: {} }, basic: { print: {} }, globals: { global: {} },
};
const PX = { functions: { f: 1 }, constants: { C: 2 }, classes: { Circle: 3 } };
const BOARD = { functions: { digitalWrite: 4 }, constants: {}, classes: {} };

test('joinApis: a list of one host gives its module with its prefix', () => {
  const a = SC.joinApis(STD, [{ module: 'pixel', prefix: 'px', api: PX }]);
  assert.deepStrictEqual(Object.keys(a.modules), ['math', 'pixel']);
  assert.deepStrictEqual(a.modules.pixel, { functions: PX.functions, constants: PX.constants, classes: PX.classes, importable: true, prefix: 'px' });
  assert.strictEqual(a.colon, STD.colon);
  assert.strictEqual(a.basic, STD.basic);
  assert.strictEqual(a.globals, STD.globals);
});

test('joinApis: a list of hosts, each under its own name and prefix; one that gave nothing is left out', () => {
  const a = SC.joinApis(STD, [{ module: 'pixel', prefix: 'px', api: PX }, { module: 'board', prefix: 'bd', api: BOARD }, { module: 'none', api: null }]);
  assert.deepStrictEqual(Object.keys(a.modules), ['math', 'pixel', 'board']);
  assert.strictEqual(a.modules.board.prefix, 'bd');
  assert.strictEqual(a.modules.board.importable, true);
  assert.deepStrictEqual(a.modules.pixel, { functions: PX.functions, constants: PX.constants, classes: PX.classes, importable: true, prefix: 'px' });
});

test('joinApis: without a standard library or hosts it is empty, and the prefix defaults to the module name', () => {
  const a = SC.joinApis(null, null);
  assert.deepStrictEqual(a, { modules: {}, colon: {}, basic: {}, globals: {} });
  assert.strictEqual(SC.joinApis(null, [{ module: 'board', api: BOARD }]).modules.board.prefix, 'board');
});
