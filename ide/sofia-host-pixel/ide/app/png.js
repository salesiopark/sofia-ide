// PNG files for the IDE's main process, with Node's zlib only: the dot editor opens the project's PNG files (decodePng)
// and writes them back (encodePng, with the editor's own tEXt chunk). Read: grey, RGB, grey + alpha, RGBA and palette
// PNGs (palette of 1, 2, 4, 8 bits, with tRNS) of 8 bits, grey and RGB also of 1/2/4 (grey) and 16 bits, plain or
// interlaced (Adam7). The text chunks (tEXt) come with the picture. Written: 8-bit RGBA, compressed, not interlaced.
'use strict';

const zlib = require('zlib');

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };       // colour type → samples per point
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
// Adam7: [first column, first row, column step, row step] of the seven passes
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

// Internal header/chunk parser shared by decodePng and decodePngAsync (BUG-09: verifies every chunk's CRC-32)
function parsePngChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('PNG 파일이 아닙니다');
  }
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idat = [];
  const text = {};
  for (let i = 8; i + 8 <= buf.length;) {
    const n = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    if (i + 12 + n > buf.length) {
      throw new Error('PNG 파일이 잘렸습니다');
    }
    const wantCrc = buf.readUInt32BE(i + 8 + n);
    if (crc32(buf.subarray(i + 4, i + 8 + n)) !== wantCrc) {
      throw new Error(`PNG의 덩이(${type})가 손상되었습니다(CRC 오류)`);
    }
    const data = buf.subarray(i + 8, i + 8 + n);
    if (type === 'IHDR') {
      if (n < 13) {
        throw new Error('PNG의 머리(IHDR)가 잘못되었습니다');
      }
      if (data[10] !== 0 || data[11] !== 0) {
        throw new Error('알 수 없는 PNG 압축 방식입니다');
      }
      ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'tEXt') {
      const z = data.indexOf(0);
      if (z > 0) {
        text[data.toString('latin1', 0, z)] = data.toString('latin1', z + 1);
      }
    } else if (type === 'IEND') {
      break;
    }
    i += 12 + n;
  }
  if (!ihdr) {
    throw new Error('PNG의 머리(IHDR)가 없습니다');
  }
  const { w, h, depth, color, interlace } = ihdr;
  const channels = CHANNELS[color];
  if (!channels) {
    throw new Error(`알 수 없는 색 형식의 PNG입니다(${color})`);
  }
  if (!DEPTHS[color].includes(depth)) {
    throw new Error(`이 색 형식에서는 ${depth}비트 PNG가 없습니다`);
  }
  if (interlace !== 0 && interlace !== 1) {
    throw new Error(`알 수 없는 인터레이스 방식입니다(${interlace})`);
  }
  if (color === 3 && !plte) {
    throw new Error('팔레트 PNG에 팔레트(PLTE)가 없습니다');
  }
  if (w < 1 || h < 1) {
    throw new Error('크기가 0인 PNG입니다');
  }
  if (w * h > 64 * 1024 * 1024) {
    throw new Error(`PNG가 너무 큽니다(${w} × ${h})`);
  }
  const passes = interlace ? ADAM7.map(([x0, y0, dx, dy]) => ({
    x0, y0, dx, dy, pw: Math.ceil((w - x0) / dx), ph: Math.ceil((h - y0) / dy),
  })) : [{ x0: 0, y0: 0, dx: 1, dy: 1, pw: w, ph: h }];
  let expectedRaw = 0;
  for (const { pw, ph } of passes) {
    if (pw > 0 && ph > 0) {
      expectedRaw += ph * (Math.ceil((pw * channels * depth) / 8) + 1);
    }
  }
  return { w, h, depth, color, interlace, channels, plte, trns, idat, text, passes, expectedRaw };
}

