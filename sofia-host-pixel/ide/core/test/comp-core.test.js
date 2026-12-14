// Tests of the composite-object editor's core (app/comp-core.js):  node --test ide/core/test   (from sofia-host/hosts/pixel)
// The last tests run the pixel host on the module the core exports and compare what the host does, frame by frame,
// with the core's own pose (the editor's picture); they are skipped when the host is not built (2-c/build) or Python
// is not there.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../../app/comp-core.js');
const { encodePng } = require('../../app/png.js');

const SOFIA = require('./_sofia.js').SOFIA;
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// a model of a small figure: a body group with a torso picture, an arm group with a shape (the hand), a sprite
function figure(fps = 60) {
  const m = C.defaultModel('hero', fps);
  const add = (p, parent) => assert.deepStrictEqual(C.addPart(m, p, parent), { ok: true });
  add(C.newPart('group', 'body', {}), null);
  add(C.newPart('image', 'torso', { file: 'torso.png' }), 'body');
  add(C.newPart('group', 'arm', {}), 'body');
  add(C.newPart('shape', 'hand', { file: 'hand.shape.json', points: [[-3, -3], [3, -3], [3, 3], [-3, 3]], color: '#e0c080' }), 'arm');
  add(C.newPart('sprite', 'legs', {
    file: 'legs.png', fw: 8, fh: 8, n: 2, cols: 0, seq: null,
    anims: [{ name: 'walk', frames: [0, 1], time: 0.4, loops: 0 }, { name: 'once', frames: [1, 0], time: 0.2, loops: 1 }],
  }), 'body');
  const arm = C.partOf(m, 'arm');
  arm.x = 6;
  arm.y = -4;
  C.partOf(m, 'body').x = 50;
  C.partOf(m, 'body').y = 40;
  const walk = C.addClip(m, 'walk', 24, true).clip;
  C.setKey(walk, 'arm', 'rot', 0, -30);
  C.setKey(walk, 'arm', 'rot', 8, 30, { ease: 'inout' });
  C.setKey(walk, 'arm', 'rot', 16, -30);
  C.setKey(walk, 'body', 'y', 0, 40);
  C.setKey(walk, 'body', 'y', 6, 37);
  C.setKey(walk, 'body', 'y', 12, 40);
  C.setKey(walk, 'body', 'y', 18, 37);
  C.setKey(walk, 'hand', 'scaleY', 0, 1);
  C.setKey(walk, 'hand', 'scaleY', 12, 1.5);
  C.setKey(walk, 'legs', 'seq', 0, 'walk');
  C.setKey(walk, 'hand', 'visible', 10, false);
  C.setKey(walk, 'hand', 'visible', 20, true);
  C.addMarker(walk, 6, 'step');
  C.addMarker(walk, 18, 'step');
  const jump = C.addClip(m, 'jump', 16, false).clip;
  C.setKey(jump, 'body', 'y', 0, 40, { ease: 'out' });
  C.setKey(jump, 'body', 'y', 8, 20);
  C.setKey(jump, 'body', 'y', 16, 40);
  C.setKey(jump, 'body', 'alpha', 0, 1);
  C.setKey(jump, 'body', 'alpha', 16, 0.5);
  C.addMarker(jump, 15, 'land');
  C.setKey(jump, 'legs', 'seq', 0, 'once');
  return m;
}

test('names: parts, clips and the module name of an ani file', () => {
  assert.strictEqual(C.nameProblem('arm_r', '부품 이름'), null);
  assert.match(C.nameProblem('Arm', '부품 이름'), /소문자/);
  assert.match(C.nameProblem('end', '부품 이름'), /예약어/);
  assert.strictEqual(C.moduleNameOf('Y:\\p\\ani\\hero\\ani-hero.json'), 'hero');
  assert.strictEqual(C.moduleNameOf('ani-big_star.json'), 'big_star');
  assert.strictEqual(C.moduleNameOf('hero.json'), null);
  assert.strictEqual(C.moduleNameOf('ani-Hero.json'), null);
  assert.strictEqual(C.moduleNameOf('ani-math.json'), 'math'.length ? C.moduleNameOf('ani-math.json') : null);
  assert.strictEqual(C.className('big_star'), 'BigStar');
});

