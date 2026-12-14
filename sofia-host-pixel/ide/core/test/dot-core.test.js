// Tests of the IDE's dot editor. Run with node --test ide/core/test/dot-core.test.js.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const D = require('../../app/dot-core.js');
const { decodePng } = require('../../app/png.js');

const samples = path.resolve(__dirname, '../../../tests_data/dot-samples');
const expected = require('../../../tests_data/dot-samples/expected.json');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function snapJs(pic) {
  return {
    w: pic.w, h: pic.h, cur: pic.cur, columns: pic.columns,
    frames: pic.frames.map((_, k) => pic.rows(k)),
    anims: pic.anims.map((a) => ({ name: a.name, frames: a.frames.slice(), time: a.time, loops: a.loops })),
    dirty: pic.isDirty(), canUndo: pic.canUndo(), canRedo: pic.canRedo(),
  };
}

function runOpsJs(ops) {
  let pic = null;
  const out = [];
  for (const op of ops) {
    let extra = null;
    switch (op[0]) {
      case 'init': pic = new D.Picture(op[1], op[2]); break;
      case 'stroke':
        pic.begin();
        for (const p of op[1]) {
          pic.set(p[0], p[1], p[2]);
        }
        extra = pic.commit();
        break;
      case 'fill': {
        const pts = D.area(pic, op[1], op[2]);
        pic.begin();
        for (const p of pts) {
          pic.set(p[0], p[1], op[3]);
        }
        extra = [pts, pic.commit()];
        break;
      }
      case 'flipX': pic.flipX(op[1]); break;
      case 'flipY': pic.flipY(op[1]); break;
      case 'shift': pic.shift(op[1], op[2], op[3]); break;
      case 'clear': pic.clearAll(op[1]); break;
      case 'turn': pic.turn(); break;
      case 'resize': pic.resize(op[1], op[2]); break;
      case 'addFrame': extra = pic.addFrame(op[1]); break;
      case 'deleteFrame': extra = pic.deleteFrame(); break;
      case 'moveFrame': extra = pic.moveFrame(op[1]); break;
      case 'select': pic.select(op[1]); break;
      case 'setAnims': pic.setAnims(op[1]); break;
      case 'undo': extra = pic.undo(); break;
      case 'redo': extra = pic.redo(); break;
      case 'markSaved': pic.markSaved(); break;
      case 'markDirty': pic.markDirty(); break;
      case 'columns': pic.columns = op[1]; break;
      case 'export':
        extra = {
          sf: D.sfCode(pic, 'hero'), sprite: D.spriteCode(pic, 'hero'),
          sheet: D.sheetRgba(pic), colors: pic.colors(), data: D.toData(pic),
        };
        break;
      default: throw new Error(`unknown op ${op[0]}`);
    }
    out.push({ snap: snapJs(pic), extra });
  }
  return out;
}

// ---------------------------------------------------------------- the random input

const COLORS = ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#102030', null];

// a series of operations on a small picture (the generator follows the size and the frame count so that every
// operation has valid arguments)
function randomOps(seed, steps) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  let w = int(2, 9);
  let h = int(2, 9);
  let n = 1;
  const ops = [['init', w, h]];
  for (let i = 0; i < steps; i++) {
    const roll = r();
    if (roll < 0.30) {
      const pts = [];
      const c = pick(COLORS);
      for (let k = int(1, 12); k > 0; k--) {
        pts.push([int(-1, w), int(-1, h), r() < 0.8 ? c : pick(COLORS)]);
      }
      ops.push(['stroke', pts]);
    } else if (roll < 0.38) {
      ops.push(['fill', int(-1, w), int(-1, h), pick(COLORS)]);
    } else if (roll < 0.43) {
      ops.push([pick(['flipX', 'flipY']), r() < 0.5]);
    } else if (roll < 0.47) {
      ops.push(['shift', int(-w, w), int(-h, h), r() < 0.5]);
    } else if (roll < 0.50) {
      ops.push(['clear', r() < 0.5]);
    } else if (roll < 0.53) {
      ops.push(['turn']);
      [w, h] = [h, w];
    } else if (roll < 0.57) {
      w = int(1, 9);
      h = int(1, 9);
      ops.push(['resize', w, h]);
    } else if (roll < 0.63) {
      ops.push(['addFrame', r() < 0.5]);
      n += 1;
    } else if (roll < 0.66) {
      ops.push(['deleteFrame']);
      n = Math.max(1, n - 1);
    } else if (roll < 0.70) {
      ops.push(['moveFrame', pick([-1, 1])]);
    } else if (roll < 0.74) {
      ops.push(['select', int(0, n - 1)]);
    } else if (roll < 0.78) {
      const anims = [];
      for (const name of ['idle', 'walk', 'run'].slice(0, int(0, 3))) {
        const frames = [];
        for (let k = int(1, 5); k > 0; k--) {
          frames.push(int(0, n - 1));
        }
        anims.push({ name, frames, time: pick([0.1, 0.15, 0.3, 0.5]), loops: int(0, 3) });
      }
      ops.push(['setAnims', anims]);
    } else if (roll < 0.90) {
      ops.push([pick(['undo', 'undo', 'redo'])]);
    } else if (roll < 0.93) {
      ops.push([pick(['markSaved', 'markDirty'])]);
    } else if (roll < 0.95) {
      ops.push(['columns', int(0, 4)]);
    } else {
      ops.push(['export']);
    }
  }
  ops.push(['export']);
  return ops;
}