function unfilterPng(meta, raw) {
  const { w, h, depth, color, interlace, channels, plte, trns, text, passes } = meta;
  const bpp = Math.max(1, (channels * depth) >> 3);        // bytes per point, for the filters
  const max = (1 << depth) - 1;
  const to8 = (v) => (depth === 16 ? Math.round((v * 255) / 65535) : depth === 8 ? v : Math.round((v * 255) / max));
  const rgba = Buffer.alloc(w * h * 4);
  let at = 0;
  for (const { x0, y0, dx, dy, pw, ph } of passes) {
    if (pw === 0 || ph === 0) {
      continue;
    }
    const stride = Math.ceil((pw * channels * depth) / 8);
    if (raw.length < at + ph * (stride + 1)) {
      throw new Error('PNG의 그림 자료가 모자랍니다');
    }
    let prev = Buffer.alloc(stride);
    let cur = Buffer.alloc(stride);
    for (let y = 0; y < ph; y++) {
      const filter = raw[at];
      for (let x = 0; x < stride; x++) {
        const v = raw[at + 1 + x];
        const a = x >= bpp ? cur[x - bpp] : 0;
        const b = prev[x];
        const c = x >= bpp ? prev[x - bpp] : 0;
        let p;
        switch (filter) {
          case 0: p = 0; break;
          case 1: p = a; break;
          case 2: p = b; break;
          case 3: p = (a + b) >> 1; break;
          case 4: {
            const pa = Math.abs(b - c);
            const pb = Math.abs(a - c);
            const pc = Math.abs(a + b - 2 * c);
            p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            break;
          }
          default: throw new Error(`PNG의 줄 필터가 틀렸습니다(${filter})`);
        }
        cur[x] = (v + p) & 255;
      }
      at += stride + 1;
      if (color === 6 && depth === 8 && dx === 1) {
        cur.copy(rgba, ((y0 + y * dy) * w + x0) * 4, 0, pw * 4);
      } else {
        const rowBase = (y0 + y * dy) * w + x0;
        for (let x = 0; x < pw; x++) {
          let r;
          let g;
          let bl;
          let al = 255;
          if (color === 0 || color === 4) {
            let v;
            if (depth === 8) {
              v = cur[x * channels];
            } else if (depth === 16) {
              v = cur.readUInt16BE(x * channels * 2);
            } else {
              const bit = x * depth;
              v = (cur[bit >> 3] >> (8 - depth - (bit & 7))) & max;
            }
            r = g = bl = to8(v);
            if (color === 4) {
              al = to8(depth === 8 ? cur[x * 2 + 1] : cur.readUInt16BE((x * 2 + 1) * 2));
            } else if (trns && trns.length >= 2 && (trns.readUInt16BE(0) & max) === v) {
              al = 0;
            }
          } else if (color === 2 || color === 6) {
            const base = x * channels;
            const rr = depth === 8 ? cur[base] : cur.readUInt16BE(base * 2);
            const gg = depth === 8 ? cur[base + 1] : cur.readUInt16BE((base + 1) * 2);
            const bb = depth === 8 ? cur[base + 2] : cur.readUInt16BE((base + 2) * 2);
            r = to8(rr);
            g = to8(gg);
            bl = to8(bb);
            if (color === 6) {
              al = to8(depth === 8 ? cur[base + 3] : cur.readUInt16BE((base + 3) * 2));
            } else if (trns && trns.length >= 6 && (trns.readUInt16BE(0) & max) === rr && (trns.readUInt16BE(2) & max) === gg
              && (trns.readUInt16BE(4) & max) === bb) {
              al = 0;
            }
          } else {
            let k;
            if (depth === 8) {
              k = cur[x];
            } else {
              const bit = x * depth;
              k = (cur[bit >> 3] >> (8 - depth - (bit & 7))) & max;
            }
            if (k * 3 + 2 >= plte.length) {
              throw new Error(`팔레트에 없는 색 번호입니다(${k})`);
            }
            r = plte[k * 3];
            g = plte[k * 3 + 1];
            bl = plte[k * 3 + 2];
            al = trns && k < trns.length ? trns[k] : 255;
          }
          const o = (rowBase + x * dx) * 4;
          rgba[o] = r;
          rgba[o + 1] = g;
          rgba[o + 2] = bl;
          rgba[o + 3] = al;
        }
      }
      [prev, cur] = [cur, prev];
    }
  }
  return { w, h, rgba, text, depth, color, interlace };
}

