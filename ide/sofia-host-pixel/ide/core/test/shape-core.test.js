// Tests of the shape editor's core (app/shape-core.js):  node --test ide/core/test   (from sofia-host/hosts/pixel)
// The last tests run the pixel host on what the core makes (the exported module, the drop program, the picture of
// a shape); they are skipped when the host is not built (2-c/build) or Python is not there.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../../app/shape-core.js');
const { decodePng } = require('../../app/png.js');

const SOFIA = require('./_sofia.js').SOFIA;
const area = (p) => Math.abs(C.area2(p)) / 2;
const model = (over) => Object.assign(C.defaultModel(), over);
const preset = (id) => C.PRESETS.find((p) => p.id === id).points;

// small deterministic random numbers
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// a star-shaped polygon: n corners at sorted angles with random radii, on the half-point grid (always simple)
function randomStar(seed, n) {
  const r = rng(seed);
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = ((i + r() * 0.6) / n) * 2 * Math.PI;
    const rad = 8 + r() * 28;
    pts.push([Math.round(Math.cos(a) * rad * 2) / 2, Math.round(Math.sin(a) * rad * 2) / 2]);
  }
  return pts;
}

test('the model of a file: round trip, defaults, the mistakes named', () => {
  const m = model({ color: '#aabbcc', points: [[-10, -8], [4.5, -12], [12, 0], [6, 10]], hit: { mode: 'box', w: 20, h: 10, dx: 1, dy: 0 } });
  m.body.tag = 'rock';
  m.body.gravityScale = -1.5;                              // negative gravityScale (e.g. balloons / anti-gravity)
  const text = C.serialize(m);
  assert.match(text, /\[-10, -8\]/);                       // one corner to a line
  assert.deepStrictEqual(C.parseModel(text).model, m);
  const min = C.parseModel('{"version": 1, "points": [[0,0],[4,0],[0,4]]}').model;
  assert.deepStrictEqual(min.hit, { mode: 'shape' });      // what is left out gets its start value
  assert.strictEqual(min.body.kind, 'dynamic');
  const bad = (text2, want) => assert.match(C.parseModel(text2).error, want);
  bad('{', /JSON/);
  bad('[]', /맨 바깥/);
  bad('{"version": 2, "points": []}', /version/);
  bad('{"version": 1, "points": [[0,0],[1,1]]}', /3개에서 128개/);
  bad('{"version": 1, "points": [[0,0],[1,1],[1]]}', /2번째가 \[x, y\]/);
  bad('{"version": 1, "points": [[0,0],[1,1],[9999,1]]}', /512점을 넘/);
  bad('{"version": 1, "color": "red", "points": [[0,0],[1,0],[0,1]]}', /color/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "hit": {"mode": "cube"}}', /hit.mode/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "hit": {"mode": "box", "w": -1, "h": 2}}', /hit.w/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "hit": {"mode": "custom"}}', /hit.points/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "body": {"kind": "ghost"}}', /body.kind/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "body": {"kind": "static", "bounce": -1}}', /body.bounce/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "body": {"kind": "dynamic", "gravityScale": "up"}}', /body.gravityScale/);
  bad('{"version": 1, "points": [[0,0],[1,0],[0,1]], "body": {"kind": "static", "tag": "a b"}}', /body.tag/);
  assert.strictEqual(C.moduleNameOf('rock.shape.json'), 'rock');
  assert.strictEqual(C.moduleNameOf('Rock.shape.json'), null);
  assert.strictEqual(C.moduleNameOf('main.shape.json'), null);
  assert.strictEqual(C.moduleNameOf('class.shape.json'), null);
  assert.strictEqual(C.moduleNameOf('os.shape.json'), null);
  assert.strictEqual(C.moduleNameOf('con.shape.json'), null);
  assert.strictEqual(C.moduleNameOf('rock.json'), null);
});

