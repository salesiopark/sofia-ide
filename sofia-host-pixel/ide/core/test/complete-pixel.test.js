// Tests of the completion of the pixel module (sofia-ide's app/sofia-complete.js with core/pixelapi.js):  node --test ide/core/test   (from sofia-host/hosts/pixel)
// The standard library's completion is the core's (sofia-ide/core/test/complete.test.js); pixel comes from this
// Sofia folder's sofia-host/hosts/pixel/build/pixel.exe (its tests are skipped when it is not built) and sofia-host/hosts/pixel/docs/pixel모듈-명세.md.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pixelapi = require('../pixelapi.js');
const PC = require('./_sofia.js').fromCore('app/sofia-complete.js');
const STD = require('./_sofia.js').fromCore('app/stdlib-api.json');

const { resolveLayout } = require('../hosts/pixel.js').registerPixel(require('./_sofia.js').fromCore('core/runcore.js'));   // (pixel's files are in the layout once its host is registered)
const SOFIA = require('./_sofia.js').SOFIA;
const LAY = resolveLayout(SOFIA);
const EXE = LAY.pixelExe;
const SPEC = LAY.pixelSpec;
const HAVE = !!EXE && fs.existsSync(EXE);
if (process.env.SOFIA_REQUIRE_TOOLS === '1') {
  assert.ok(HAVE, `SOFIA_REQUIRE_TOOLS=1: missing ${EXE}`);
}

let API = null;
let PIXEL = null;
const pixel = () => {
  if (!PIXEL) {
    const r = pixelapi.loadPixelApi({ exe: EXE, spec: SPEC });
    assert.ok(r.api, r.error);
    PIXEL = r.api;
  }
  return PIXEL;
};
const api = () => (API = API || PC.joinApis(STD, HAVE ? [{ module: 'pixel', prefix: 'px', api: pixel() }] : null));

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

test('the host list: signatures, parents, the spec\'s names', { skip: !HAVE && 'pixel.exe is not built' }, () => {
  const a = pixel();
  assert.deepStrictEqual(a.functions.setGravity.params.map((p) => [p.name, p.type]), [['gx', 'num'], ['gy', 'num']]);
  assert.strictEqual(a.functions.width.params.length, 0);
  assert.ok(a.functions.run.doc.includes('update(dt)'));
  assert.strictEqual(a.constants.INF.type, 'num');
  assert.strictEqual(a.classes.Circle.parent, 'Shape');
  assert.strictEqual(PC.paramsText(a.classes.Circle.init.params), 'r: int, [color: any]');
  assert.strictEqual(PC.paramsText(a.classes.Timer.init.params), 'secs: num, f: func, [count: num]');
  assert.strictEqual(PC.shortParams(a.classes.DotMap.init), '(rows) | (w, h)');
  assert.ok(a.classes.Sprite.methods.play && a.classes.Group.methods.setClip);
  // the parser alone, on a made-up list
  const t = pixelapi.parseHostList('class geo.Vec parent= fields=tag methods=init:func(nn),len:func(),scale:func(n|n*)\nmodule geo ORIGIN:num,dist:func(nnnn),raw:func');
  assert.deepStrictEqual(t.modules.geo.classes.Vec.methods.scale.sig, { req: ['num'], opt: ['num'], rest: true });
  assert.strictEqual(t.modules.geo.members.raw.sig, null);
  assert.deepStrictEqual(t.modules.geo.classes.Vec.fields, ['tag']);
});

