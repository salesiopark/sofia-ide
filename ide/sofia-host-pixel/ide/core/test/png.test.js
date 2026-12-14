// Tests of the IDE's PNG reader and writer (app/png.js):  node --test ide/core/test   (from sofia-host/hosts/pixel)
// The reader gets PNGs built here in every form it must read (grey, RGB, palette, grey + alpha, RGBA; 1 to 16 bits;
// plain and interlaced; every row filter) and must give the points the builder knows. The writer's files are read back,
// and (when the pixel host is built) drawn by the host, which must show the same points and skip the tEXt chunk.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { decodePng, encodePng, crc32 } = require('../../app/png.js');

const SOFIA = require('./_sofia.js').SOFIA;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------- a PNG builder (an independent writer)

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// samples(x, y) → the stored samples of point (x, y) (one per channel). → the file's bytes
function build({ w, h, depth, color, interlace, samples, plte, trns, filters = [0], extra = [] }) {
  const ch = CHANNELS[color];
  const bpp = Math.max(1, (ch * depth) >> 3);
  const passes = interlace ? ADAM7.map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, pw: Math.ceil((w - x0) / dx), ph: Math.ceil((h - y0) / dy) }))
    : [{ x0: 0, y0: 0, dx: 1, dy: 1, pw: w, ph: h }];
  const raws = [];
  let n = 0;
  for (const { x0, y0, dx, dy, pw, ph } of passes) {
    if (pw === 0 || ph === 0) {
      continue;
    }
    const stride = Math.ceil((pw * ch * depth) / 8);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < ph; y++) {
      const line = Buffer.alloc(stride);
      for (let x = 0; x < pw; x++) {
        const s = samples(x0 + x * dx, y0 + y * dy);
        for (let k = 0; k < ch; k++) {
          if (depth === 16) {
            line.writeUInt16BE(s[k], (x * ch + k) * 2);
          } else if (depth === 8) {
            line[x * ch + k] = s[k];
          } else {
            const bit = x * depth;
            line[bit >> 3] |= s[k] << (8 - depth - (bit & 7));
          }
        }
      }
      const f = filters[n % filters.length];
      n += 1;
      const out = Buffer.alloc(stride + 1);
      out[0] = f;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? line[x - bpp] : 0;
        const b = prev[x];
        const c = x >= bpp ? prev[x - bpp] : 0;
        let p = 0;
        if (f === 1) {
          p = a;
        } else if (f === 2) {
          p = b;
        } else if (f === 3) {
          p = (a + b) >> 1;
        } else if (f === 4) {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        out[x + 1] = (line[x] - p) & 255;
      }
      raws.push(out);
      prev = line;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = depth;
  ihdr[9] = color;
  ihdr[12] = interlace ? 1 : 0;
  const parts = [SIG, chunk('IHDR', ihdr)];
  if (plte) {
    parts.push(chunk('PLTE', Buffer.from(plte)));
  }
  if (trns) {
    parts.push(chunk('tRNS', Buffer.from(trns)));
  }
  parts.push(...extra);
  parts.push(chunk('IDAT', zlib.deflateSync(Buffer.concat(raws))));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- the forms

const to8 = (v, depth) => Math.round((v * 255) / ((1 << depth) - 1));

// every form: [name, options (without w, h, samples), the expected RGBA of the samples]
function forms() {
  const r = rng(3);
  const out = [];
  const pick = (depth) => Math.floor(r() * (1 << depth));
  for (const depth of [1, 2, 4, 8, 16]) {                              // grey
    for (const withTrns of [false, true]) {
      const t = pick(depth);
      out.push({
        name: `grey ${depth}${withTrns ? ' tRNS' : ''}`, depth, color: 0,
        trns: withTrns ? [t >> 8, t & 255] : null,
        make: (x, y) => [(x * 7 + y * 3 + (withTrns && (x + y) % 5 === 0 ? t : 0)) % (1 << depth)],
        rgba: (s) => { const v = to8(s[0], depth); return [v, v, v, withTrns && s[0] === t ? 0 : 255]; },
      });
    }
  }
  for (const depth of [8, 16]) {                                       // RGB
    const t = [pick(depth), pick(depth), pick(depth)];
    for (const withTrns of [false, true]) {
      out.push({
        name: `rgb ${depth}${withTrns ? ' tRNS' : ''}`, depth, color: 2,
        trns: withTrns ? t.flatMap((v) => [v >> 8, v & 255]) : null,
        make: (x, y) => ((x + y) % 4 === 0 && withTrns ? t.slice() : [pick(depth), pick(depth), pick(depth)]),
        rgba: (s) => [to8(s[0], depth), to8(s[1], depth), to8(s[2], depth), withTrns && s.every((v, i) => v === t[i]) ? 0 : 255],
      });
    }
  }
  for (const depth of [1, 2, 4, 8]) {                                  // palette
    const n = Math.min(1 << depth, 256);
    const pal = [];
    for (let i = 0; i < n; i++) {
      pal.push(Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256));
    }
    const alphas = [];
    for (let i = 0; i < Math.max(1, n - 1); i++) {
      alphas.push(Math.floor(r() * 256));
    }
    for (const withTrns of [false, true]) {
      out.push({
        name: `palette ${depth}${withTrns ? ' tRNS' : ''}`, depth, color: 3, plte: pal, trns: withTrns ? alphas : null,
        make: () => [Math.floor(r() * n)],
        rgba: (s) => [pal[s[0] * 3], pal[s[0] * 3 + 1], pal[s[0] * 3 + 2], withTrns && s[0] < alphas.length ? alphas[s[0]] : 255],
      });
    }
  }
  for (const depth of [8, 16]) {                                       // grey + alpha, RGBA
    out.push({
      name: `grey+alpha ${depth}`, depth, color: 4, make: () => [pick(depth), pick(depth)],
      rgba: (s) => { const v = to8(s[0], depth); return [v, v, v, to8(s[1], depth)]; },
    });
    out.push({
      name: `rgba ${depth}`, depth, color: 6, make: () => [pick(depth), pick(depth), pick(depth), pick(depth)],
      rgba: (s) => s.map((v) => to8(v, depth)),
    });
  }
  return out;
}