test('model: serialize and parse give the same model, problems are said in Korean', () => {
  const m = figure();
  assert.deepStrictEqual(C.problems(m), []);
  const r = C.parseModel(C.serialize(m));
  assert.strictEqual(r.error, undefined);
  assert.deepStrictEqual(r.model, m);
  assert.strictEqual(C.serialize(r.model), C.serialize(m));
  assert.match(C.parseModel('{').error, /JSON/);
  assert.match(C.parseModel('[]').error, /맨 바깥/);
  assert.match(C.parseModel('{"version": 2}').error, /version/);
  const bad = C.clone(m);
  bad.parts[1].parent = 'torso';
  assert.match(C.problems(bad)[0], /group이 아닙니다/);
  const bad2 = C.clone(m);
  bad2.clips[0].tracks[0].keys[0].f = 99;
  assert.match(C.problems(bad2)[0], /정수이고 앞의 키보다/);
  const bad3 = C.clone(m);
  bad3.parts.push(C.clone(bad3.parts[0]));
  assert.match(C.problems(bad3)[0], /겹칩니다/);
  const bad4 = C.clone(m);
  bad4.clips[0].tracks.push({ part: 'torso', prop: 'seq', keys: [{ f: 0, v: 'x' }] });
  assert.match(C.problems(bad4)[0], /sprite/);
  const bad5 = C.clone(m);
  bad5.clips[0].markers.push({ f: 24, name: 'x' });
  assert.match(C.problems(bad5)[0], /이름표/);
});

test('tree: add, move, rename, remove keep the tracks and the order right', () => {
  const m = figure();
  assert.deepStrictEqual(C.flatTree(m).map((e) => `${e.depth}${e.part.id}`), ['0body', '1torso', '1arm', '2hand', '1legs']);
  assert.match(C.addPart(m, C.newPart('image', 'x', { file: 'x.png' }), 'torso').error, /묶음/);
  assert.match(C.movePart(m, 'body', 'hand', null).error, /묶음|자기/);
  assert.match(C.movePart(m, 'body', 'arm', null).error, /자기 안/);
  assert.deepStrictEqual(C.movePart(m, 'hand', 'body', 'legs'), { ok: true });
  assert.deepStrictEqual(C.flatTree(m).map((e) => `${e.depth}${e.part.id}`), ['0body', '1torso', '1arm', '1hand', '1legs']);
  assert.strictEqual(C.stepPart(m, 'legs', -1), true);
  assert.deepStrictEqual(C.childrenOf(m, 'body').map((p) => p.id), ['torso', 'arm', 'legs', 'hand']);
  assert.deepStrictEqual(C.renamePart(m, 'arm', 'arm_r'), { ok: true });
  assert.ok(C.clipOf(m, 'walk').tracks.some((t) => t.part === 'arm_r' && t.prop === 'rot'));
  assert.match(C.renamePart(m, 'arm_r', 'torso').error, /이미/);
  const gone = C.removePart(m, 'body');
  assert.strictEqual(gone.length, 5);
  assert.strictEqual(m.parts.length, 0);
  assert.strictEqual(C.clipOf(m, 'walk').tracks.length, 0);
  assert.strictEqual(C.uniqueId(m, 'Torso 1'), 'torso_1');
  const m2 = figure();
  assert.strictEqual(C.uniqueId(m2, 'arm'), 'arm_2');
  assert.strictEqual(C.uniqueId(m2, 'end'), 'end_2');
});

test('keys: set, move, remove, length', () => {
  const m = figure();
  const c = C.clipOf(m, 'walk');
  C.setKey(c, 'arm', 'x', 3, 9);
  assert.deepStrictEqual(C.trackOf(c, 'arm', 'x').keys, [{ f: 3, v: 9 }]);
  C.setKey(c, 'arm', 'x', 1, 2);
  assert.deepStrictEqual(C.trackOf(c, 'arm', 'x').keys.map((k) => k.f), [1, 3]);
  assert.strictEqual(C.moveKey(c, 'arm', 'x', 1, 3), null);
  assert.strictEqual(C.moveKey(c, 'arm', 'x', 1, 5).f, 5);
  assert.deepStrictEqual(C.trackOf(c, 'arm', 'x').keys.map((k) => k.f), [3, 5]);
  assert.strictEqual(C.removeKey(c, 'arm', 'x', 3), true);
  assert.strictEqual(C.removeKey(c, 'arm', 'x', 5), true);
  assert.strictEqual(C.trackOf(c, 'arm', 'x'), null);
  assert.match(C.setClipLength(m, c, 0).error, /프레임/);
  C.setClipLength(m, c, 10);
  assert.ok(c.tracks.every((t) => t.keys.every((k) => k.f <= 10)));
  assert.deepStrictEqual(C.problems(m), []);
});