test('analyze: what is wrong with the corners of a shape', () => {
  for (const p of C.PRESETS) {
    assert.ok(C.analyze(p.points).ok, p.id);
  }
  const codes = (pts) => C.analyze(pts).errors.map((e) => e.code);
  assert.deepStrictEqual(codes([[0, 0], [4, 0]]), ['few']);
  assert.deepStrictEqual(codes([[0, 0], [0, 0], [4, 4]]), ['same']);
  assert.deepStrictEqual(codes([[0, 0], [4, 4], [8, 8]]), ['flat']);
  assert.deepStrictEqual(codes([[0, 0], [10, 10], [10, 0], [0, 10]]), ['cross']);               // a bow tie
  assert.deepStrictEqual(codes([[0, -20], [12, 16], [-19, -6], [19, -6], [-12, 16]]).length > 0, true);   // a pentagram
  assert.ok(codes([[0, 0], [10, 0], [5, 0], [5, 5]]).includes('spike'));
  assert.deepStrictEqual(codes([[0, 0], [10, 0], [10, 10], [5, 0], [0, 10]]).includes('cross'), true);   // a corner on an edge
  assert.deepStrictEqual(codes([[0, 0], [2000, 0], [0, 10]]), ['big']);
  const thin = C.analyze([[0, 0], [20, 0], [20, 0.5], [0, 0.5]]);
  assert.ok(thin.ok);
  assert.deepStrictEqual(thin.warnings.map((w) => w.code), ['thin']);
  const bow = C.analyze([[0, 0], [10, 10], [10, 0], [0, 10]]);
  assert.deepStrictEqual(bow.errors[0].edges, [0, 2]);
});

test('decompose: pieces are convex, 8 corners at most, and tile the shape, in the same order every time', () => {
  const check = (pts, name) => {
    const d = C.decompose(pts);
    assert.ok(d.ok, `${name}: ${d.error}`);
    let sum = 0;
    for (const q of d.pieces) {
      assert.ok(q.length >= 3 && q.length <= C.MAX_PIECE, `${name}: ${q.length} corners`);
      assert.ok(C.isConvex(q), `${name}: a piece is not convex`);
      sum += area(q);
    }
    assert.ok(Math.abs(sum - area(pts)) < 1e-6, `${name}: the pieces' area ${sum} is not the shape's ${area(pts)}`);
    assert.deepStrictEqual(C.decompose(pts), d, `${name}: not the same twice`);
    return d;
  };
  for (const p of C.PRESETS) {
    check(p.points, p.id);
  }
  assert.strictEqual(check(preset('triangle'), 't').pieces.length, 1);
  assert.strictEqual(check(preset('hexagon'), 'h').pieces.length, 1);
  assert.ok(check(preset('hexagon'), 'h').convex);
  assert.strictEqual(check(preset('ell'), 'ell').pieces.length, 2);
  assert.ok(!check(preset('ell'), 'ell').convex);
  assert.ok(check(preset('star'), 'star').pieces.length >= 3);
  // either way round
  const cw = C.positive(preset('star')).reverse();
  assert.strictEqual(check(cw, 'star reversed').pieces.length >= 3, true);
  // a straight corner on a side is not a corner of a piece
  const sq = check([[0, 0], [5, 0], [10, 0], [10, 10], [0, 10]], 'collinear');
  assert.deepStrictEqual(sq.pieces, [[[0, 0], [10, 0], [10, 10], [0, 10]]]);
  // a convex shape of more than 8 corners is cut
  const twelve = [];
  for (let i = 0; i < 12; i++) {
    twelve.push([Math.round(Math.cos((i / 12) * 2 * Math.PI) * 40), Math.round(Math.sin((i / 12) * 2 * Math.PI) * 40)]);
  }
  const t12 = check(twelve, '12-gon');
  assert.ok(t12.pieces.length >= 2 && !t12.convex);
  for (let seed = 1; seed <= 60; seed++) {
    check(randomStar(seed, 5 + (seed % 40)), `random star ${seed}`);
  }
  assert.strictEqual(C.decompose([[0, 0], [10, 10], [10, 0], [0, 10]]).ok, false);
});