test('completion after a dot: the module, objects, chains, classes of the file', { skip: !HAVE && 'pixel.exe is not built' }, () => {
  const mod = members('import pixel as px\npx.|');
  assert.ok(['Circle', 'width', 'INF', 'Timer', 'run'].every((n) => mod.includes(n)), mod.join());
  assert.ok(members('import pixel as px\npx.Ci|').includes('Circle'));
  assert.deepStrictEqual(members('import json as px\npx.|'), ['encode', 'decode'], 'another module under the name px');
  assert.ok(members('import pixel\npixel.|').includes('Rect'));

  const rect = members('import pixel as px\nlet r = px.Rect(4, 4, \'#ff0000\')\nr.|');
  assert.ok(rect.includes('setXY') && rect.includes('setLineColor') && !rect.includes('init'), rect.join());
  assert.ok(members('import pixel as px\npx.Rect(4, 4).setXY(1, 2).setAlpha(0.5).|').includes('setRot'));
  assert.strictEqual(members('import pixel as px\nlet r = px.Rect(4, 4)\nr.getX().|'), null, 'a number has no pixel members');
  assert.ok(members('import pixel as px\nlet r = px.Rect(4, 4)\nlet t = r.addTimer(1, f, 3)\nt.|').includes('pause'));
  assert.ok(members('import pixel as px\nlet t = px.Text(\'a.b(\').|').includes('setFont'), 'a string with a dot and a bracket');
  assert.ok(members('import pixel (Rect as R, Circle)\nlet b = R(1, 2)\nb.|').includes('setWidth'));

  const ship = [
    'import pixel as px',
    'class Ship(px.Image)',
    '    func init(x)',
    '        super.init(\'ship.png\')',
    '        self.flame = px.Circle(2)',
    '        self.speed = 3',
    '    end',
    '    func update(dt)',
    '        self.|',
    '    end',
    'end',
  ];
  const inside = members(ship.join('\n'));
  assert.ok(['update', 'flame', 'speed', 'setXY', 'getWidth'].every((n) => inside.includes(n)), inside.join());
  assert.ok(members(ship.join('\n').replace('self.|', 'super.|')).includes('init'));
  assert.ok(members(ship.join('\n').replace('self.|', 'self.flame.|')).includes('setRadius'));
  assert.ok(members([...ship, 'let s = Ship(1)', 's.|'].join('\n').replace('self.|', 'x = 1')).includes('update'));
  assert.ok(members([...ship, 'class Big(Ship)', 'end', 'let b = Big(1)', 'b.|'].join('\n').replace('self.|', 'x = 1')).includes('setScale'));
  // names that refer to themselves end
  assert.strictEqual(members('import pixel as px\na = a.setX(1)\nb = a\na = b\na.|'), null);
});

test('parameter hints: which call and which argument', { skip: !HAVE && 'pixel.exe is not built' }, () => {
  assert.deepStrictEqual(call('import pixel as px\npx.Circle(5, |'), ['px.Circle', 1, 'r: int, [color: any]']);
  assert.deepStrictEqual(call('import pixel as px\npx.Timer(0.5, func(n) Rock(n, 2) end, |'), ['px.Timer', 2, 'secs: num, f: func, [count: num]']);
  assert.deepStrictEqual(call('import pixel as px\npx.setGravity(|'), ['px.setGravity', 0, 'gx: num, gy: num']);
  assert.deepStrictEqual(call('import pixel as px\nlet r = px.Rect(4, 4)\nr.setXY(f(1, 2), |'), ['Rect.setXY', 1, 'x: num, y: num']);
  assert.deepStrictEqual(call('import pixel as px\npx.Rect(4, 4).setXY(1, 2).setAlpha(|'), ['Rect.setAlpha', 0, 'num']);
  assert.deepStrictEqual(call('import pixel as px\npx.Timer(\n    0.5,\n    |'), ['px.Timer', 1, 'secs: num, f: func, [count: num]']);
  assert.strictEqual(call('import pixel as px\npx.Timer(0.5, {1, |'), null, 'inside a list');
  assert.strictEqual(call('import pixel as px\nfoo(|'), null, 'a function not known');
  const cls = 'import pixel as px\nclass Ship(px.Image)\n    func update(dt)\n    end\nend\nlet s = Ship(|';
  assert.deepStrictEqual(call(cls), ['Ship (Image)', 0, PC.paramsText(pixel().classes.Image.init.params)]);
  assert.strictEqual(call(cls.replace('func update', 'func init')), null, 'its own init: its own parameters');
});