test('decodePng reads every form: grey, RGB, palette, grey + alpha, RGBA; 1 to 16 bits; plain and interlaced', () => {
  const sizes = [[13, 9], [1, 1], [3, 1], [1, 5], [8, 8], [17, 3]];
  let count = 0;
  for (const f of forms()) {
    for (const interlace of [false, true]) {
      for (const [w, h] of sizes) {
        const cache = new Map();                                       // the samples of a point, made once
        const samples = (x, y) => {
          const k = `${x},${y}`;
          if (!cache.has(k)) {
            cache.set(k, f.make(x, y));
          }
          return cache.get(k);
        };
        const file = build({ w, h, depth: f.depth, color: f.color, interlace, samples, plte: f.plte, trns: f.trns, filters: [0, 1, 2, 3, 4, 4, 2] });
        const got = decodePng(file);
        assert.deepStrictEqual([got.w, got.h, got.depth, got.color, got.interlace], [w, h, f.depth, f.color, interlace ? 1 : 0], f.name);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const want = f.rgba(samples(x, y));
            const at = (y * w + x) * 4;
            assert.deepStrictEqual([...got.rgba.subarray(at, at + 4)], want, `${f.name}${interlace ? ' interlaced' : ''} ${w}×${h} at ${x},${y}`);
          }
        }
        count += 1;
      }
    }
  }
  assert.ok(count > 200);
});