test('pose: between keys, held ends, a looping clip closes on its first value, ease', () => {
  const m = figure();
  const walk = C.clipOf(m, 'walk');
  const jump = C.clipOf(m, 'jump');
  assert.ok(near(C.valueAt(m, walk, 'body', 'y', 3), 38.5));
  assert.ok(near(C.valueAt(m, walk, 'body', 'y', 21), 38.5));      // 18 → closing key (24, value of frame 0)
  assert.ok(near(C.valueAt(m, walk, 'body', 'y', 24), 40));
  assert.strictEqual(C.valueAt(m, walk, 'body', 'x', 5), 50);      // not moved: the base value
  assert.ok(near(C.valueAt(m, walk, 'arm', 'rot', 4), 0));         // inout, the middle of -30 → 30
  assert.ok(near(C.valueAt(m, walk, 'arm', 'rot', 12), 0));        // the ease of key 8 (inout) shapes 8 → 16; its middle is 0
  assert.ok(C.valueAt(m, walk, 'arm', 'rot', 10) > 15 && C.valueAt(m, walk, 'arm', 'rot', 10) < 30);   // slow start
  assert.ok(near(C.valueAt(m, jump, 'body', 'y', 16), 40));        // not looping: the last key
  assert.ok(near(C.valueAt(m, jump, 'body', 'y', 500), 40));
  assert.ok(C.valueAt(m, jump, 'body', 'y', 4) < 30);              // out: fast start (linear would be 30)
  const p = C.poseAt(m, walk, 11);
  assert.strictEqual(p.hand.visible, false);
  assert.strictEqual(C.poseAt(m, walk, 20).hand.visible, true);
  assert.strictEqual(p.legs.seq, 'walk');
  assert.strictEqual(C.poseAt(m, null, 5).hand.visible, true);
});

test('transform: scale, then turn clockwise, then move; the parents first', () => {
  const m = C.defaultModel('t', 60);
  C.addPart(m, C.newPart('group', 'g', {}), null);
  C.addPart(m, C.newPart('shape', 'c', { file: 'c.shape.json', points: [[0, 0], [4, 0], [4, 4]], color: '#ffffff' }), 'g');
  const g = C.partOf(m, 'g');
  const c = C.partOf(m, 'c');
  g.x = 50;
  g.y = 50;
  c.x = 10;
  g.rot = 90;
  let w = C.worldMatrices(m, C.poseAt(m, null, 0));
  let o = C.apply(w.c, 0, 0);
  assert.ok(near(o[0], 50) && near(o[1], 60));
  g.scaleX = 2;
  w = C.worldMatrices(m, C.poseAt(m, null, 0));
  o = C.apply(w.c, 0, 0);
  assert.ok(near(o[0], 50) && near(o[1], 70));
  g.rot = 30;
  g.scaleX = 2;
  g.scaleY = 2;
  w = C.worldMatrices(m, C.poseAt(m, null, 0));
  o = C.apply(w.c, 0, 0);
  assert.ok(near(o[0], 50 + 20 * Math.cos(Math.PI / 6)) && near(o[1], 50 + 20 * Math.sin(Math.PI / 6)));
  g.scaleX = -1;
  g.scaleY = 1;
  g.rot = 0;
  w = C.worldMatrices(m, C.poseAt(m, null, 0));
  o = C.apply(w.c, 0, 0);
  assert.ok(near(o[0], 40) && near(o[1], 50));
  const back = C.apply(C.invert(w.c), o[0], o[1]);
  assert.ok(near(back[0], 0) && near(back[1], 0));
});

