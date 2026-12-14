// Tests of the completion of the standard library (app/sofia-complete.js with core/stdapi.js):  node --test core/test
// The standard library is app/stdlib-api.json (checked against the VM's names and the docs). The completion of the pixel module
// (the host's names, objects, parameter hints) is tested with the pixel host, in its package (sofia-host/hosts/pixel/ide/core/test).
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { buildStdApi } = require('../stdapi.js');
const PC = require('../../app/sofia-complete.js');
const STD = require('../../app/stdlib-api.json');

const SOFIA = path.resolve(__dirname, '..', '..', '..');
const api = () => PC.joinApis(STD, null);          // (no host: the standard library alone)

// The members offered at the `|` of the source (after a dot), as names
function members(src) {
  const lines = src.split('\n');
  const n = lines.findIndex((l) => l.includes('|'));
  const before = PC.maskLine(lines[n].slice(0, lines[n].indexOf('|')));
  const text = lines.map((l) => l.replace('|', '')).join('\n');
  const r = PC.membersAt(api(), PC.analyze(text), before, n);
  return r ? r.items.map((x) => x.name) : null;
}

// The call around the `|`: [title, argument number]
function call(src) {
  const at = src.indexOf('|');
  const text = src.replace('|', '');
  const before = text.slice(0, at).split('\n').map(PC.maskLine).join('\n');
  const info = PC.analyze(text);
  const c = PC.callAt(api(), info, before, before.split('\n').length - 1);
  const s = c && PC.signatureOf(api(), info, c.callee);
  return s ? [s.title, c.arg, PC.paramsText(s.fn.params, s.fn.rest)] : null;
}

test('the standard library: stdlib-api.json is up to date with the VM and the docs', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(buildStdApi(SOFIA))), STD, 'run npm run stdlib in sofia-ide');
  assert.ok(STD.modules.math.preloaded && STD.modules.json.importable);
  assert.strictEqual(PC.paramsText(STD.modules.math.functions.clamp.params), 'x, lo, hi');
  assert.strictEqual(PC.shortParams(STD.modules.math.functions.random), '() | (a, b)');
  assert.strictEqual(STD.colon.str.split.returns, 'list');
  assert.strictEqual(PC.shortParams(STD.basic.print), '(…)');
  assert.ok(!STD.modules.str.functions.len, 'a removed name');
});

test('completion of the standard library: modules, imports, `:` calls, basic names', () => {
  const math = members('math.|');
  assert.ok(['floor', 'clamp', 'PI', 'HUGE', 'random'].every((n) => math.includes(n)), math.join());
  assert.strictEqual(members('json.|'), null, 'json without import is an ordinary name');
  assert.deepStrictEqual(members('import json\njson.|'), ['encode', 'decode']);
  assert.deepStrictEqual(members('import json as j\nj.|'), ['encode', 'decode']);
  assert.ok(members('import os\nos.mo|').includes('monotonic'));
  assert.ok(members('str.|').includes('fromCode'));

  const str = members("let s = 'abc'\ns:|");
  assert.ok(str.includes('split') && str.includes('upper') && !str.includes('push'), str.join());
  assert.ok(members("'a,b':|").includes('split'));
  assert.ok(members("print('x':|").includes('trim'), 'a string inside a call');
  assert.ok(members('let l = {1, 2}\nl:|').includes('push'));
  assert.ok(members('{x = 1}:|').includes('has'));
  assert.ok(members('let d = {=}\nd:|').includes('keys'));
  assert.ok(members("let s = 'a,b'\ns:split(','):|").includes('join'), 'split gives a list');
  assert.ok(members("let s = ' a '\ns:trim():upper():|").includes('split'));
  assert.ok(members("let s = 'abc'\ns[0]:|").includes('code'));
  const any = members('f(x):|');
  assert.ok(any.includes('push') && any.includes('split') && any.includes('has'), 'not known: all three');
  assert.deepStrictEqual(members('math:|'), [], 'a module has no `:` functions');
  assert.ok(members('let n = a + b\nn:|').includes('push'), 'an expression is not its first name');

  const names = PC.namesAt(api(), PC.analyze('import json as j\nimport os (time, date as d)\n')).map((x) => x.name);
  assert.ok(['print', 'len', 'global', 'math', 'str', 'j', 'time', 'd'].every((n) => names.includes(n)), names.join());
  assert.ok(!names.includes('json') && !names.includes('os'), 'a module under another name');
  const imps = PC.importsAt(api(), 'import j').map((x) => x.name);
  assert.ok(['json', 'os', 'bit', 'file'].every((n) => imps.includes(n)) && !imps.includes('math'), imps.join());
  assert.strictEqual(PC.importsAt(api(), 'let x = 1'), null);
  assert.strictEqual(PC.scanLine("print('a.b").open, 'string');
  assert.strictEqual(PC.scanLine('x = 1 -- a.b').open, 'comment');
});

test('parameter hints of the standard library', () => {
  assert.deepStrictEqual(call('math.clamp(v, |'), ['math.clamp', 1, 'x, lo, hi']);
  assert.deepStrictEqual(call("let s = 'a'\ns:split(|"), ['s:split', 0, 'sep']);
  assert.deepStrictEqual(call("'a':rep(|"), ['s:rep', 0, 'n']);
  assert.deepStrictEqual(call('print(1, 2, |'), ['print', 2, '…']);
  assert.deepStrictEqual(call('toNum(s, |'), ['toNum', 1, 's, [base]']);
  assert.deepStrictEqual(call('import json as j\nj.encode(|'), ['json.encode', 0, 'v']);
  assert.deepStrictEqual(call('import os (date)\ndate(|'), ['os.date', 0, '[fmt], [time]']);
  assert.deepStrictEqual(call('let l = {}\nl:insert(0, |'), ['l:insert', 1, 'i, v']);
});