test('decodePng: the tEXt chunks come with the picture, and the wrong files are refused with a reason', () => {
  const text = chunk('tEXt', Buffer.concat([Buffer.from('sofia-dot'), Buffer.from([0]), Buffer.from('{"v":1}')]));
  const file = build({ w: 2, h: 1, depth: 8, color: 6, samples: () => [1, 2, 3, 4], extra: [text, chunk('tEXt', Buffer.from('no-separator'))] });
  const got = decodePng(file);
  assert.deepStrictEqual(got.text, { 'sofia-dot': '{"v":1}' });
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /PNG 파일이 아닙니다/);
  assert.throws(() => decodePng(file.subarray(0, file.length - 30)), /잘렸습니다|모자랍니다|풀지 못/);
  const bad = Buffer.from(file);
  bad[8 + 8 + 8] = 7;                                                 // IHDR: 7 bits (corrupted CRC -> BUG-09 rejects)
  assert.throws(() => decodePng(bad), /CRC/);
  // BUG-09: corrupting a single byte in IHDR CRC must be rejected (matches C runtime px_png.c)
  const badCrc = Buffer.from(file);
  badCrc[8 + 8 + 13] ^= 1;
  assert.throws(() => decodePng(badCrc), /CRC/);
  const noPlte = build({ w: 1, h: 1, depth: 8, color: 3, samples: () => [0], plte: [1, 2, 3] });
  assert.doesNotThrow(() => decodePng(noPlte));
  assert.throws(() => decodePng(build({ w: 1, h: 1, depth: 8, color: 3, samples: () => [5], plte: [1, 2, 3] })), /팔레트에 없는/);
  assert.throws(() => decodePng(build({ w: 1, h: 1, depth: 8, color: 6, samples: () => [1, 2, 3, 4], filters: [9] })), /줄 필터/);
  const shortIhdr = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.alloc(4))]);
  assert.throws(() => decodePng(shortIhdr), /머리\(IHDR\)가 잘못되었습니다/);
  const badCompIhdr = Buffer.from(file.subarray(16, 29));
  badCompIhdr[10] = 1;                                                // IHDR: compression method != 0 (valid CRC)
  const badComp = Buffer.concat([SIG, chunk('IHDR', badCompIhdr), file.subarray(33)]);
  assert.throws(() => decodePng(badComp), /압축 방식/);
  // tRNS with non-zero unused upper bits in <16-bit grey and RGB (PNG spec 11.3.2.1)
  const g4 = decodePng(build({ w: 2, h: 1, depth: 4, color: 0, samples: (x) => [x === 0 ? 5 : 6], trns: [0xff, 0xf5] }));
  assert.strictEqual(g4.rgba[3], 0);
  assert.strictEqual(g4.rgba[7], 255);
  const rgb8 = decodePng(build({
    w: 2, h: 1, depth: 8, color: 2,
    samples: (x) => (x === 0 ? [10, 20, 30] : [10, 20, 31]),
    trns: [0xab, 10, 0xcd, 20, 0xef, 30],
  }));
  assert.strictEqual(rgb8.rgba[3], 0);
  assert.strictEqual(rgb8.rgba[7], 255);
  // zip-bomb guard: a 1x1 PNG whose IDAT inflates to megabytes is refused without allocating it all
  const bombIhdr = Buffer.alloc(13);
  bombIhdr.writeUInt32BE(1, 0);
  bombIhdr.writeUInt32BE(1, 4);
  bombIhdr[8] = 8;
  bombIhdr[9] = 6;
  const bomb = Buffer.concat([SIG, chunk('IHDR', bombIhdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(1024 * 1024))), chunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(bomb), /너무 큽니다|풀지 못/);
});