// → { w, h, rgba (w × h × 4 bytes, rows from the top), text ({ key: text } of the tEXt chunks), depth, color,
// interlace }, or throws an Error with a Korean message
function decodePng(buf) {
  const meta = parsePngChunks(buf);
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(meta.idat), { maxOutputLength: meta.expectedRaw + 64 });
  } catch (e) {
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('PNG의 압축을 푼 그림 자료가 너무 큽니다');
    }
    throw new Error(`PNG의 그림 자료를 풀지 못했습니다(${e.message})`);
  }
  return unfilterPng(meta, raw);
}

// OPT-01: non-blocking PNG decode on libuv thread pool
function decodePngAsync(buf) {
  return new Promise((resolve, reject) => {
    let meta;
    try {
      meta = parsePngChunks(buf);
    } catch (e) {
      reject(e);
      return;
    }
    zlib.inflate(Buffer.concat(meta.idat), { maxOutputLength: meta.expectedRaw + 64 }, (err, raw) => {
      if (err) {
        if (err.code === 'ERR_BUFFER_TOO_LARGE') {
          reject(new Error('PNG의 압축을 푼 그림 자료가 너무 큽니다'));
        } else {
          reject(new Error(`PNG의 그림 자료를 풀지 못했습니다(${err.message})`));
        }
        return;
      }
      try {
        resolve(unfilterPng(meta, raw));
      } catch (e) {
        reject(e);
      }
    });
  });
}

let crcTable = null;

function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function preparePngEncode(w, h, rgba, text = {}, opts = {}) {
  if (!(Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1) || rgba.length !== w * h * 4) {
    throw new Error('PNG로 쓸 그림의 크기가 맞지 않습니다');
  }
  // OPT-01: default compression level 6 (near-identical size to 9 on pixel art, faster & non-blocking via encodePngAsync)
  const level = opts && Number.isInteger(opts.level) && opts.level >= 0 && opts.level <= 9 ? opts.level : 6;
  const stride = w * 4;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;                                    // 8 bits
  ihdr[9] = 6;                                    // RGBA
  const head = [SIGNATURE, chunk('IHDR', ihdr)];
  for (const [key, value] of Object.entries(text)) {
    if (!/^[\x20-\x7e]{1,79}$/.test(key) || /[^\x00-\xff]/.test(value) || value.includes('\0')) {
      throw new Error(`PNG의 글 덩이(${key})를 쓸 수 없습니다`);
    }
    head.push(chunk('tEXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(value, 'latin1')])));
  }
  return { head, raw, level };
}

// an 8-bit RGBA PNG (not interlaced, compressed) of w × h points (rgba: w × h × 4 bytes); text: { key: value } as tEXt
// chunks (Latin-1 only: the editor's keep to ASCII). A transparent point keeps the colour it has in rgba.
function encodePng(w, h, rgba, text = {}, opts = {}) {
  const { head, raw, level } = preparePngEncode(w, h, rgba, text, opts);
  head.push(chunk('IDAT', zlib.deflateSync(raw, { level })));
  head.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(head);
}

// OPT-01: non-blocking PNG encode on libuv thread pool (does not freeze Electron main process)
function encodePngAsync(w, h, rgba, text = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    let prep;
    try {
      prep = preparePngEncode(w, h, rgba, text, opts);
    } catch (e) {
      reject(e);
      return;
    }
    zlib.deflate(prep.raw, { level: prep.level }, (err, idat) => {
      if (err) {
        reject(err);
        return;
      }
      prep.head.push(chunk('IDAT', idat));
      prep.head.push(chunk('IEND', Buffer.alloc(0)));
      resolve(Buffer.concat(prep.head));
    });
  });
}

module.exports = { decodePng, decodePngAsync, encodePng, encodePngAsync, crc32 };
