// Dot editor core (the editor of the project's PNG files, dot-editor.js): the rules of a picture, with no page and no
// disk in it, so that `node --test core/test` can run them. The same file is a plain script in the IDE's page (global
// SofiaDotCore) and a module in Node.
//
//   - Picture: the frames (a flat list of points, '#rrggbb' or null for transparent), the animations, and the undo of
//     everything (a stroke, a frame, the whole document, the animation list)
//   - paint: the points a tool paints (line, rectangle, ellipse, fill, mirror, Shift's straight and square ends)
//   - the 64-colour palette and the 16 steps of lightness of a colour
//   - the PNG side: a sheet of RGBA points into a picture and back (the layout, the alpha rule), the small JSON that
//     goes into the PNG's tEXt chunk (frame count, layout, animations), the frame size a sheet most likely has
//   - the `.sf` modules a picture is exported as (a DotMap module, a Sprite module)
//   - the old works/*.json (version 1 and 2), to bring an old picture in
//
// A point is [x, y]; x right, y down. Everything throws an Error with a Korean message when a file is wrong.
'use strict';

(function (root) {
  const MAX_UNDO = 200;           // how many undo records
  const MAX_CELLS = 2000000;      // how many points the undo records hold (a big whole-picture change drops the oldest)
  const MAX_SIZE = 128;           // width and height of a frame
  const MAX_FRAMES = 64;
  const MAX_ANIMS = 16;
  const MAX_TIME = 60;            // seconds of one round of an animation
  const MAX_SEQ = 256;            // frames in an animation's order
  const SHEET_MAX = 2048;         // the pixel host's limit for a PNG's width and height
  const META_KEY = 'sofia-dot';   // the tEXt chunk the editor keeps the frames and animations in
  const NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
  const RESERVED = new Set([
    'and', 'break', 'class', 'const', 'continue', 'do', 'else', 'elseif', 'end', 'false', 'for', 'func', 'if',
    'import', 'in', 'let', 'nil', 'not', 'or', 'return', 'self', 'super', 'then', 'true', 'while',
    'json', 'os', 'bit', 'file', 'str', 'list', 'dict', 'math', 'pixel', 'px', 'lib', 'main', 'config', 'conf', 'global', 'here',
    'sim', 'io', 'sys',
    'con', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  ]);
  const HEADER = '-- 도트 편집기';   // what the first line of an exported module starts with

  // ---------------------------------------------------------------- colours

  const hex2 = (v) => v.toString(16).padStart(2, '0');
  const hexOf = (r, g, b) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  const parseHex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
  const isColor = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // OPT-06: compact 32-bit packed colour encoding for Undo records (0 = transparent/null, 0xFFRRGGBB = opaque)
  const unpackCache = new Map();
  function packColor(c) {
    if (c === null || c === undefined) {
      return 0;
    }
    return (0xff000000 | parseInt(c.slice(1), 16)) >>> 0;
  }
  function unpackColor(u) {
    if (u === 0) {
      return null;
    }
    let s = unpackCache.get(u);
    if (s === undefined) {
      s = `#${(u & 0xffffff).toString(16).padStart(6, '0')}`;
      if (unpackCache.size < 4096) {
        unpackCache.set(u, s);
      }
    }
    return s;
  }

  // 64 colours, 16 a row: 8 greys and 8 earth tones, then the same 16 hues as light, vivid and dark colours (README)
  const PALETTE = [
    '#000000', '#1d1b2a', '#3d3a4f', '#646178', '#8f8ca3', '#bdbace', '#e6e4ef', '#ffffff',
    '#321b13', '#573222', '#7f4d30', '#a36b44', '#c38f65', '#dcb18d', '#ecceb3', '#f9e8d6',
    '#f6b6b0', '#fdc5a9', '#fed5a8', '#f3e1a8', '#dfe8af', '#caeebd', '#b6f1d0', '#a9f2e5',
    '#a5f0f9', '#aae5ff', '#a8d1fc', '#b1c0f4', '#c5b9ee', '#ddbae9', '#f0bbdd', '#f5b6c5',
    '#e1514e', '#f6792c', '#f9a735', '#e9c024', '#c1d11d', '#87de63', '#24e69b', '#1de2cc',
    '#2fdced', '#39c4f7', '#2a96f4', '#596ce3', '#855dd7', '#b460cf', '#da62b7', '#df5283',
    '#6b1416', '#712e00', '#714600', '#685300', '#545b00', '#316418', '#006641', '#006459',
    '#00616a', '#005671', '#003f71', '#20286e', '#391f68', '#521f61', '#661f53', '#691535',
  ];
  const PAL_COLS = 16;
  const SHADES = 16;
  const SHADE_TOP = 0.94;
  const SHADE_BOTTOM = 0.08;

  // '#rrggbb' → hue (0..1), saturation, lightness (HSL)
  function toHsl(c) {
    const [r8, g8, b8] = parseHex(c);
    const r = r8 / 255;
    const g = g8 / 255;
    const b = b8 / 255;
    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    const l = (hi + lo) / 2;
    if (hi === lo) {
      return [0, 0, l];
    }
    const d = hi - lo;
    const s = l > 0.5 ? d / (2 - hi - lo) : d / (hi + lo);
    let h;
    if (hi === r) {
      h = (g - b) / d + (g < b ? 6 : 0);
    } else if (hi === g) {
      h = (b - r) / d + 2;
    } else {
      h = (r - g) / d + 4;
    }
    return [h / 6, s, l];
  }

  function fromHsl(h, s, l) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const part = (t0) => {
      let t = t0;
      if (t < 0) {
        t += 1;
      }
      if (t > 1) {
        t -= 1;
      }
      let v = p;
      if (t < 1 / 6) {
        v = p + (q - p) * 6 * t;
      } else if (t < 1 / 2) {
        v = q;
      } else if (t < 2 / 3) {
        v = p + (q - p) * (2 / 3 - t) * 6;
      }
      return clamp(Math.round(v * 255), 0, 255);
    };
    return hexOf(part(h + 1 / 3), part(h), part(h - 1 / 3));
  }

  // n steps of lightness of colour c, the lightest first: hue and saturation stay, only HSL's lightness changes. c sits
  // in the step of its own lightness; above it the steps go evenly to SHADE_TOP, below it to SHADE_BOTTOM
  function shadesOf(c, n = SHADES) {
    const [h, s, l] = toHsl(c);
    const at = clamp(Math.round(((SHADE_TOP - l) / (SHADE_TOP - SHADE_BOTTOM)) * (n - 1)), 0, n - 1);
    const out = [];
    for (let k = 0; k < n; k++) {
      if (k === at) {
        out.push(c);
      } else if (k < at) {
        out.push(fromHsl(h, s, SHADE_TOP + ((l - SHADE_TOP) * k) / at));
      } else {
        out.push(fromHsl(h, s, l + ((SHADE_BOTTOM - l) * (k - at)) / (n - 1 - at)));
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- the points a tool paints

  // the straight line (Bresenham) from (x0, y0) to (x1, y1), both ends in
  function line(x0, y0, x1, y1) {
    const pts = [];
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    let x = x0;
    let y = y0;
    for (;;) {
      pts.push([x, y]);
      if (x === x1 && y === y1) {
        break;
      }
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
    return pts;
  }

  // the rectangle with the two points as opposite corners; filled: the inside too
  function rect(x0, y0, x1, y1, filled) {
    const l = Math.min(x0, x1);
    const r = Math.max(x0, x1);
    const t = Math.min(y0, y1);
    const b = Math.max(y0, y1);
    const pts = [];
    for (let y = t; y <= b; y++) {
      for (let x = l; x <= r; x++) {
        if (filled || y === t || y === b || x === l || x === r) {
          pts.push([x, y]);
        }
      }
    }
    return pts;
  }

  // the ellipse that fits the box with the two points as opposite corners (Alois Zingl's plotEllipseRect): it touches
  // all four sides whether the box is even or odd. filled: each row from its left end to its right end
  function ellipse(x0In, y0In, x1In, y1In, filled) {
    let x0 = x0In;
    let y0 = y0In;
    let x1 = x1In;
    let y1 = y1In;
    const edge = new Map();               // row y → [leftmost x, rightmost x]
    const pts = [];
    const seen = new Set();
    const plot = (x, y) => {
      const k = (y + 4096) * 8192 + (x + 4096);
      if (seen.has(k)) {
        return;
      }
      seen.add(k);
      pts.push([x, y]);
      const e = edge.get(y);
      if (!e) {
        edge.set(y, [x, x]);
      } else {
        e[0] = Math.min(e[0], x);
        e[1] = Math.max(e[1], x);
      }
    };
    const a = Math.abs(x1 - x0);
    const b = Math.abs(y1 - y0);
    const b1 = b % 2;
    let dx = 4 * (1 - a) * b * b;
    let dy = 4 * (b1 + 1) * a * a;
    let err = dx + dy + b1 * a * a;
    if (x0 > x1) {
      x0 = x1;
      x1 += a;
    }
    if (y0 > y1) {
      y0 = y1;
    }
    y0 += Math.floor((b + 1) / 2);
    y1 = y0 - b1;
    const aa = 8 * a * a;
    const bb = 8 * b * b;
    for (;;) {
      plot(x1, y0);
      plot(x0, y0);
      plot(x0, y1);
      plot(x1, y1);
      const e2 = 2 * err;
      if (e2 <= dy) {
        y0 += 1;
        y1 -= 1;
        dy += aa;
        err += dy;
      }
      if (e2 >= dx || 2 * err > dy) {
        x0 += 1;
        x1 -= 1;
        dx += bb;
        err += dx;
      }
      if (x0 > x1) {
        break;
      }
    }
    while (y0 - y1 <= b) {                 // the end of a flat ellipse (a = 1)
      plot(x0 - 1, y0);
      plot(x1 + 1, y0);
      y0 += 1;
      plot(x0 - 1, y1);
      plot(x1 + 1, y1);
      y1 -= 1;
    }
    if (!filled) {
      return pts;
    }
    const out = [];
    for (const [y, e] of edge) {
      for (let x = e[0]; x <= e[1]; x++) {
        out.push([x, y]);
      }
    }
    return out;
  }

  // Shift while dragging a rectangle or ellipse: the end point that makes the box a square
  function square(x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const n = Math.max(Math.abs(dx), Math.abs(dy));
    return [x0 + (dx < 0 ? -n : n), y0 + (dy < 0 ? -n : n)];
  }

  // Shift while dragging a line: horizontal, vertical or 45 degrees
  function straight(x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (ax > 2 * ay) {
      return [x1, y0];
    }
    if (ay > 2 * ax) {
      return [x0, y1];
    }
    const n = Math.max(ax, ay);
    return [x0 + (dx < 0 ? -n : n), y0 + (dy < 0 ? -n : n)];
  }

  // the points joined (up, down, left, right) to (x, y) with the same colour (the fill); none when outside
  function area(pic, x, y) {
    if (!pic.inside(x, y)) {
      return [];
    }
    const w = pic.w;
    const h = pic.h;
    const pix = pic.pix;
    const target = pix[y * w + x];
    const seen = new Uint8Array(w * h);
    const q = new Int32Array(w * h);
    const start = y * w + x;
    seen[start] = 1;
    q[0] = start;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const cx = idx % w;
      const cy = (idx - cx) / w;
      if (cx + 1 < w) {
        const ni = idx + 1;
        if (!seen[ni] && pix[ni] === target) {
          seen[ni] = 1;
          q[tail++] = ni;
        }
      }
      if (cx > 0) {
        const ni = idx - 1;
        if (!seen[ni] && pix[ni] === target) {
          seen[ni] = 1;
          q[tail++] = ni;
        }
      }
      if (cy + 1 < h) {
        const ni = idx + w;
        if (!seen[ni] && pix[ni] === target) {
          seen[ni] = 1;
          q[tail++] = ni;
        }
      }
      if (cy > 0) {
        const ni = idx - w;
        if (!seen[ni] && pix[ni] === target) {
          seen[ni] = 1;
          q[tail++] = ni;
        }
      }
    }
    const out = new Array(tail);
    for (let k = 0; k < tail; k++) {
      const idx = q[k];
      const cx = idx % w;
      out[k] = [cx, (idx - cx) / w];
    }
    return out;
  }

  // mirror: 0 none, 1 left-right, 2 up-down, 3 all four. A point that falls on another is kept once
  function mirror(pts, w, h, mode) {
    if (mode === 0) {
      return pts;
    }
    const out = [];
    const seen = new Set();
    const add = (x, y) => {
      const k = (y + 4096) * 8192 + (x + 4096);
      if (!seen.has(k)) {
        seen.add(k);
        out.push([x, y]);
      }
    };
    for (const p of pts) {
      add(p[0], p[1]);
      if (mode === 1 || mode === 3) {
        add(w - 1 - p[0], p[1]);
      }
      if (mode === 2 || mode === 3) {
        add(p[0], h - 1 - p[1]);
      }
      if (mode === 3) {
        add(w - 1 - p[0], h - 1 - p[1]);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- the picture

  const blank = (w, h) => new Array(w * h).fill(null);

  function copyAnims(anims) {
    return anims.map((a) => ({ name: a.name, frames: a.frames.slice(), time: a.time, loops: a.loops }));
  }

  // The picture in editing: frames of w × h points (point (x, y) of a frame is pix[y * w + x]: a colour '#rrggbb' or
  // null), the current frame, the animations {name, frames: [numbers], time: seconds, loops: 0 for endless}.
  // The page follows through onDot(x, y, c) (a point of the current frame changed), onSelect() (another frame is
  // current), onFrame(k) (every point of frame k may have changed), onReshape() (the size, the frame list or all the
  // points may have changed), onAnims() (the animation list changed).
  // Everything that changes points, frames or animations can be undone:
  //   - a stroke: begin() … set() … commit() is one record (the changed points, with the colour before and after)
  //   - a whole frame (flip, shift, clear): the points of the frame before and after
  //   - the whole document (size, turn, "all frames", add, delete, move a frame): the frame lists before and after
  //   - the animation list: the list before and after
  // An undo of a record of another frame goes to that frame first.
  class Picture {
    constructor(w = 16, h = 16) {
      this.w = w;
      this.h = h;
      this.frames = [blank(w, h)];
      this.cur = 0;
      this.pix = this.frames[0];
      this.anims = [];
      this.columns = 0;         // frames in a row of the sheet (0: as they come); a sheet that was opened keeps its layout
      this.name = null;
      this.changes = 0;         // grows with every change (undo too); the draft saving looks at it
      this.onDot = null;
      this.onSelect = null;
      this.onFrame = null;
      this.onReshape = null;
      this.onAnims = null;
      this._undo = [];
      this._redo = [];
      this._rec = null;
      this._nextId = 1;
      this._baseId = 0;         // BUG-03: id of the oldest state still reachable when _undo becomes empty
      this._dirtyEpoch = 0;     // BUG-04: incremented by markDirty()/load() so stale saves cannot clear non-undo changes
      this._savedId = 0;        // the top record when saved (0: none, -1: differs from any)
      this._cells = 0;
    }

    count() {
      return this.frames.length;
    }

    inside(x, y) {
      return x >= 0 && y >= 0 && x < this.w && y < this.h;
    }

    get(x, y) {
      return this.inside(x, y) ? this.pix[y * this.w + x] : null;
    }

    getAt(k, x, y) {
      return this.inside(x, y) ? this.frames[k][y * this.w + x] : null;
    }

    select(k) {
      if (k < 0 || k >= this.frames.length || k === this.cur) {
        return;
      }
      this.cur = k;
      this.pix = this.frames[k];
      if (this.onSelect) {
        this.onSelect();
      }
    }

    // strokes
    begin() {
      this._rec = new Map();
    }

    isRecording() {
      return this._rec !== null;
    }

    // one point of the current frame (between begin and commit); nothing when outside
    set(x, y, c) {
      if (this._rec === null) {
        throw new Error('Picture.set is used between begin() and commit()');
      }
      if (!this.inside(x, y)) {
        return;
      }
      const i = y * this.w + x;
      const old = this.pix[i];
      if (old === c) {
        return;
      }
      if (!this._rec.has(i)) {
        this._rec.set(i, old);
      }
      this.pix[i] = c;
      this.changes += 1;
      if (this.onDot) {
        this.onDot(x, y, c);
      }
    }

    // ends the stroke: the changed points become one compact Uint32Array undo record (OPT-06); returns how many changed
    commit() {
      let n = 0;
      for (const [i, old] of this._rec) {
        if (this.pix[i] !== old) {
          n += 1;
        }
      }
      if (n > 0) {
        const idxs = new Uint32Array(n);
        const oldC = new Uint32Array(n);
        const newC = new Uint32Array(n);
        let k = 0;
        for (const [i, old] of this._rec) {
          const now = this.pix[i];
          if (now !== old) {
            idxs[k] = i;
            oldC[k] = packColor(old);
            newC[k] = packColor(now);
            k += 1;
          }
        }
        this._rec = null;
        this._push({ kind: 'dots', frame: this.cur, n, idxs, oldC, newC }, n);
      } else {
        this._rec = null;
      }
      return n;
    }

    _push(r, cells) {
      r.id = this._nextId;
      r.cells = cells;
      this._nextId += 1;
      for (const old of this._redo) {
        this._cells -= old.cells;
      }
      this._redo = [];
      this._undo.push(r);
      this._cells += cells;
      while (this._undo.length > 1 && (this._undo.length > MAX_UNDO || this._cells > MAX_CELLS)) {
        const dropped = this._undo.shift();
        this._cells -= dropped.cells;
        this._baseId = dropped.id;  // BUG-03: undoing all remaining records reaches dropped.id, NOT 0
      }
    }

    _snap() {
      return { w: this.w, h: this.h, frames: this.frames.slice(), cur: this.cur };
    }

    _restore(s) {
      this.w = s.w;
      this.h = s.h;
      this.frames = s.frames.slice();
      this.cur = s.cur;
      this.pix = this.frames[s.cur];
      this.changes += 1;
      if (this.onReshape) {
        this.onReshape();
      }
    }

    // a new frame list or size (undoable): frames are the new point lists, cur the current frame after, anims the
    // animation list after (null: as it is), cells what the record holds besides
    _doc(frames, w, h, cur, anims, cells) {
      const before = this._snap();
      const after = { w, h, frames, cur };
      const r = { kind: 'doc', before, after };
      if (anims) {
        r.animsBefore = copyAnims(this.anims);
        r.animsAfter = copyAnims(anims);
      }
      this._push(r, cells + frames.length + before.frames.length);
      this._docTo(after, r.animsAfter || null);
    }

    // the page is told of the frames first, of the animations after (their numbers are the new frame list's)
    _docTo(s, anims) {
      if (anims) {
        this.anims = copyAnims(anims);
      }
      this._restore(s);
      if (anims && this.onAnims) {
        this.onAnims();
      }
    }

    _setAnims(anims) {
      this.anims = copyAnims(anims);
      this.changes += 1;
      if (this.onAnims) {
        this.onAnims();
      }
    }

    canUndo() {
      return this._undo.length > 0;
    }

    canRedo() {
      return this._redo.length > 0;
    }

    undo() {
      if (this._undo.length === 0) {
        return false;
      }
      const r = this._undo.pop();
      this._redo.push(r);
      this._play(r, 1);
      return true;
    }

    redo() {
      if (this._redo.length === 0) {
        return false;
      }
      const r = this._redo.pop();
      this._undo.push(r);
      this._play(r, 2);
      return true;
    }

    // the newest undo record (a mark for groupSince and undoTo)
    mark() {
      return this._top();
    }

    // joins the records made after mark into one undo step (an AI drawing over several frames);
    // returns how many records it holds now (0: none were made)
    groupSince(mark) {
      let i = this._undo.length;
      while (i > 0 && this._undo[i - 1].id > mark) {
        i -= 1;
      }
      const parts = this._undo.slice(i);
      if (parts.length < 2) {
        return parts.length;
      }
      this._undo.length = i;
      let cells = 0;
      for (const p of parts) {
        cells += p.cells;
      }
      // the id stays the newest part's, so a saved state is still recognized
      this._undo.push({ kind: 'group', parts, id: parts[parts.length - 1].id, cells });
      return parts.length;
    }

    // undoes every record made after mark; false when they could not all be undone (dropped)
    undoTo(mark) {
      while (this._undo.length > 0 && this._undo[this._undo.length - 1].id > mark) {
        this.undo();
      }
      return this._top() === mark;
    }

    // record r as it was before (k = 1) or after (k = 2)
    _play(r, k) {
      if (r.kind === 'group') {
        if (k === 1) {
          for (let j = r.parts.length - 1; j >= 0; j--) {
            this._play(r.parts[j], 1);
          }
        } else {
          for (const p of r.parts) {
            this._play(p, 2);
          }
        }
        return;
      }
      if (r.kind === 'doc') {
        this._docTo(k === 1 ? r.before : r.after, (k === 1 ? r.animsBefore : r.animsAfter) || null);
        return;
      }
      if (r.kind === 'anims') {
        this._setAnims(k === 1 ? r.before : r.after);
        return;
      }
      this.select(r.frame);
      if (r.kind === 'frame') {
        this.frames[r.frame] = (k === 1 ? r.before : r.after).slice();
        this.pix = this.frames[r.frame];
        this.changes += 1;
        if (this.onFrame) {
          this.onFrame(r.frame);
        }
        return;
      }
      const cols = k === 1 ? r.oldC : r.newC;
      const idxs = r.idxs;
      for (let j = 0; j < r.n; j++) {
        const i = idxs[j];
        const col = unpackColor(cols[j]);
        this.pix[i] = col;
        this.changes += 1;
        if (this.onDot) {
          this.onDot(i % this.w, Math.floor(i / this.w), col);
        }
      }
    }

    _top() {
      return this._undo.length === 0 ? this._baseId : this._undo[this._undo.length - 1].id;
    }

    // BUG-04: capture current state token before async save starts
    stateToken() {
      return { top: this._top(), epoch: this._dirtyEpoch };
    }

    // changed since saved (undone back to the saved state it is not changed)
    isDirty() {
      return this._top() !== this._savedId;
    }

    markSaved() {
      this._savedId = this._top();
    }

    // BUG-04: mark the state that was actually written to disk as saved (even if user edited or undid during save)
    markSavedAt(tok) {
      if (tok && tok.epoch === this._dirtyEpoch) {
        this._savedId = tok.top;
      }
    }

    markDirty() {
      this._dirtyEpoch += 1;
      this._savedId = -1;
    }

    // a new picture or one from a file; the undo records go. frames are point lists
    load(w, h, frames, name, anims = null, columns = 0) {
      this._undo = [];
      this._redo = [];
      this._cells = 0;
      this._rec = null;
      this._baseId = 0;
      this._dirtyEpoch += 1;
      this._savedId = 0;
      this.name = name;
      this.columns = columns;
      this.anims = copyAnims(anims || []);
      this.w = w;
      this.h = h;
      this.frames = frames.slice();
      this.cur = 0;
      this.pix = this.frames[0];
      this.changes += 1;
      if (this.onReshape) {
        this.onReshape();
      }
      if (this.onAnims) {
        this.onAnims();
      }
    }

    // the rows of frame k (default: the current one)
    rows(k = this.cur) {
      const p = this.frames[k];
      const out = [];
      for (let y = 0; y < this.h; y++) {
        out.push(p.slice(y * this.w, (y + 1) * this.w));
      }
      return out;
    }

    // the colours used, in the order they first come (the first frame from its top left first)
    colors() {
      const seen = new Set();
      const out = [];
      for (const p of this.frames) {
        for (const c of p) {
          if (c !== null && !seen.has(c)) {
            seen.add(c);
            out.push(c);
          }
        }
      }
      return out;
    }

    // changes of the whole picture ------------------------------------------------------------
    // f(get, x, y) gives the colour that comes to (x, y) of the new picture; get(x, y) is the point before
    _mapped(p, nw, nh, f) {
      const ow = this.w;
      const oh = this.h;
      const get = (x, y) => (x < 0 || y < 0 || x >= ow || y >= oh ? null : p[y * ow + x]);
      const out = [];
      for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) {
          out.push(f(get, x, y));
        }
      }
      return out;
    }

    _remapCur(f) {
      const before = this.pix;
      const after = this._mapped(before, this.w, this.h, f);
      this._push({ kind: 'frame', frame: this.cur, before, after }, 2 * after.length);
      this.frames[this.cur] = after.slice();
      this.pix = this.frames[this.cur];
      this.changes += 1;
      if (this.onFrame) {
        this.onFrame(this.cur);
      }
    }

    _remapAll(nw, nh, f) {
      const out = this.frames.map((p) => this._mapped(p, nw, nh, f));
      this._doc(out, nw, nh, this.cur, null, nw * nh * out.length + this.w * this.h * out.length);
    }

    _remap(all, f) {
      if (all) {
        this._remapAll(this.w, this.h, f);
      } else {
        this._remapCur(f);
      }
    }

    flipX(all = false) {
      const w = this.w;
      this._remap(all, (get, x, y) => get(w - 1 - x, y));
    }

    flipY(all = false) {
      const h = this.h;
      this._remap(all, (get, x, y) => get(x, h - 1 - y));
    }

    // shifts, wrapping round: what leaves at the right end comes in at the left
    shift(dx, dy, all = false) {
      const { w, h } = this;
      this._remap(all, (get, x, y) => get((((x - dx) % w) + w) % w, (((y - dy) % h) + h) % h));
    }

    clearAll(all = false) {
      this._remap(all, () => null);
    }

    // 90 degrees clockwise: the old (x, y) goes to the new (h - 1 - y, x); width and height swap; all frames turn
    turn() {
      const h = this.h;
      this._remapAll(this.h, this.w, (get, x, y) => get(y, h - 1 - x));
    }

    // cuts or grows keeping the top left (the new points are transparent); all frames change
    resize(nw, nh) {
      this._remapAll(nw, nh, (get, x, y) => get(x, y));
    }

    // frames ------------------------------------------------------------------------------------
    // a new frame after the current one, which becomes current (copy: a copy of the current one); false when full
    addFrame(copy) {
      if (this.frames.length >= MAX_FRAMES) {
        return false;
      }
      const p = copy ? this.pix.slice() : blank(this.w, this.h);
      const out = this.frames.slice();
      out.splice(this.cur + 1, 0, p);
      const anims = this._remapAnims((i) => (i > this.cur ? i + 1 : i));
      this._doc(out, this.w, this.h, this.cur + 1, anims, p.length);
      return true;
    }

    // deletes the current frame (false when it is the only one); the animations lose it, an empty one is deleted
    deleteFrame() {
      if (this.frames.length <= 1) {
        return false;
      }
      const k = this.cur;
      const out = this.frames.slice();
      out.splice(k, 1);
      const anims = this._remapAnims((i) => (i === k ? null : i > k ? i - 1 : i));
      this._doc(out, this.w, this.h, Math.min(k, out.length - 1), anims, 0);
      return true;
    }

    // moves the current frame one place (dir -1 earlier, 1 later); the animations follow the picture
    moveFrame(dir) {
      const k = this.cur;
      const j = k + dir;
      if (j < 0 || j >= this.frames.length) {
        return false;
      }
      const out = this.frames.slice();
      out[k] = this.frames[j];
      out[j] = this.frames[k];
      const anims = this._remapAnims((i) => (i === k ? j : i === j ? k : i));
      this._doc(out, this.w, this.h, j, anims, 0);
      return true;
    }

    // the animations with their frame numbers through f (null drops the number; an animation that is left empty goes)
    _remapAnims(f) {
      const out = [];
      for (const a of copyAnims(this.anims)) {
        const fs = [];
        for (const i of a.frames) {
          const n = f(i);
          if (n !== null) {
            fs.push(n);
          }
        }
        if (fs.length > 0) {
          a.frames = fs;
          out.push(a);
        }
      }
      return out;
    }

    // the whole animation list at once (undoable)
    setAnims(anims) {
      const r = { kind: 'anims', before: copyAnims(this.anims), after: copyAnims(anims) };
      this._push(r, 1);
      this._setAnims(r.after);
    }

    animIndex(name) {
      return this.anims.findIndex((a) => a.name === name);
    }
  }

  // ---------------------------------------------------------------- the old works/*.json (version 1 and 2)

  const isInt = (v, lo, hi) => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

  // the rows of a frame, checked, as a flat list ('where' is a lead like '3번 프레임의 ')
  function pixOf(rows, w, h, where) {
    if (!Array.isArray(rows) || rows.length !== h) {
      throw new Error(`${where}줄이 ${h}개가 아닙니다`);
    }
    const pix = [];
    rows.forEach((row, y) => {
      if (!Array.isArray(row) || row.length !== w) {
        throw new Error(`${where}${y}번 줄의 점이 ${w}개가 아닙니다`);
      }
      row.forEach((c, x) => {
        if (c === null || c === undefined) {
          pix.push(null);
        } else if (isColor(c)) {
          pix.push(c.toLowerCase());
        } else {
          throw new Error(`${where}(${x}, ${y})의 값이 '#rrggbb'나 null이 아닙니다`);
        }
      });
    });
    return pix;
  }

  // the animation list, checked (n: how many frames)
  function animsOf(given, n) {
    if (given === null || given === undefined) {
      return [];
    }
    if (!Array.isArray(given) || given.length > MAX_ANIMS) {
      throw new Error(`anims가 ${MAX_ANIMS}개까지의 리스트가 아닙니다`);
    }
    const out = [];
    const seen = new Set();
    given.forEach((a, i) => {
      if (a === null || typeof a !== 'object' || Array.isArray(a)) {
        throw new Error(`${i}번 애니메이션이 딕셔너리가 아닙니다`);
      }
      const name = a.name;
      if (typeof name !== 'string' || !/^[a-z][a-z0-9]*$/.test(name) || name.length > 24 || seen.has(name)) {
        throw new Error(`${i}번 애니메이션의 이름이 틀렸거나 겹칩니다`);
      }
      seen.add(name);
      const fs = a.frames;
      if (!Array.isArray(fs) || fs.length === 0 || fs.length > MAX_SEQ) {
        throw new Error(`애니메이션 ${name}의 frames가 틀렸습니다`);
      }
      for (const f of fs) {
        if (!isInt(f, 0, n - 1)) {
          throw new Error(`애니메이션 ${name}에 없는 프레임 번호가 있습니다`);
        }
      }
      const t = a.time;
      if (typeof t !== 'number' || !(t > 0) || t > MAX_TIME) {
        throw new Error(`애니메이션 ${name}의 time이 0~${MAX_TIME}초가 아닙니다`);
      }
      const loops = a.loops === undefined || a.loops === null ? 0 : a.loops;
      if (!isInt(loops, 0, 999)) {
        throw new Error(`애니메이션 ${name}의 loops가 0~999의 정수가 아닙니다`);
      }
      out.push({ name, frames: fs.slice(), time: t, loops });
    });
    return out;
  }

  // a value read from an old works/*.json → { w, h, frames, anims, columns }; throws why it is wrong.
  // version 1 is one frame (rows), version 2 frames and animations
  function fromData(d) {
    const v = d !== null && typeof d === 'object' && !Array.isArray(d) ? d.version : null;
    if (v !== 1 && v !== 2) {
      throw new Error('도트 편집기의 그림 파일이 아닙니다(version 1이나 2가 없음)');
    }
    const { w, h } = d;
    for (const s of [w, h]) {
      if (!isInt(s, 1, MAX_SIZE)) {
        throw new Error(`크기가 1~${MAX_SIZE}의 정수가 아닙니다`);
      }
    }
    if (v === 1) {
      return { w, h, frames: [pixOf(d.rows, w, h, '')], anims: [], columns: 0 };
    }
    const given = d.frames;
    if (!Array.isArray(given) || given.length < 1 || given.length > MAX_FRAMES) {
      throw new Error(`frames가 프레임 1~${MAX_FRAMES}장의 리스트가 아닙니다`);
    }
    const frames = given.map((rows, k) => pixOf(rows, w, h, `${k}번 프레임의 `));
    const columns = d.columns === undefined || d.columns === null ? 0 : d.columns;
    if (!isInt(columns, 0, MAX_FRAMES)) {
      throw new Error(`columns가 0~${MAX_FRAMES}의 정수가 아닙니다`);
    }
    return { w, h, frames, anims: animsOf(d.anims, frames.length), columns };
  }

  // the JSON picture format: version 1 for one frame with no animation and no layout
  function toData(pic) {
    if (pic.count() === 1 && pic.anims.length === 0 && pic.columns === 0) {
      return { version: 1, w: pic.w, h: pic.h, rows: pic.rows(0) };
    }
    const d = {
      version: 2, w: pic.w, h: pic.h, frames: pic.frames.map((_, k) => pic.rows(k)),
      anims: pic.anims.map((a) => ({ name: a.name, frames: a.frames.slice(), time: a.time, loops: a.loops })),
    };
    if (pic.columns > 0) {
      d.columns = pic.columns;
    }
    return d;
  }

  // ---------------------------------------------------------------- the sheet (the PNG side)

  // frames in a row of the sheet: the layout of a sheet that was opened (columns), else all in one row;
  // wraps so BOTH width and height stay within the host's 2048-point limit (BUG-02 / N6)
  function sheetColumns(pic) {
    const n = pic.count();
    const maxC = Math.max(1, Math.floor(SHEET_MAX / pic.w));
    const maxR = Math.max(1, Math.floor(SHEET_MAX / pic.h));
    let cols = clamp(pic.columns > 0 ? pic.columns : n, 1, Math.min(maxC, n));
    if (Math.ceil(n / cols) > maxR) {
      cols = Math.min(maxC, Math.ceil(n / maxR));
    }
    return clamp(cols, 1, Math.min(maxC, n));
  }

  // the sheet of all frames as RGBA: frame k goes to cell (k % cols, k div cols); the cells left over are transparent
  function sheetRgba(pic) {
    const cols = sheetColumns(pic);
    const rows = Math.ceil(pic.count() / cols);
    const w = cols * pic.w;
    const h = rows * pic.h;
    const rgba = new Uint8Array(w * h * 4);
    const rgbCache = new Map();
    for (let k = 0; k < pic.count(); k++) {
      const p = pic.frames[k];
      const x0 = (k % cols) * pic.w;
      const y0 = Math.floor(k / cols) * pic.h;
      for (let y = 0; y < pic.h; y++) {
        const srcRow = y * pic.w;
        const dstRow = (y0 + y) * w + x0;
        for (let x = 0; x < pic.w; x++) {
          const c = p[srcRow + x];
          if (c !== null) {
            let rgb = rgbCache.get(c);
            if (!rgb) {
              rgb = parseHex(c);
              rgbCache.set(c, rgb);
            }
            const o = (dstRow + x) * 4;
            rgba[o] = rgb[0];
            rgba[o + 1] = rgb[1];
            rgba[o + 2] = rgb[2];
            rgba[o + 3] = 255;
          }
        }
      }
    }
    return { w, h, cols, rows, rgba };
  }

  // the JSON the editor keeps in the PNG (tEXt, key META_KEY); ASCII only
  function metaOf(pic) {
    const m = { v: 1, fw: pic.w, fh: pic.h, n: pic.count(), cols: sheetColumns(pic) };
    if (pic.anims.length > 0) {
      m.anims = pic.anims.map((a) => ({ name: a.name, frames: a.frames.slice(), time: a.time, loops: a.loops }));
    }
    return JSON.stringify(m);
  }

  // the text of the chunk → { fw, fh, n, cols, anims } for a sheet of w × h points, or null when it is not ours or does
  // not fit that sheet (the editor then asks the frame size, as for any PNG)
  function parseMeta(text, w, h) {
    let m;
    try {
      m = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (m === null || typeof m !== 'object' || m.v !== 1) {
      return null;
    }
    const { fw, fh, n, cols } = m;
    if (!isInt(fw, 1, MAX_SIZE) || !isInt(fh, 1, MAX_SIZE) || w % fw || h % fh) {
      return null;
    }
    const cells = (w / fw) * (h / fh);
    if (!isInt(cols, 1, MAX_FRAMES) || cols !== w / fw || !isInt(n, 1, Math.min(MAX_FRAMES, cells))) {
      return null;
    }
    let anims;
    try {
      anims = animsOf(m.anims, n);
    } catch (e) {
      return null;
    }
    return { fw, fh, n, cols, anims };
  }

  // the frame size a sheet of w × h most likely has, or null when it is one picture of the editor's size
  function guessFrame(w, h) {
    if (w <= MAX_SIZE && h <= MAX_SIZE) {
      if (w > h && w % h === 0) {
        return { w: h, h };                   // a row of square frames
      }
      if (h > w && h % w === 0) {
        return { w, h: w };                   // a column of them
      }
      return null;
    }
    for (const n of [128, 96, 64, 48, 32, 24, 16, 8]) {
      if (w % n === 0 && h % n === 0 && (w / n) * (h / n) <= MAX_FRAMES) {
        return { w: n, h: n };
      }
    }
    if (h <= MAX_SIZE && w % h === 0) {
      return { w: h, h };
    }
    return { w: Math.min(w, MAX_SIZE), h: Math.min(h, MAX_SIZE) };
  }

  // why a sheet of w × h cannot be cut into frames of fw × fh (the editor's limits), or null.
  // BUG-02: when n (actual frame count from sofia-dot metadata) is provided, validate n rather than total padded cells.
  function sheetProblem(w, h, fw, fh, n = null) {
    if (!(Number.isInteger(fw) && Number.isInteger(fh) && fw >= 1 && fh >= 1)) {
      return '프레임 크기는 1 이상의 정수입니다';
    }
    if (fw > MAX_SIZE || fh > MAX_SIZE) {
      return `프레임은 가로·세로 ${MAX_SIZE}점까지입니다`;
    }
    if (w % fw || h % fh) {
      return `${w} × ${h}가 ${fw} × ${fh}로 나누어떨어지지 않습니다`;
    }
    const cols = w / fw;
    const cells = cols * (h / fh);
    if (n !== null && n !== undefined) {
      if (!(Number.isInteger(n) && n >= 1 && n <= MAX_FRAMES)) {
        return `${n}프레임: 도트 편집기는 ${MAX_FRAMES}프레임까지 엽니다`;
      }
      if (n > cells || n <= cells - cols) {
        return `프레임 수(${n})가 시트 칸 수(${cells})와 맞지 않습니다`;
      }
      return null;
    }
    return cells > MAX_FRAMES ? `${cells}프레임: 도트 편집기는 ${MAX_FRAMES}프레임까지 엽니다` : null;
  }

  // RGBA points → frames. Alpha under 128 becomes transparent, from 128 opaque; `partial` counts the points that were
  // neither 0 nor 255 (what saving will change). opts: { fw, fh } to cut a sheet (default: one frame), n (frames to
  // take, default all the cells). → { w, h, frames, columns, partial }
  function framesFromRgba(img, opts = {}) {
    const fw = opts.fw || img.w;
    const fh = opts.fh || img.h;
    const optN = opts.n !== undefined && opts.n !== null ? opts.n : null;
    const why = sheetProblem(img.w, img.h, fw, fh, optN);
    if (why) {
      throw new Error(why);
    }
    const cols = img.w / fw;
    const cells = cols * (img.h / fh);
    const n = optN !== null ? optN : cells;
    let partial = 0;
    const frames = [];
    for (let k = 0; k < n; k++) {
      const x0 = (k % cols) * fw;
      const y0 = Math.floor(k / cols) * fh;
      const p = [];
      for (let y = 0; y < fh; y++) {
        for (let x = 0; x < fw; x++) {
          const o = ((y0 + y) * img.w + x0 + x) * 4;
          const a = img.rgba[o + 3];
          if (a > 0 && a < 255) {
            partial += 1;
          }
          p.push(a < 128 ? null : hexOf(img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]));
        }
      }
      frames.push(p);
    }
    return { w: fw, h: fh, frames, columns: n > 1 || cols > 1 ? cols : 0, partial };
  }

  // ---------------------------------------------------------------- names

  // why `name` cannot be the name of an exported module, or null
  function nameProblem(name) {
    if (name === '') {
      return '이름을 써 주세요';
    }
    if (!/^[a-z]/.test(name)) {
      return '첫 글자는 영문 소문자여야 합니다';
    }
    if (!NAME_RE.test(name)) {
      return '영문 소문자·숫자·_ 로 24자까지입니다';
    }
    if (RESERVED.has(name)) {
      return 'Sofia나 Windows가 쓰는 이름이라 쓸 수 없습니다';
    }
    return null;
  }

  // the module name a file name gives (hero.png → hero), or null when that is not a good name
  function moduleNameOf(fileName) {
    const m = /^(.*)\.png$/i.exec(fileName);
    return m && nameProblem(m[1]) === null ? m[1] : null;
  }

  // a good module name made from a file name (Hero 1.png → hero1)
  function suggestName(fileName) {
    let n = fileName.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!/^[a-z]/.test(n)) {
      n = `img${n}`;
    }
    n = n.slice(0, 24);
    return nameProblem(n) === null ? n : `${n.slice(0, 22)}1`;
  }

  // ---------------------------------------------------------------- the `.sf` modules

  // The Sofia module of the current frame. make() gives a new px.DotMap.
  function sfCode(pic, name) {
    const ids = new Map();
    const out = [
      `-- 도트 편집기(Sofia IDE)가 만든 점 그림 ${name}, ${pic.w} x ${pic.h}`,
      `--   쓰는 법: 이 파일을 게임 폴더에 복사하고 import ${name}. ${name}.make()가 새 px.DotMap을 준다.`,
      `--   고치려면 IDE에서 ${name}.png를 열어 고친 뒤 다시 내보낸다.`,
      'import pixel as px',
      '',
      'const _ = nil',
    ];
    pic.colors().forEach((c, i) => {
      ids.set(c, `C${i}`);
      out.push(`const C${i} = '${c}'`);
    });
    out.push('');
    out.push('-- 부를 때마다 새 점 그림을 만든다(같은 그림을 여럿 띄울 수 있다).');
    out.push('func make()');
    out.push('    return px.DotMap({');
    for (let y = 0; y < pic.h; y++) {
      const cells = [];
      for (let x = 0; x < pic.w; x++) {
        const c = pic.get(x, y);
        cells.push(c === null ? '_' : ids.get(c));
      }
      out.push(`        {${cells.join(', ')}},`);
    }
    out.push('    })');
    out.push('end');
    out.push('');
    return out.join('\n');
  }

  // the module of a sprite: the sheet, a new sprite, animation name → {time, frames}, loops, play
  function spriteCode(pic, name) {
    const names = pic.anims.map((a) => `'${a.name}'`);
    const known = names.length > 0 ? names.join(', ') : '없음';
    const out = [
      `-- 도트 편집기(Sofia IDE)가 만든 스프라이트 ${name}: ${name}.png, ${pic.w} x ${pic.h} 프레임 ${pic.count()}장`,
      `--   쓰는 법: 이 파일과 ${name}.png를 게임 폴더의 같은 곳에 두고 import ${name}.`,
      `--     let s = ${name}.sprite().setXY(100, 100)     -- 새 px.Sprite(프레임 0에 멈춰 있다)`,
    ];
    if (pic.anims.length > 0) {
      out.push(`--     ${name}.play(s, '${pic.anims[0].name}')                -- 편집기에서 정한 시간과 되풀이로 돈다`);
    }
    out.push(`--   고치려면 IDE에서 ${name}.png를 열어 고친 뒤 다시 내보낸다.`);
    out.push('import pixel as px');
    out.push('');
    out.push(`const FRAME_W = ${pic.w}`);
    out.push(`const FRAME_H = ${pic.h}`);
    out.push(`const COUNT = ${pic.count()}`);
    out.push(`const NAMES = {${names.join(', ')}}`);
    out.push('');
    out.push('-- 프레임 시트. 그림은 경로마다 한 번만 읽으므로 여러 번 불러도 메모리는 한 벌이다.');
    out.push(`func sheet() return px.ImageSheet(here('${name}.png'), FRAME_W, FRAME_H, COUNT) end`);
    out.push('');
    out.push('-- 시트의 프레임을 보이는 새 px.Sprite');
    out.push('func sprite() return px.Sprite(sheet()) end');
    out.push('');
    out.push('-- 애니메이션 이름 → Sprite의 play에 넘기는 {time = 초, frames = {…}}');
    out.push('func anim(n)');
    for (const a of pic.anims) {
      out.push(`    if n == '${a.name}' then return {time = ${a.time}, frames = {${a.frames.join(', ')}}} end`);
    }
    out.push(`    error("${name}.anim: no animation '{n}' (${known})", 2)`);
    out.push('end');
    out.push('');
    out.push('-- 애니메이션의 되풀이 수(px.INF: 끝없이)');
    out.push('func loops(n)');
    for (const a of pic.anims) {
      out.push(`    if n == '${a.name}' then return ${a.loops === 0 ? 'px.INF' : String(a.loops)} end`);
    }
    out.push(`    error("${name}.loops: no animation '{n}' (${known})", 2)`);
    out.push('end');
    out.push('');
    out.push('-- 스프라이트 s에서 애니메이션 n을 돌린다. onEnd(s)는 다 돌았을 때 불린다(끝없이 도는 것은 부르지 않는다).');
    out.push('func play(s, n, onEnd = nil)');
    out.push('    let a = anim(n)');
    out.push('    if onEnd ~= nil then a.onEnd = onEnd end');
    out.push('    s.play(a, loops(n))');
    out.push('    return s');
    out.push('end');
    out.push('');
    return out.join('\n');
  }

  // the module of the picture: a sprite module when it has more than one frame or an animation, else a DotMap module
  function isSprite(pic) {
    return pic.count() > 1 || pic.anims.length > 0;
  }

  function moduleCode(pic, name) {
    return isSprite(pic) ? spriteCode(pic, name) : sfCode(pic, name);
  }

  const api = {
    MAX_UNDO, MAX_CELLS, MAX_SIZE, MAX_FRAMES, MAX_ANIMS, MAX_TIME, MAX_SEQ, SHEET_MAX, META_KEY, NAME_RE, RESERVED, HEADER,
    PALETTE, PAL_COLS, SHADES, SHADE_TOP, SHADE_BOTTOM,
    hexOf, parseHex, isColor, toHsl, fromHsl, shadesOf,
    line, rect, ellipse, square, straight, area, mirror,
    blank, copyAnims, Picture,
    fromData, toData, animsOf,
    sheetColumns, sheetRgba, metaOf, parseMeta, guessFrame, sheetProblem, framesFromRgba,
    nameProblem, moduleNameOf, suggestName,
    sfCode, spriteCode, isSprite, moduleCode,
  };
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SofiaDotCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