test('encodePng: compressed, tEXt chunks, read back exactly (every alpha, every colour)', () => {
  const r = rng(11);
  const w = 37;
  const h = 21;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) {
    rgba[i] = Math.floor(r() * 256);
  }
  const file = encodePng(w, h, rgba, { 'sofia-dot': '{"v":1,"fw":37}', Comment: 'x y' });
  const got = decodePng(file);
  assert.deepStrictEqual([got.w, got.h, got.depth, got.color, got.interlace], [w, h, 8, 6, 0]);
  assert.ok(Buffer.from(rgba).equals(got.rgba));
  assert.deepStrictEqual(got.text, { 'sofia-dot': '{"v":1,"fw":37}', Comment: 'x y' });
  const flat = encodePng(128, 128, new Uint8Array(128 * 128 * 4));
  assert.ok(flat.length < 400, `a transparent 128 × 128 picture is ${flat.length} bytes`);       // (the old writer: 64 KB)
  assert.throws(() => encodePng(2, 2, new Uint8Array(3)), /크기가 맞지 않/);
  assert.throws(() => encodePng(1, 1, new Uint8Array(4), { '': 'x' }), /글 덩이/);
  assert.throws(() => encodePng(1, 1, new Uint8Array(4), { k: '가' }), /글 덩이/);
  const fast = encodePng(w, h, rgba, { 'sofia-dot': '{"v":1}' }, { level: 1 });
  assert.ok(Buffer.from(rgba).equals(decodePng(fast).rgba));
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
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

test('host: the pixel host draws an encodePng file with the same points and skips the tEXt chunk', { skip: !HOST_OK }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-pngt-'));
  const w = 12;
  const h = 6;
  const rgba = new Uint8Array(w * h * 4);
  const r = rng(5);
  for (let i = 0; i < w * h; i++) {
    const opaque = r() < 0.6;
    rgba[i * 4] = Math.floor(r() * 256);
    rgba[i * 4 + 1] = Math.floor(r() * 256);
    rgba[i * 4 + 2] = Math.floor(r() * 256);
    rgba[i * 4 + 3] = opaque ? 255 : 0;
  }
  fs.writeFileSync(path.join(dir, 'p.png'), encodePng(w, h, rgba, { 'sofia-dot': '{"v":1,"fw":6,"fh":6,"n":2,"cols":2}' }));
  fs.writeFileSync(path.join(dir, 'config.sf'), "const HOST = 'pixel'\nconst WIDTH = 160\nconst HEIGHT = 160\nconst BACKGROUND = '#1b2340'\n");
  fs.writeFileSync(path.join(dir, 'main.sf'), "import pixel as px\nlet im = px.Image(here('p.png'))\nim.setXY(10, 8)\n");
  const shot = path.join(dir, 'shot.png');
  const run = cp.spawnSync(PYTHON, ['-X', 'utf8', PIXEL_PY, '--headless', '--frames', '2', '--shot', shot, path.join(dir, 'main.sf')], {
    cwd: dir, encoding: 'utf8', env: Object.assign({}, process.env, { SOFIA_PIXEL_EXE: EXE }), timeout: 120000,
  });
  assert.strictEqual(run.status, 0, run.stderr);
  const s = decodePng(fs.readFileSync(shot));
  // where the image was put depends on its anchor: look for the place where every point matches
  let found = null;
  for (let oy = 0; oy < 150 && !found; oy++) {
    for (let ox = 0; ox < 150 && !found; ox++) {
      let ok = true;
      for (let y = 0; y < h && ok; y++) {
        for (let x = 0; x < w && ok; x++) {
          const a = ((oy + y) * s.w + ox + x) * 4;
          const b = (y * w + x) * 4;
          const drawn = [s.rgba[a], s.rgba[a + 1], s.rgba[a + 2]];
          const want = rgba[b + 3] === 255 ? [rgba[b], rgba[b + 1], rgba[b + 2]] : [0x1b, 0x23, 0x40];
          ok = drawn.every((v, i) => v === want[i]);
        }
      }
      if (ok) {
        found = [ox, oy];
      }
    }
  }
  assert.ok(found, 'the host did not draw the picture the writer wrote');
  fs.rmSync(dir, { recursive: true, force: true });
});