function randomPaint(seed, count) {
  const r = rng(seed);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const cases = [];
  for (let i = 0; i < count; i++) {
    const a = [int(-4, 20), int(-4, 20), int(-4, 20), int(-4, 20)];
    if (r() < 0.15) {
      a[2] = a[0];                           // flat ones
    }
    if (r() < 0.15) {
      a[3] = a[1];
    }
    const kind = ['line', 'rect', 'ellipse', 'ellipse', 'square', 'straight'][int(0, 5)];
    cases.push(kind === 'rect' || kind === 'ellipse' ? [kind, ...a, r() < 0.5] : [kind, ...a]);
  }
  for (let i = 0; i < 30; i++) {
    const pts = [];
    for (let k = int(1, 6); k > 0; k--) {
      pts.push([int(0, 11), int(0, 9)]);
    }
    cases.push(['mirror', pts, 12, 10, int(0, 3)]);
  }
  return cases;
}

function randomColors(seed, count) {
  const r = rng(seed);
  const out = D.PALETTE.slice();
  out.push('#000000', '#ffffff', '#808080', '#fefefe', '#010101');
  for (let i = 0; i < count; i++) {
    out.push(D.hexOf(Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256)));
  }
  return out;
}

const BAD_DATA = [
  null, 3, {}, { version: 3 }, { version: 1 }, { version: 1, w: 0, h: 2, rows: [] }, { version: 1, w: 129, h: 2, rows: [] },
  { version: 1, w: 2, h: 2, rows: [[null, null]] }, { version: 1, w: 2, h: 2, rows: [[null, null], [null]] },
  { version: 1, w: 2, h: 1, rows: [[null, '#12345g']] }, { version: 1, w: 2, h: 1, rows: [[null, 5]] },
  { version: 1, w: 2, h: 1, rows: [['#ABCDEF', null]] },
  { version: 2, w: 2, h: 1, frames: [] }, { version: 2, w: 2, h: 1, frames: 7 },
  { version: 2, w: 1, h: 1, frames: [[[null]], [['#000000']]] },
  { version: 2, w: 1, h: 1, frames: [[[null]], [['#000000']]], columns: 2 },
  { version: 2, w: 1, h: 1, frames: [[[null]]], columns: 99 },
  { version: 2, w: 1, h: 1, frames: [[[null]], [[null]]], anims: [{ name: 'walk', frames: [0, 1], time: 0.3, loops: 0 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'Walk', frames: [0], time: 0.3 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [0], time: 0.3 }, { name: 'a', frames: [0], time: 0.3 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [1], time: 0.3 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [], time: 0.3 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [0], time: 0 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [0], time: 61 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: [{ name: 'a', frames: [0], time: 1, loops: 1.5 }] },
  { version: 2, w: 1, h: 1, frames: [[[null]]], anims: 'x' },
];

// These deterministic cases were checked against the Sofia implementation before
// it was retired. Hash each whole series, including intermediate states and exports.
function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

test('paint: exact point sequences for line, rect, ellipse, square, straight and mirror', () => {
  const points = randomPaint(7, 300).map(([kind, ...args]) => D[kind](...args));
  assert.strictEqual(digest(points), expected.paint);
});

test('Picture: 40 seeded series of strokes, undo, redo, frames, animations and exports', () => {
  assert.strictEqual(expected.series.length, 40);
  expected.series.forEach((hash, i) => {
    assert.strictEqual(digest(runOpsJs(randomOps(i + 1, 60))), hash, 'series ' + (i + 1));
  });
});

test('colours: HSL and the 16 steps of lightness', () => {
  const colors = randomColors(5, 200).map(c => [D.toHsl(c).map(x => x.toFixed(12)), D.shadesOf(c, 16)]);
  assert.strictEqual(digest(colors), expected.colors);
});

test('fromData: picture JSON v1/v2 and exact validation messages', () => {
  assert.strictEqual(expected.fromData.length, BAD_DATA.length);
  BAD_DATA.forEach((d, i) => {
    const want = expected.fromData[i];
    if (typeof want === 'string') {
      assert.throws(() => D.fromData(d), { message: want }, 'case ' + i);
    } else {
      assert.deepStrictEqual(D.fromData(d), want, 'case ' + i);
    }
  });
});

test('IDE export: saved pictures match PNG pixels and the modules executed by tests.py', () => {
  for (const name of ['dot1', 'dog1', 'explorer']) {
    const read = (ext) => fs.readFileSync(path.join(samples, name + ext));
    const { w, h, frames, anims, columns } = D.fromData(JSON.parse(read('.json')));
    const pic = new D.Picture();
    pic.load(w, h, frames, name, anims, columns);
    const sheet = D.sheetRgba(pic);
    const png = decodePng(read('.png'));
    assert.deepStrictEqual([sheet.w, sheet.h], [png.w, png.h], name);
    assert.deepStrictEqual(Buffer.from(sheet.rgba), png.rgba, name);
    if (name !== 'explorer') {
      assert.strictEqual(D.moduleCode(pic, name), read('.sf').toString('utf8').replace(/\r\n/g, '\n'), name);
    }
  }
});

test('palette: 64 colours, 16 a row, all different', () => {
  assert.strictEqual(D.PALETTE.length, 64);
  assert.ok(D.PALETTE.every(D.isColor));
  assert.strictEqual(new Set(D.PALETTE).size, 64);
  assert.strictEqual(D.PAL_COLS, 16);
});

test('Picture: a stroke is one record; set outside a stroke is refused; undo back to saved is not dirty', () => {
  const p = new D.Picture(4, 3);
  assert.throws(() => p.set(0, 0, '#ffffff'), /between begin/);
  p.begin();
  p.set(0, 0, '#ffffff');
  p.set(1, 0, '#ffffff');
  p.set(0, 0, '#000000');
  p.set(9, 9, '#000000');                      // outside: nothing
  assert.strictEqual(p.commit(), 2);
  assert.strictEqual(p.canUndo(), true);
  assert.strictEqual(p.isDirty(), true);
  p.markSaved();
  assert.strictEqual(p.isDirty(), false);
  p.begin();
  p.set(2, 2, '#ff0000');
  p.commit();
  assert.strictEqual(p.isDirty(), true);
  p.undo();
  assert.strictEqual(p.isDirty(), false);
  p.begin();
  p.set(0, 0, '#000000');                      // no change: no record
  assert.strictEqual(p.commit(), 0);
  p.undo();
  assert.strictEqual(p.get(0, 0), null);
  assert.strictEqual(p.isDirty(), true);
});

test('Picture: the undo records keep to 200 and to 2 million points', () => {
  const p = new D.Picture(2, 2);
  for (let i = 0; i < 250; i++) {
    p.begin();
    p.set(0, 0, i % 2 ? '#ffffff' : '#000000');
    p.commit();
  }
  let n = 0;
  while (p.undo()) {
    n += 1;
  }
  assert.strictEqual(n, 200);
  const big = new D.Picture(128, 128);
  for (let k = 0; k < 40; k++) {
    big.addFrame(true);
  }
  for (let i = 0; i < 100; i++) {
    big.flipX(true);
  }
  let m = 0;
  while (big.undo()) {
    m += 1;
  }
  assert.ok(m < 100 && m >= 1, `${m} records of a whole-document change kept`);
});

test('sheet: columns, the cells left over, frames back from the RGBA', () => {
  const p = new D.Picture(3, 2);
  p.addFrame(false);
  p.addFrame(false);
  p.begin();
  p.set(1, 1, '#123456');
  p.commit();
  p.select(0);
  p.begin();
  p.set(0, 0, '#abcdef');
  p.commit();
  p.columns = 2;                              // 3 frames in 2 columns: 6 × 4, the 4th cell stays transparent
  const s = D.sheetRgba(p);
  assert.deepStrictEqual([s.w, s.h, s.cols, s.rows], [6, 4, 2, 2]);
  assert.strictEqual(s.rgba[3], 255);
  assert.strictEqual(s.rgba[((2 * 6 + 3) * 4) + 3], 0);
  const back = D.framesFromRgba(s, { fw: 3, fh: 2, n: 3 });
  assert.strictEqual(back.frames.length, 3);
  assert.deepStrictEqual(back.frames, p.frames);
  assert.strictEqual(back.columns, 2);
  assert.strictEqual(back.partial, 0);
  const wide = new D.Picture(100, 4);          // the host's 2048-point limit: 20 frames fit in a row
  for (let i = 0; i < 29; i++) {
    wide.addFrame(false);
  }
  assert.strictEqual(D.sheetColumns(wide), 20);
  wide.columns = 30;
  assert.strictEqual(D.sheetColumns(wide), 20);
});

test('framesFromRgba: alpha under 128 is transparent, from 128 opaque, and the changed ones are counted', () => {
  const rgba = new Uint8Array([
    10, 20, 30, 255, 40, 50, 60, 0, 70, 80, 90, 127, 100, 110, 120, 128,
  ]);
  const r = D.framesFromRgba({ w: 4, h: 1, rgba });
  assert.deepStrictEqual(r.frames[0], ['#0a141e', null, null, '#646e78']);
  assert.strictEqual(r.partial, 2);
  assert.throws(() => D.framesFromRgba({ w: 4, h: 1, rgba }, { fw: 3, fh: 1 }), /나누어떨어지지/);
  assert.throws(() => D.framesFromRgba({ w: 4, h: 1, rgba }, { fw: 129, fh: 1 }), /128점/);
});

test('meta: the PNG chunk round trips and a chunk that does not fit is ignored', () => {
  const p = new D.Picture(8, 8);
  p.addFrame(false);
  p.addFrame(false);
  p.setAnims([{ name: 'walk', frames: [0, 1, 2, 1], time: 0.4, loops: 0 }, { name: 'hit', frames: [2], time: 0.1, loops: 1 }]);
  const text = D.metaOf(p);
  assert.match(text, /^[\x20-\x7e]*$/);
  const s = D.sheetRgba(p);
  const m = D.parseMeta(text, s.w, s.h);
  assert.deepStrictEqual([m.fw, m.fh, m.n, m.cols], [8, 8, 3, 3]);
  assert.deepStrictEqual(m.anims, p.anims);
  assert.strictEqual(D.parseMeta(text, s.w + 1, s.h), null);          // the sheet is not that size
  assert.strictEqual(D.parseMeta('not json', 24, 8), null);
  assert.strictEqual(D.parseMeta('{"v":2}', 24, 8), null);
  assert.strictEqual(D.parseMeta(text.replace('"n":3', '"n":9'), 24, 8), null);
  assert.strictEqual(D.parseMeta(text.replace('[0,1,2,1]', '[0,1,5,1]'), 24, 8), null);
});

test('guessFrame, sheetProblem', () => {
  assert.deepStrictEqual(D.guessFrame(64, 16), { w: 16, h: 16 });
  assert.deepStrictEqual(D.guessFrame(16, 64), { w: 16, h: 16 });
  assert.strictEqual(D.guessFrame(16, 16), null);
  assert.strictEqual(D.guessFrame(40, 24), null);
  assert.deepStrictEqual(D.guessFrame(256, 128), { w: 128, h: 128 });
  assert.deepStrictEqual(D.guessFrame(1000, 700), { w: 128, h: 128 });
  assert.strictEqual(D.sheetProblem(64, 16, 16, 16), null);
  assert.match(D.sheetProblem(64, 16, 24, 16), /나누어떨어지지/);
  assert.match(D.sheetProblem(2048, 2048, 8, 8), /64프레임/);
  assert.match(D.sheetProblem(64, 16, 0, 16), /1 이상/);
});

test('names: a module name from a file name', () => {
  assert.strictEqual(D.moduleNameOf('hero.png'), 'hero');
  assert.strictEqual(D.moduleNameOf('Hero_1.png'), null);
  assert.strictEqual(D.moduleNameOf('big_star.PNG'), 'big_star');
  assert.strictEqual(D.moduleNameOf('main.png'), null);
  assert.strictEqual(D.moduleNameOf('con.png'), null);
  assert.strictEqual(D.suggestName('Hero_1.png'), 'hero_1');
  assert.strictEqual(D.suggestName('1up.png'), 'img1up');
  assert.strictEqual(D.suggestName('main.png'), 'main1');
  assert.strictEqual(D.suggestName('a'.repeat(40) + '.png').length, 24);
  assert.match(D.nameProblem('Abc'), /영문 소문자/);
  assert.strictEqual(D.nameProblem('abc_1'), null);
});

test('exported modules: the new header says where to edit, and the first line is the one the editor knows', () => {
  const p = new D.Picture(2, 2);
  p.begin();
  p.set(0, 0, '#112233');
  p.commit();
  const sf = D.sfCode(p, 'dot');
  assert.ok(sf.startsWith(D.HEADER));
  assert.match(sf, /IDE에서 dot\.png를 열어/);
  assert.ok(!/works/.test(sf));
  p.addFrame(false);
  assert.ok(D.moduleCode(p, 'dot').includes('func sprite()'));
  assert.ok(D.spriteCode(p, 'dot').startsWith(D.HEADER));
  assert.ok(D.moduleCode(new D.Picture(2, 2), 'dot').includes('func make()'));
});