test('hitOf: the one convex polygon the host takes, from the center of the box round the corners', () => {
  const tri = C.hitOf(model({ points: [[10, 10], [30, 10], [20, 30]] }));
  assert.strictEqual(tri.kind, 'polygon');
  assert.ok(tri.exact);
  assert.deepStrictEqual(tri.poly.slice().sort(), [[-10, -10], [0, 10], [10, -10]].sort());   // box center is (20, 20)
  const ell = C.hitOf(model({ points: preset('ell') }));
  assert.ok(!ell.exact);
  assert.strictEqual(ell.parts.length, 2);
  assert.ok(ell.notes[0].includes('조각 2개'));
  assert.ok(Math.abs(area(ell.poly) - area(C.hull(preset('ell')))) < 1e-9);
  const star = C.hitOf(model({ points: preset('star') }));
  assert.ok(!star.exact && star.poly.length <= 8 && C.isConvex(star.poly));
  const twelve = [];
  for (let i = 0; i < 12; i++) {
    twelve.push([Math.round(Math.cos((i / 12) * 2 * Math.PI) * 40), Math.round(Math.sin((i / 12) * 2 * Math.PI) * 40)]);
  }
  const many = C.hitOf(model({ points: twelve }));
  assert.strictEqual(many.poly.length, 8);
  assert.ok(C.isConvex(many.poly) && !many.exact && many.notes[0].includes('8개를 넘어'));
  assert.deepStrictEqual(C.hitOf(model({ hit: { mode: 'none' } })), { kind: 'none' });
  assert.deepStrictEqual(C.hitOf(model({ hit: { mode: 'box', w: 4, h: 5, dx: 1, dy: 2 } })), { kind: 'box', w: 4, h: 5, dx: 1, dy: 2 });
  assert.deepStrictEqual(C.hitOf(model({ hit: { mode: 'circle', r: 6, dx: 0, dy: -1 } })), { kind: 'circle', r: 6, dx: 0, dy: -1 });
  const custom = C.hitOf(model({ points: [[0, 0], [40, 0], [40, 40], [0, 40]], hit: { mode: 'custom', points: [[5, 5], [35, 5], [35, 35], [5, 35]] } }));
  assert.deepStrictEqual(custom.poly.slice().sort(), [[-15, -15], [-15, 15], [15, -15], [15, 15]].sort());
  assert.strictEqual(C.hitOf(model({ hit: { mode: 'custom', points: [[0, 0], [4, 4], [8, 8]] } })).kind, 'error');
  assert.ok(C.reduceTo(C.hull(twelve), 8).length === 8);
});

test('raster: the points of px.Shape', () => {
  const sq = C.raster([[0, 0], [4, 0], [4, 4], [0, 4]]);
  assert.deepStrictEqual([sq.w, sq.h, sq.ox, sq.oy], [4, 4, -2, -2]);
  assert.ok(sq.cells.every((v) => v === 1));
  const tri = C.raster([[0, 0], [8, 0], [0, 8]]);
  assert.strictEqual(tri.cells.reduce((a, b) => a + b, 0), 36 + 0);   // centers with x + y <= 8: row j has 8 - j cells... on the edge in
  const odd = C.raster([[0, 0], [3, 0], [3, 5], [0, 5]]);
  assert.deepStrictEqual([odd.w, odd.h, odd.ox, odd.oy], [3, 5, -1.5, -2.5]);
  const nothing = C.raster([[0, 0], [0, 0.0000001], [0, 3]]);
  assert.strictEqual(nothing.w, 0);
});