test('compile: the steps of a part cut at every key, an eased part into short pieces; the clock has the events', () => {
  const m = figure();
  const plan = C.compileClip(m, C.clipOf(m, 'walk'));
  const arm = plan.parts.find((p) => p.id === 'arm');
  assert.deepStrictEqual(arm.init, { rot: -30 });
  assert.strictEqual(arm.steps.reduce((s, x) => s + x.frames, 0), 24);          // the lap is 24 frames
  assert.deepStrictEqual(arm.steps.map((s) => s.frames), [8, 1, 1, 1, 1, 1, 1, 1, 1, 8]);   // 0 → 8 linear; the eased 8 → 16 in 8 pieces; then holds (the closing key is the same value)
  const body = plan.parts.find((p) => p.id === 'body');
  assert.deepStrictEqual(body.steps.map((s) => s.frames), [6, 6, 6, 6]);
  assert.deepStrictEqual(plan.events.map((e) => e.f), [6, 10, 18, 20]);
  assert.deepStrictEqual(plan.start.map((o) => (o.part ? `${o.part}.${o.prop}` : o.prop)).sort(), ['hand.visible', 'legs.seq']);
  // a track that never changes the value only sets the start value
  const m2 = figure();
  C.setKey(C.clipOf(m2, 'walk'), 'torso', 'x', 0, 3);
  const p2 = C.compileClip(m2, C.clipOf(m2, 'walk')).parts.find((p) => p.id === 'torso');
  assert.deepStrictEqual(p2, { id: 'torso', init: { x: 3 }, steps: [] });
  // a wait between two moves is one step
  const m3 = figure();
  const c3 = C.clipOf(m3, 'jump');
  C.setKey(c3, 'torso', 'y', 0, 0);
  C.setKey(c3, 'torso', 'y', 10, 0);
  C.setKey(c3, 'torso', 'y', 12, 5);       // (the jump clip is 16 frames long)
  const t3 = C.compileClip(m3, c3).parts.find((p) => p.id === 'torso');
  assert.deepStrictEqual(t3.steps.map((s) => s.frames), [10, 2, 4]);
});

test('step ease: holds the value, jumps in the last frame (the same at every whole frame)', () => {
  const m = figure();
  const c = C.clipOf(m, 'jump');
  C.setKey(c, 'torso', 'scaleX', 0, 1, { ease: 'step' });
  C.setKey(c, 'torso', 'scaleX', 10, -1);
  assert.strictEqual(C.valueAt(m, c, 'torso', 'scaleX', 9), 1);
  assert.strictEqual(C.valueAt(m, c, 'torso', 'scaleX', 10), -1);
  const t = C.compileClip(m, c).parts.find((p) => p.id === 'torso');
  assert.deepStrictEqual(t.steps.map((s) => [s.frames, s.set.scaleX]), [[9, undefined], [1, -1], [6, undefined]]);
});

test('export: the module names, the checks, and the same text twice', () => {
  const m = figure();
  const a = C.exportSf(m, 'hero');
  assert.strictEqual(a.error, undefined);
  assert.ok(a.text.startsWith(C.HEADER));
  assert.match(a.text, /class Hero\(px\.Group\)/);
  assert.match(a.text, /let SHEET_LEGS = px\.ImageSheet\(here\('legs\.png'\), 8, 8, 2\)/);
  assert.match(a.text, /func play_walk\(loops, onEnd\)/);
  assert.match(a.text, /func play_jump\(loops, onEnd\)/);
  assert.strictEqual(C.exportSf(m, 'hero').text, a.text);
  assert.match(C.exportSf(m, 'End').error, /소문자/);
  const bad = C.clone(m);
  bad.parts[0].x = NaN;
  assert.match(C.exportSf(bad, 'hero').error, /숫자/);
  const none = C.defaultModel('empty', 60);
  assert.strictEqual(C.exportSf(none, 'empty').error, undefined);
  assert.strictEqual(C.secs(12, 60), '0.2');
  assert.strictEqual(C.secs(5, 45), '5 / 45');
  assert.strictEqual(C.secs(60, 60), '1');
});

// ---------------------------------------------------------------- the host

const { resolveLayout } = require('../hosts/pixel.js').registerPixel(require('./_sofia.js').fromCore('core/runcore.js'));   // (pixel's files are in the layout once its host is registered)
const LAY = resolveLayout(SOFIA);
const EXE = LAY.pixelExe;
const PIXEL_PY = LAY.pixelPy;
const PYTHON = process.env.SOFIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const HOST_OK = !!EXE && fs.existsSync(EXE) && cp.spawnSync(PYTHON, ['--version']).status === 0;
if (process.env.SOFIA_REQUIRE_TOOLS === '1') {
  assert.ok(HOST_OK, `SOFIA_REQUIRE_TOOLS=1: missing ${EXE}`);
}

function runIn(dir, frames) {
  const r = cp.spawnSync(PYTHON, ['-X', 'utf8', PIXEL_PY, '--headless', '--frames', String(frames), path.join(dir, 'main.sf')], {
    cwd: dir, encoding: 'utf8', env: Object.assign({}, process.env, { SOFIA_PIXEL_EXE: EXE }), timeout: 120000,
  });
  return { rc: r.status, out: r.stdout, err: r.stderr };
}

function solid(w, h, c) {
  const a = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    a.set(c, i * 4);
  }
  return a;
}

// a project folder in the temp folder: the exported module + the pictures it names + main.sf
function project(model, name, mainText, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-comp-'));
  fs.mkdirSync(path.join(dir, 'ani', name), { recursive: true });
  const ex = C.exportSf(model, name);
  assert.strictEqual(ex.error, undefined, ex.error);
  fs.writeFileSync(path.join(dir, 'ani', name, `${name}.sf`), ex.text, 'utf8');
  fs.writeFileSync(path.join(dir, 'ani', name, 'torso.png'), encodePng(12, 16, solid(12, 16, [200, 60, 60, 255]), {}));
  fs.writeFileSync(path.join(dir, 'ani', name, 'legs.png'), encodePng(16, 8, solid(16, 8, [60, 200, 60, 255]), {}));
  fs.writeFileSync(path.join(dir, 'config.sf'),
    `const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 160\nconst FPS = ${model.fps}\nconst BACKGROUND = '#202020'\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'main.sf'), mainText, 'utf8');
  for (const [n, t] of Object.entries(files || {})) {
    fs.writeFileSync(path.join(dir, n), t, 'utf8');
  }
  return dir;
}

const PROPS = ['x', 'y', 'rot', 'scaleX', 'scaleY', 'alpha'];
const GETTER = { x: 'getX', y: 'getY', rot: 'getRot', scaleX: 'getScaleX', scaleY: 'getScaleY', alpha: 'getAlpha' };

// main.sf: plays clip A (3 laps), at `switchAt` plays clip B once; prints every part's values each frame, the events
function mainFor(m, a, b, switchAt, frames) {
  const ids = m.parts.map((p) => `'${p.id}'`).join(', ');
  const vals = PROPS.map((k) => `{p.${GETTER[k]}()}`).join(' ');
  return [
    'import pixel as px',
    'import ani.hero.hero',
    'let h = hero.spawn(0, 0)',
    "h.onEvent = func(name)",
    "    print('M {px.frame()} {name}')",
    'end',
    `h.play('${a}')`,
    `let ids = {${ids}}`,
    'px.run(func(dt)',
    '    let f = px.frame()',
    `    if f == ${switchAt} then`,
    `        h.play('${b}', nil, func(me)`,
    "            print('END {px.frame()}')",
    '        end)',
    '    end',
    '    for i = 0, len(ids) - 1 do',
    '        let p = h.part(ids[i])',
    `        print('P {f} {ids[i]} ${vals}')`,
    '    end',
    `    if f >= ${frames} then`,
    '        px.quit()',
    '    end',
    'end)',
    '',
  ].join('\n');
}

function check(fps) {
  const m = figure(fps);
  const switchAt = 72;
  const frames = 120;
  const dir = project(m, 'hero', mainFor(m, 'walk', 'jump', switchAt, frames));
  const r = runIn(dir, frames + 5);
  assert.strictEqual(r.rc, 0, r.err + r.out);
  assert.strictEqual(r.err.replace(/--- frame[^\n]*\n?/g, '').trim(), '', r.err);
  const walk = C.clipOf(m, 'walk');
  const jump = C.clipOf(m, 'jump');
  let rows = 0;
  const markers = [];
  let end = null;
  for (const line of r.out.split(/\r?\n/)) {
    let t = /^P (\d+) (\w+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line);
    if (t) {
      const f = Number(t[1]);
      const id = t[2];
      const exp = f < switchAt ? C.poseAt(m, walk, f % walk.length)[id] : C.poseAt(m, jump, f - switchAt)[id];
      PROPS.forEach((k, i) => {
        assert.ok(near(Number(t[3 + i]), exp[k], 1e-4), `fps ${fps} frame ${f} ${id}.${k}: host ${t[3 + i]}, core ${exp[k]}`);
      });
      rows++;
      continue;
    }
    t = /^M (\d+) (\w+)$/.exec(line);
    if (t) {
      markers.push([Number(t[1]), t[2]]);
    }
    t = /^END (\d+)$/.exec(line);
    if (t) {
      end = Number(t[1]);
    }
  }
  assert.strictEqual(rows, 5 * frames);
  // the markers of walk at 6 and 18 of each lap (frames 6, 18, 30, 42, 54, 66), the one of jump at 15 (frame 72 + 15)
  assert.deepStrictEqual(markers.map((x) => x[0]), [6, 18, 30, 42, 54, 66, switchAt + 15]);
  assert.deepStrictEqual(markers.map((x) => x[1]), ['step', 'step', 'step', 'step', 'step', 'step', 'land']);
  assert.strictEqual(end, switchAt + 16);
  fs.rmSync(dir, { recursive: true, force: true });
}

for (const fps of [60, 30, 120]) {
  test(`host: the exported module moves every part as the core says, frame by frame (${fps} FPS), events and the end on their frames`,
    { skip: !HOST_OK }, () => check(fps));
}

test('host: the preview program of previewFiles runs', { skip: !HOST_OK }, () => {
  const m = figure();
  const files = C.previewFiles(m, 'hero');
  assert.strictEqual(files.error, undefined);
  const dir = project(m, 'hero', files['main.sf'], { 'config.sf': files['config.sf'] });
  const r = runIn(dir, 30);
  assert.strictEqual(r.rc, 0, r.err + r.out);
  assert.strictEqual(r.err.replace(/--- frame[^\n]*\n?/g, '').trim(), '', r.err);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host: a model without parts or clips exports a module that loads', { skip: !HOST_OK }, () => {
  const m = C.defaultModel('hero', 60);
  const dir = project(m, 'hero', "import pixel as px\nimport ani.hero.hero\nlet h = hero.spawn(10, 10)\nprint('ok {h.playing()}')\n", {});
  const r = runIn(dir, 2);
  assert.strictEqual(r.rc, 0, r.err + r.out);
  assert.match(r.out, /ok nil/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host: a non-looping clip played multiple laps resets moved properties each lap and applies end-frame discrete keys', { skip: !HOST_OK }, () => {
  const m = figure(60);
  const jump = C.clipOf(m, 'jump');
  C.setKey(jump, 'legs', 'seq', 0, 'walk');
  C.setKey(jump, 'legs', 'seq', 16, null);
  C.setKey(jump, 'hand', 'visible', 0, true);
  C.setKey(jump, 'hand', 'visible', 16, false);
  const main = [
    'import pixel as px',
    'import ani.hero.hero',
    'let h = hero.spawn(0, 0)',
    "h.play('jump', 2, func(me) print('DONE {px.frame()}') end)",
    'px.run(func(dt)',
    '    let f = px.frame()',
    "    let b = h.part('body')",
    "    let lg = h.part('legs')",
    "    print('F {f} {b.getAlpha()} {lg.isPlaying()}')",
    '    if f >= 34 then px.quit() end',
    'end)',
    '',
  ].join('\n');
  const dir = project(m, 'hero', main);
  const r = runIn(dir, 38);
  assert.strictEqual(r.rc, 0, r.err + r.out);
  const byFrame = new Map();
  let doneAt = null;
  for (const line of r.out.split(/\r?\n/)) {
    let t = /^F (\d+) (\S+) (true|false)$/.exec(line);
    if (t) {
      byFrame.set(Number(t[1]), { alpha: Number(t[2]), playing: t[3] === 'true' });
    }
    t = /^DONE (\d+)$/.exec(line);
    if (t) {
      doneAt = Number(t[1]);
    }
  }
  assert.strictEqual(doneAt, 32);
  // lap 1 (frames 1..16): alpha goes 1 -> 0.5, legs sprite plays 'walk'
  for (let f = 1; f <= 16; f++) {
    const exp = C.poseAt(m, jump, f);
    assert.ok(near(byFrame.get(f).alpha, exp.body.alpha, 1e-4), `lap 1 frame ${f}: got ${byFrame.get(f).alpha}, want ${exp.body.alpha}`);
    assert.strictEqual(byFrame.get(f).playing, true, `lap 1 frame ${f} playing`);
  }
  // lap 2 (frames 17..32): resets to alpha = 1 at lap boundary and interpolates 1 -> 0.5 again!
  for (let f = 17; f <= 32; f++) {
    const exp = C.poseAt(m, jump, f - 16);
    assert.ok(near(byFrame.get(f).alpha, exp.body.alpha, 1e-4), `lap 2 frame ${f}: got ${byFrame.get(f).alpha}, want ${exp.body.alpha}`);
    assert.strictEqual(byFrame.get(f).playing, true, `lap 2 frame ${f} playing`);
  }
  // after final lap finishes (frame 33): end-frame discrete key (f == 16: seq = nil -> stop()) is applied!
  assert.ok(near(byFrame.get(33).alpha, 0.5, 1e-4));
  assert.strictEqual(byFrame.get(33).playing, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