test('exportSf: the module, and the names the shape cannot be exported by', () => {
  const m = model({ points: preset('ell'), color: '#112233' });
  m.body.tag = 'rock';
  const r = C.exportSf(m, 'rock');
  assert.ok(r.text.startsWith(C.HEADER));
  assert.match(r.text, /let POINTS = \{\{-16, -16\}, \{-4, -16\}/);
  assert.match(r.text, /let HIT = \{\{\{/);
  assert.match(r.text, /let HIT_PARTS = /);
  assert.match(r.text, /s\.setHitPolygon\(HIT\[0\]\)/);
  assert.match(r.text, /s\.setTag\('rock'\)/);
  assert.ok(!/setHitParts/.test(r.text.replace(/setHitParts가/, '')));       // the host has no such call
  const t = C.exportSf(model({ points: preset('triangle') }), 'tri').text;
  assert.ok(!/HIT_PARTS/.test(t));
  assert.match(C.exportSf(model({ hit: { mode: 'box', w: 3, h: 4, dx: 0, dy: 1 } }), 'b').text, /s\.setHitBox\(3, 4, 0, 1\)/);
  assert.match(C.exportSf(model({ hit: { mode: 'circle', r: 5, dx: 0, dy: 0 } }), 'b').text, /s\.setHitCircle\(5, 0, 0\)/);
  const none = C.exportSf(model({ hit: { mode: 'none' } }), 'b').text;
  assert.ok(!/setHit/.test(none));
  assert.match(C.exportSf(model({ points: [[0, 0], [10, 10], [10, 0], [0, 10]] }), 'x').error, /엇갈리거나/);
  assert.match(C.exportSf(model({ hit: { mode: 'custom', points: [[0, 0], [4, 4], [8, 8]] } }), 'x').error, /판정 다각형/);
  assert.strictEqual(C.previewFiles(model()).error, undefined);
  assert.match(C.previewFiles(model({ points: [[0, 0], [10, 10], [10, 0], [0, 10]] })).error, /엇갈리거나/);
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

// writes the files into a new folder and runs main.sf in the host without a window; { rc, out, err, dir }
function runHost(files, frames, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-shape-'));
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text, 'utf8');
  }
  const r = cp.spawnSync(PYTHON, ['-X', 'utf8', PIXEL_PY, '--headless', '--frames', String(frames), ...extra, path.join(dir, 'main.sf')], {
    cwd: dir, encoding: 'utf8', env: Object.assign({}, process.env, { SOFIA_PIXEL_EXE: EXE }), timeout: 120000,
  });
  return { rc: r.status, out: r.stdout, err: r.stderr, dir };
}

const CONF = "const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 240\nconst BACKGROUND = '#1b2340'\n";

test('host: an exported module makes the shape, the hit shape and the body it says', { skip: !HOST_OK }, () => {
  const noBody = Object.assign(C.defaultBody(), { kind: 'none' });
  // [name, model, the body falls and lands, getHitParts says polygon]
  const cases = [
    ['convex triangle', model({ points: [[10, 10], [30, 10], [20, 30]] }), true, true],
    ['concave L (the hull)', model({ points: preset('ell') }), true, true],
    ['star (the hull)', model({ points: preset('star') }), true, true],
    ['box', model({ hit: { mode: 'box', w: 30, h: 10, dx: 0, dy: 5 } }), true, false],
    ['circle', model({ hit: { mode: 'circle', r: 12, dx: 0, dy: 0 } }), true, false],
    ['no hit shape, no body', Object.assign(model({ hit: { mode: 'none' } }), { body: noBody }), false, false],
    ['custom hit polygon', model({ points: [[0, 0], [40, 0], [40, 40], [0, 40]], hit: { mode: 'custom', points: [[10, 10], [30, 10], [30, 30], [10, 30]] } }), true, true],
    ['5-decimal nearly-collinear convex polygon (rounded safely for setHitPolygon)', model({
      points: [[0, 0], [10, 0.00004], [20, 0.00009], [20, 14], [0, 14]],
    }), true, true],
    ['5-decimal nearly-duplicate adjacent corners (deduped after 4-decimal rounding)', model({
      points: [[-12, -10], [12, -10], [12.00001, -9.99998], [14, 10], [-14, 10]],
    }), true, true],
  ];
  for (const [name, m, lands, parts] of cases) {
    m.body.tag = 'thing';
    const ex = C.exportSf(m, 'thing');
    assert.ok(!ex.error, `${name}: ${ex.error}`);
    const main = [
      'import pixel as px',
      'import thing',
      'px.setGravity(0, 900)',
      "px.Rect(240, 10).setXY(120, 235).setBody('static')",
      'let a = thing.spawn().setXY(60, 60)',
      "let b = thing.spawn('static', {friction = 0.9}).setXY(180, 120)",
      "let c = thing.make('#ff0000').setXY(180, 40)",
      'px.run(func(dt)',
      '    if px.frame() == 200 then',
      "        print('result', a.getTag(), a.isOnGround(), a.getY() > 100, c.getTag(), thing.make().getHitParts() ~= nil, b.getY())",
      '        px.quit()',
      '    end',
      'end)',
      '',
    ].join('\n');
    const r = runHost({ 'config.sf': CONF, 'main.sf': main, 'thing.sf': ex.text }, 260);
    assert.strictEqual(r.rc, 0, `${name}: ${r.err}`);
    assert.strictEqual(r.err.trim(), '', name);
    const line = r.out.split('\n').find((l) => l.startsWith('result '));
    assert.ok(line, `${name}: ${r.out}`);
    const w = line.split(' ');
    assert.strictEqual(w[1], 'thing', `${name}: the tag ${line}`);
    assert.strictEqual(w[2], String(lands), `${name}: isOnGround ${line}`);
    assert.strictEqual(w[3], String(lands), `${name}: fell ${line}`);
    assert.strictEqual(w[4], 'thing', `${name}: ${line}`);
    assert.strictEqual(w[5], String(parts), `${name}: getHitParts ${line}`);
    assert.strictEqual(Number(w[6]), 120, `${name}: the static one stayed ${line}`);
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
test('host: the drop program of previewFiles runs, for every starting shape', { skip: !HOST_OK }, () => {
  for (const p of C.PRESETS) {
    const files = C.previewFiles(model({ points: p.points }));
    assert.ok(!files.error, p.id);
    const r = runHost(files, 120);
    assert.strictEqual(r.rc, 0, `${p.id}: ${r.err}`);
    assert.strictEqual(r.err.trim(), '', p.id);
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('host: raster is the picture the host draws', { skip: !HOST_OK }, () => {
  const shapes = [
    preset('triangle'), preset('square'), preset('pentagon'), preset('hexagon'), preset('star'), preset('arrow'), preset('ell'),
    [[0, 0], [9, 0], [9, 5], [0, 5]], [[0, 0], [5, 1], [3, 7]], [[0.5, 0.5], [10.5, 0.5], [5.5, 9.5]],
    [[0, 0], [8, 0], [0, 8]], [[-7, -3], [7, -3], [6, 4], [-6, 4]],
  ];
  const lines = ['import pixel as px'];
  const spots = [];
  shapes.forEach((pts, k) => {
    const x = 30 + (k % 4) * 60;
    const y = 30 + Math.floor(k / 4) * 60;
    spots.push([x, y]);
    lines.push(`px.Shape(${JSON.stringify(pts).replace(/\[/g, '{').replace(/\]/g, '}')}, '#ffffff').setXY(${x}, ${y})`);
  });
  lines.push('');
  const shot = path.join(os.tmpdir(), `sofia-shape-${process.pid}.png`);
  const r = runHost({ 'config.sf': CONF, 'main.sf': lines.join('\n') }, 2, ['--shot', shot]);
  assert.strictEqual(r.rc, 0, r.err);
  const { w, h, rgba } = decodePng(fs.readFileSync(shot));
  assert.deepStrictEqual([w, h], [240, 240]);
  shapes.forEach((pts, k) => {
    const ras = C.raster(pts);
    const [tx, ty] = spots[k];
    const px0 = tx + Math.ceil(ras.ox);
    const py0 = ty + Math.ceil(ras.oy);
    let wrong = 0;
    for (let y = py0 - 2; y < py0 + ras.h + 2; y++) {
      for (let x = px0 - 2; x < px0 + ras.w + 2; x++) {
        const i = x - px0;
        const j = y - py0;
        const want = i >= 0 && j >= 0 && i < ras.w && j < ras.h && ras.cells[j * ras.w + i] === 1;
        const at = (y * w + x) * 4;
        const white = rgba[at] === 255 && rgba[at + 1] === 255 && rgba[at + 2] === 255;
        if (white !== want) {
          wrong++;
        }
      }
    }
    assert.strictEqual(wrong, 0, `shape ${k}: ${wrong} points differ`);
  });
  fs.rmSync(shot, { force: true });
  fs.rmSync(r.dir, { recursive: true, force: true });
});
