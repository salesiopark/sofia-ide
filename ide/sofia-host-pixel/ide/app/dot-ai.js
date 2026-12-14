// The AI produces drawing data only. Both streamed and complete messages use the
// same numbered instructions and the same rasterizers as the editor's tools.
// A bad instruction is skipped with a warning; only an oversized answer stops the drawing.
'use strict';

(function (root) {
  const D = typeof module === 'object' ? require('./dot-core.js') : root.SofiaDotCore;
  const MAX_COMMANDS = 512;
  const MAX_POINTS = 131072;
  const MAX_AI_FRAMES = 16;
  const MAX_WARNINGS = 20;
  const MAP_LIMIT = 12000;   // characters of the edit map (agy on Windows takes about 24000 in all)
  const LATE = '\u0000late'; // a number that playback passed without a command
  const OPS = new Set(['stage', 'end', 'frame', 'line', 'rect', 'ellipse', 'rect_outline', 'ellipse_outline',
    'dot', 'dots', 'fill', 'poly', 'poly_outline']);
  const EDIT_PREFIX = /^(?:edit|수정)(?:\s+|$)/i;
  const NEW_PREFIX = /^(?:new|새로)(?:\s+|$)/i;
  // words that ask to change the open picture rather than draw a new one
  const EDIT_WORDS = /고쳐|고치|수정|바꿔|바꾸|변경|추가|지워|지우|없애|빼\s*줘|키워|줄여|\b(?:edit|modify|fix|change|add|remove|erase)\b/i;

  // [w, h] written in the request, or null
  function findSize(text) {
    const pairs = [...text.matchAll(/(-?\d+(?:\.\d+)?)\s*[xX×*]\s*(-?\d+(?:\.\d+)?)(?:\s*(px|픽셀))?/gi)];
    if (pairs.length) {
      const picked = pairs.findLast(m => m[3]) || pairs[pairs.length - 1];
      return [Number(picked[1]), Number(picked[2])];
    }
    const single = /(-?\d+(?:\.\d+)?)\s*(?:px|픽셀)/i.exec(text);
    if (single) {
      const n = Number(single[1]);
      return [n, n];
    }
    return null;
  }

  function parseSize(argument) {
    return findSize(argument) || [32, 32];
  }

  // how many commands to ask for: more room for bigger canvases and for frames
  function countRange(w, h, frames, edit) {
    if (edit) return [3, 24];
    const area = w * h;
    const [lo, hi] = area <= 256 ? [8, 20] : area <= 1024 ? [12, 30] : area <= 4096 ? [18, 44] : [24, 64];
    const k = frames > 1 ? Math.min(3, 1 + (frames - 1) * 0.4) : 1;
    return [Math.round(lo * k), Math.round(hi * k)];
  }

  const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function runs(row) {
    let out = '';
    for (let i = 0; i < row.length;) {
      let j = i;
      while (j < row.length && row[j] === row[i]) j++;
      out += (j - i > 1 ? j - i : '') + row[i];
      i = j;
    }
    return out;
  }

  // The current frame as text for an edit: a letter per colour, '.' transparent, one row per line.
  // Pictures above 48x48 use run lengths ("4.2a" = ....aa). '' when it would not fit in limit.
  function pictureText(pic, limit = MAP_LIMIT) {
    const { w, h } = pic;
    const codes = new Map();
    const rows = [];
    for (let y = 0; y < h; y++) {
      let row = '';
      for (let x = 0; x < w; x++) {
        const c = pic.get(x, y);
        if (!c) {
          row += '.';
          continue;
        }
        let k = codes.get(c);
        if (k === undefined) {
          if (codes.size >= LETTERS.length) return '';
          k = LETTERS[codes.size];
          codes.set(c, k);
        }
        row += k;
      }
      rows.push(row);
    }
    const rle = w * h > 48 * 48;
    const pad = String(h - 1).length;
    const palette = codes.size ? [...codes].map(([c, k]) => `${k}=${c}`).join(' ') : '(empty)';
    const frame = pic.count() > 1 ? ` (frame ${pic.cur + 1}/${pic.count()})` : '';
    const text = `Current picture${frame}: '.' transparent, ${rle ? 'run length like 4a=aaaa, ' : ''}row "y:" from y=0, x from 0 at the left.
Palette: ${palette}
${rows.map((r, y) => `${String(y).padStart(pad, '0')}:${rle ? runs(r) : r}`).join('\n')}`;
    return text.length > limit ? '' : text;
  }

  function request(argument, opts = {}) {
    let body = String(argument || '').trim();
    const pic = opts.editPic || null;
    let isEdit = false, auto = false, forcedNew = false;
    const em = EDIT_PREFIX.exec(body);
    const nm = em ? null : NEW_PREFIX.exec(body);
    if (em) {
      if (!pic) throw new Error('수정할 도트 그림 탭이 열려 있지 않습니다. 먼저 도트 그림 탭을 열어 주세요.');
      isEdit = true;
      body = body.slice(em[0].length).trim();
    } else if (nm) {
      forcedNew = true;
      body = body.slice(nm[0].length).trim();
    } else if (pic && !findSize(body) && EDIT_WORDS.test(body)) {
      isEdit = true;
      auto = true;
    }
    if (!body) {
      throw new Error(isEdit
        ? '수정할 내용을 입력해 주세요. 예: /dotmap edit 눈에 하이라이트 추가해줘'
        : '예시처럼 입력해 주세요. /dotmap 물고기를 32x32로 그려줘');
    }
    const [w, h] = isEdit ? [pic.w, pic.h] : parseSize(body);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > D.MAX_SIZE || h > D.MAX_SIZE) {
      throw new Error(`도트 그림은 가로와 세로 각각 1~${D.MAX_SIZE}점까지 가능합니다.`);
    }
    const fm = /(\d+)\s*(?:프레임|frames?)/i.exec(body);
    const frames = fm ? Math.max(1, Math.min(MAX_AI_FRAMES, Number(fm[1]))) : 1;
    const frameHint = frames > 1
      ? `\n[n,"frame","copy"] duplicates the current frame and moves to it ([n,"frame","blank"] for an empty one). ` +
        `Draw frame 1 completely first, then for each next frame (${frames} in all) add a copy and draw only what changes (erase with null).`
      : '';
    const map = isEdit ? pictureText(pic, opts.mapLimit) : '';
    const task = isEdit
      ? `Edit the existing ${w}x${h} pixel art shown in the attached image (gray checkerboard = transparent)${map ? ' and in the text map below' : ''}. ` +
        'Output ONLY the new/changed commands (keep untouched parts as is; use null color to erase pixels). Match its palette and style.'
      : `Draw pixel art now on transparent ${w}x${h}. Start with the main silhouette, then shading and details. ` +
        'Center it with a 1-2px margin, use strong contrast: 1px dark outline, 3-6 colors with a light and a shadow shade, light from the top left, no anti-aliasing. ' +
        `Keep the background transparent unless asked; for a background draw [n,"rect",color,0,0,${w - 1},${h - 1}] first. Use fill only inside a closed outline.`;
    const [lo, hi] = countRange(w, h, frames, isEdit);
    const prompt = `${task} Output only ${lo}-${hi} short JSON arrays, one per line.
Include short Korean stage labels. Number n consecutively from 1. Integer x=0..${w - 1}, y=0..${h - 1} from top left. Use "#RRGGBB" or null (erase). Formats:
[1,"stage","윤곽"]
[n,"ellipse","#FF8030",x1,y1,x2,y2] or rect (filled; add ,0 at end for outline) or line
[n,"poly","#FF8030",x1,y1,x2,y2,x3,y3,...] filled polygon/triangle
[n,"fill","#FF8030",x,y] flood fill
[n,"dots","#123456",x,y,x,y] one or more flat pairs${frameHint}
[n,"end"] required last
${map ? map + '\n' : ''}Use attached references if any. No explanations, markdown, file edits or shell. Subject:
${body}`;
    let notice = '';
    if (auto) {
      notice = "열린 그림을 고치는 요청으로 보고 수정 모드로 그립니다. 새 그림을 원하면 '/dotmap new …'처럼 입력하세요.";
    } else if (pic && !isEdit && !forcedNew && !findSize(body)) {
      notice = "새 그림을 만듭니다. 열린 그림을 고치려면 '/dotmap edit …'처럼 입력하세요.";
    }
    return { w, h, prompt, edit: isEdit, auto, frames, expected: Math.round((lo + hi) / 2), notice };
  }

  function normalizeColor(c) {
    if (c === null || c === '') return null;
    if (typeof c !== 'string') return undefined;
    const t = c.trim();
    if (/^(?:transparent|none)$/i.test(t)) return null;
    if (D.isColor(t)) return t.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(t)) {
      return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
    }
    if (/^#[0-9a-fA-F]{8}$/.test(t)) {
      return t.slice(7).toLowerCase() === '00' ? null : t.slice(0, 7).toLowerCase();
    }
    return undefined;
  }

  function isCompleteJsonLine(s) {
    const t = s.trim().replace(/,\s*$/, '');
    if (t.length < 2) return false;
    const open = t[0];
    const close = open === '[' ? ']' : open === '{' ? '}' : '';
    if (!close || t[t.length - 1] !== close) return false;
    let depth = 0, inStr = false, esc = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0 && i !== t.length - 1) return false;
        if (depth < 0) return false;
      }
    }
    return !inStr && depth === 0;
  }

  // JSON, or the same with the usual slips fixed (trailing commas, single quotes); undefined when unreadable
  function readJson(t) {
    try {
      return JSON.parse(t);
    } catch {
      let fixed = t.replace(/,\s*([\]}])/g, '$1');
      if (!fixed.includes('"')) fixed = fixed.replace(/'/g, '"');
      if (fixed === t) return undefined;
      try {
        return JSON.parse(fixed);
      } catch {
        return undefined;
      }
    }
  }

  function canonical(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    const keys = Object.keys(v).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }

  function snippet(raw) {
    const s = typeof raw === 'string' ? raw : String(JSON.stringify(raw));
    return s.length > 40 ? s.slice(0, 40) + '…' : s;
  }

  function polygon(points, filled) {
    const pts = [];
    const seen = new Set();
    const add = (x, y) => {
      const k = (y + 4096) * 8192 + (x + 4096);
      if (seen.has(k)) return;
      seen.add(k);
      pts.push([x, y]);
    };
    const n = points.length;
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const [x0, y0] = points[i];
      const [x1, y1] = points[(i + 1) % n];
      if (y0 < minY) minY = y0;
      if (y0 > maxY) maxY = y0;
      for (const [x, y] of D.line(x0, y0, x1, y1)) add(x, y);
    }
    if (!filled || minY > maxY) return pts;
    for (let y = minY; y <= maxY; y++) {
      const xs = [];
      for (let i = 0; i < n; i++) {
        const [x0, y0] = points[i];
        const [x1, y1] = points[(i + 1) % n];
        if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
          xs.push(x0 + ((y - y0) * (x1 - x0)) / (y1 - y0));
        }
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const l = Math.ceil(xs[i]);
        const r = Math.floor(xs[i + 1]);
        for (let x = l; x <= r; x++) add(x, y);
      }
    }
    return pts;
  }

  function parseFilled(val, fallback) {
    if (val === undefined) return fallback;
    if (typeof val === 'boolean') return val;
    if (val === 0 || val === 1) return Boolean(val);
    return undefined;
  }

  // Normalize compact streamed rows before applying the same validation used for object commands.
  function expand(row) {
    const [seq, op, a, b, c, d, e, f] = row;
    if (!OPS.has(op)) throw new Error(`알 수 없는 명령 "${String(op).slice(0, 20)}"`);
    if (op === 'stage' && row.length === 3) return { seq, op, name: a };
    if (op === 'end' && row.length === 2) return { seq, op };
    if (op === 'frame' && (row.length === 2 || row.length === 3)) {
      if (row.length === 2) return { seq, op, mode: 'blank' };
      if (typeof a === 'string') return { seq, op, mode: a };
      if (Number.isInteger(a)) return { seq, op, index: a };
    }
    if ((op === 'line' || op === 'ellipse' || op === 'rect') && (row.length === 7 || row.length === 8)) {
      const filled = op === 'line' ? false : parseFilled(f, true);
      if (filled !== undefined && (op !== 'line' || row.length === 7)) {
        return { seq, op, color: a, x1: b, y1: c, x2: d, y2: e, filled };
      }
    }
    if ((op === 'ellipse_outline' || op === 'rect_outline') && row.length === 7) {
      return { seq, op: op.replace('_outline', ''), color: a, x1: b, y1: c, x2: d, y2: e, filled: false };
    }
    if ((op === 'dot' || op === 'fill') && row.length === 5) return { seq, op, color: a, x: b, y: c };
    if ((op === 'dots' || op === 'poly' || op === 'poly_outline') && row.length <= 8195 && row.length % 2 === 1) {
      const points = [];
      for (let i = 3; i < row.length; i += 2) points.push([row[i], row[i + 1]]);
      if (op === 'dots') return { seq, op, color: a, points };
      return { seq, op: 'poly', color: a, points, filled: op === 'poly' };
    }
    throw new Error(`"${op}" 형식이 올바르지 않음`);
  }

  class Drawing {
    // opts.onFrameChange(): a frame was added or selected; opts.guardFill: skip a fill of the empty
    // background that leaks out through a gap in an outline (new pictures)
    constructor(pic, opts = {}) {
      this.pic = pic;
      this.onFrameChange = typeof opts.onFrameChange === 'function' ? opts.onFrameChange : null;
      this.guardFill = !!opts.guardFill;
      this.tail = new Map();
      this.messages = new Map();
      this.numbering = new Map();  // per message: the last number it used and its effective number
      this.commands = [];          // by number - 1; an empty slot is a number that has not come
      this.canon = [];
      this.next = 0;
      this.points = [];
      this.index = 0;
      this.count = 0;
      this.total = 0;
      this.stage = '그림 준비 중';
      this.stageIndex = -1;
      this.hasDrawn = false;
      this.frameOps = 0;
      this.ended = false;
      this.endSeq = 0;
      this.warnings = [];
      this._warned = new Set();
      this._skips = new Set();
    }

    get stages() {
      const out = [];
      for (const c of this.commands) if (c && c.op === 'stage') out.push(c.name);
      return out;
    }

    // how many commands were left out (bad, missing or leaking)
    get skipped() {
      return this._skips.size;
    }

    warn(text) {
      if (this._warned.has(text) || this._warned.size > 1000) return;
      this._warned.add(text);
      if (this.warnings.length < MAX_WARNINGS) this.warnings.push(text);
    }

    write(text, whole, id) {
      const prev = this.messages.get(id) || '';
      const next = whole ? text : prev + text;
      this.total += next.length - prev.length;
      if (this.total > 512 * 1024 || (!this.messages.has(id) && this.messages.size >= MAX_COMMANDS)) {
        throw new Error('그리기 응답이 너무 깁니다.');
      }
      this.messages.set(id, next);
      // Repeated snapshots typically append a few characters to a long prefix.
      // A changed snapshot is read again from its start (same numbers, same commands).
      const chunk = !whole ? text : next.startsWith(prev) ? next.slice(prev.length) : null;
      if (chunk === null) this.numbering.delete(id);
      const lines = (chunk === null ? next : (this.tail.get(id) || '') + chunk).split('\n');
      const last = lines.pop();
      // Start a complete compact or object command even if the newline arrives later.
      if (isCompleteJsonLine(last)) {
        lines.push(last);
        this.tail.delete(id);
      } else {
        this.tail.set(id, last);
      }
      for (const line of lines) this.parse(line.trim(), id);
    }

    // final: the line is the unfinished end of an answer
    parse(line, id = '', final = false) {
      if (!line || /^```/.test(line) || line === '[' || line === ']' || line === '],') return;
      const trimmed = line.replace(/,\s*$/, '');
      if (trimmed[0] !== '[' && trimmed[0] !== '{') return; // ignore conversational prose lines
      let value = readJson(trimmed);
      // the first or last row of one big array spread over lines: [[1,"stage","윤곽"], … [9,"end"]]
      if (value === undefined && /^\[\s*\[/.test(trimmed)) value = readJson(trimmed.replace(/^\[\s*/, ''));
      if (value === undefined && /\]\s*\]$/.test(trimmed)) value = readJson(trimmed.replace(/\]\s*$/, ''));
      if (value === undefined) {
        // Ignore prose labels wrapped in brackets like "[단계 1] 윤곽"
        if (trimmed[0] === '[' && !/^\[\s*-?\d/.test(trimmed)) return;
        const m = /^\[\s*(\d+)\s*,/.exec(trimmed);
        const reason = final ? '끝이 잘린 마지막 줄' : '읽을 수 없는 줄';
        if (!m) {
          this._skip(0, reason, trimmed);
          return;
        }
        const skipKey = 'skip:' + snippet(trimmed);
        this._take(Number(m[1]), id, { keyAt: () => skipKey, apply: s => this._skip(s, reason, trimmed) });
        return;
      }
      // several commands on one line: [[1,"stage","윤곽"],[2,"rect",...]]
      if (Array.isArray(value) && value.length && value.every(Array.isArray)) {
        for (const row of value) this._accept(row, id);
        return;
      }
      this._accept(value, id);
    }

    // Numbers a command and puts it in place. The AI's own number n is moved on when the AI starts
    // counting again inside one message. A number going back whose command is already there is held
    // as a repeat (nothing new); the first one that differs shows the block was new after all, and
    // the held ones go in with it after what the message had.
    // item: { keyAt(s): its key were it number s, apply(s): puts it at number s }
    _take(n, id, item) {
      let st = this.numbering.get(id);
      if (!st) {
        st = { raw: 0, top: 0, shift: 0, shifts: [0], held: null };
        this.numbering.set(id, st);
      }
      const same = s => n + s >= 1 && this.canon[n + s - 1] === item.keyAt(n + s);
      if (n <= st.raw) {
        st.held = null;                        // (all that was held matched: a true repeat)
        st.raw = n;
        const again = st.shifts.find(same);
        if (again !== undefined) {
          st.shift = again;
          st.held = [{ n, item }];
          return;
        }
        this._restart(st, n);
      } else if (st.held) {
        st.raw = n;
        if (same(st.shift)) {
          st.held.push({ n, item });
          return;
        }
        const held = st.held;
        st.held = null;
        this._restart(st, held[0].n);
        for (const h of held) this._put(st, h.n, h.item);
      }
      st.raw = n;
      this._put(st, n, item);
    }

    _restart(st, n) {
      st.shift = st.top + 1 - n;
      st.shifts.push(st.shift);
      this.warn('AI가 번호를 처음부터 다시 매겨 이어서 그렸습니다.');
    }

    _put(st, n, item) {
      const seq = n + st.shift;
      if (seq > MAX_COMMANDS) {
        this.warn(`명령이 ${MAX_COMMANDS}개를 넘어 나머지는 무시했습니다.`);
        return;
      }
      st.top = Math.max(st.top, seq);
      item.apply(seq);
    }

    _accept(raw, id) {
      if (!raw || typeof raw !== 'object') return;
      const n = Array.isArray(raw) ? raw[0] : raw.seq;
      if (!Number.isInteger(n) || n < 1) {
        this._skip(0, '번호가 없음', raw);
        return;
      }
      let norm = null, reason = '';
      try {
        let c = Array.isArray(raw) ? expand(raw) : raw;
        if (c.op === 'rect_outline' || c.op === 'ellipse_outline' || c.op === 'poly_outline') {
          c = { ...c, op: c.op.replace('_outline', ''), filled: false };
        }
        if (!OPS.has(c.op)) throw new Error(`알 수 없는 명령 "${String(c.op).slice(0, 20)}"`);
        norm = this._validate({ ...c, seq: 0 });
      } catch (err) {
        reason = err.message;
      }
      if (norm) {
        const keyAt = s => canonical({ ...norm, seq: s });
        this._take(n, id, { keyAt, apply: s => this._place({ ...norm, seq: s }, keyAt(s)) });
      } else {
        const skipKey = 'skip:' + snippet(raw);
        this._take(n, id, { keyAt: () => skipKey, apply: s => this._skip(s, reason, raw) });
      }
    }

    _skip(seq, reason, raw) {
      const text = snippet(raw);
      const key = seq ? `${seq}` : `?${text}`;
      if (seq) {
        const old = this.canon[seq - 1];
        if (old !== undefined) {
          // a command that already came (and is now cut short or garbled) stays as it was
          if (!old.startsWith('skip:') && old !== LATE) return;
        }
        if (!this._place({ seq, op: 'skip' }, 'skip:' + text)) return;
      }
      if (this._skips.has(key)) return;
      this._skips.add(key);
      this.warn(`${seq ? seq + '번 ' : ''}명령을 건너뛰었습니다(${reason}): ${text}`);
    }

    // puts a command at its number; false when it is left out
    _place(norm, key) {
      const i = norm.seq - 1;
      const old = this.canon[i];
      if (old !== undefined) {
        // a garbled command that comes right (a later snapshot) before it is played replaces the skip
        const fixed = old.startsWith('skip:') && !key.startsWith('skip:') && i >= this.next;
        if (!fixed) {
          if (old === LATE) this.warn(`${norm.seq}번 명령이 너무 늦게 와서 건너뛰었습니다.`);
          else if (old !== key && !key.startsWith('skip:')) this.warn(`${norm.seq}번 명령이 다르게 다시 와서 처음 것을 유지했습니다.`);
          return false;
        }
        this._skips.delete(`${norm.seq}`);
        const k = this.warnings.findIndex(t => t.startsWith(`${norm.seq}번 명령을 건너뛰었습니다`));
        if (k >= 0) {
          this._warned.delete(this.warnings[k]);
          this.warnings.splice(k, 1);
        }
      }
      if (this.ended && norm.seq > this.endSeq) {
        this.warn('종료 표시 뒤에 온 명령은 무시했습니다.');
        return false;
      }
      while (this.commands.length < i) {
        this.commands.push(undefined);
        this.canon.push(undefined);
      }
      this.commands[i] = norm;
      this.canon[i] = key;
      if (norm.op === 'end') {
        this.ended = true;
        this.endSeq = norm.seq;
      } else if (norm.op !== 'stage' && norm.op !== 'skip') {
        this.hasDrawn = true;
      }
      return true;
    }

    _validate(c) {
      const { w, h } = this.pic;
      // whole numbers; 3.5 becomes 4 (a model sometimes writes halves)
      const num = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) + 0 : NaN);
      const inRange = (x, y) => Number.isInteger(x) && Number.isInteger(y) && x >= -w && x <= w * 2 && y >= -h && y <= h * 2;
      const pointsOf = ps => ps.map(p => (Array.isArray(p) && p.length === 2 ? [num(p[0]), num(p[1])] : [NaN, NaN]));
      const bad = '좌표가 잘못되었거나 그림 밖으로 너무 벗어남';
      if (c.op === 'end') return { seq: c.seq, op: 'end' };
      if (c.op === 'stage') {
        if (typeof c.name === 'string' && c.name.length <= 80) return { seq: c.seq, op: 'stage', name: c.name };
        throw new Error('단계 이름이 잘못됨');
      }
      if (c.op === 'frame') {
        const mode = c.mode === 'dup' ? 'copy' : c.mode;
        if (c.index !== undefined) {
          if (Number.isInteger(c.index) && c.index >= 1 && c.index <= MAX_AI_FRAMES) {
            return { seq: c.seq, op: 'frame', index: c.index };
          }
        } else if (mode === undefined || mode === 'blank' || mode === 'copy') {
          return { seq: c.seq, op: 'frame', mode: mode || 'blank' };
        }
        throw new Error('프레임 지정이 잘못됨');
      }
      const color = normalizeColor(c.color);
      if (color === undefined) throw new Error(`색 "${snippet(c.color)}"을 알 수 없음`);
      if (c.op === 'dot' || c.op === 'fill') {
        const x = num(c.x), y = num(c.y);
        if (inRange(x, y)) return { seq: c.seq, op: c.op, color, x, y };
      } else if (c.op === 'dots') {
        if (!Array.isArray(c.points) || c.points.length === 0 || c.points.length > 4096) throw new Error('점 목록이 잘못됨');
        const points = pointsOf(c.points);
        if (points.every(p => inRange(p[0], p[1]))) return { seq: c.seq, op: 'dots', color, points };
      } else if (c.op === 'poly') {
        const filled = parseFilled(c.filled, true);
        if (filled === undefined || !Array.isArray(c.points) || c.points.length < 3 || c.points.length > 64) {
          throw new Error('다각형은 꼭짓점 3~64개가 필요함');
        }
        const points = pointsOf(c.points);
        if (points.every(p => inRange(p[0], p[1]))) return { seq: c.seq, op: 'poly', color, points, filled };
      } else if (c.op === 'line' || c.op === 'rect' || c.op === 'ellipse') {
        const filled = c.op === 'line' ? false : parseFilled(c.filled, false);
        if (filled === undefined) throw new Error('채움 값이 잘못됨');
        const x1 = num(c.x1), y1 = num(c.y1), x2 = num(c.x2), y2 = num(c.y2);
        if (inRange(x1, y1) && inRange(x2, y2)) return { seq: c.seq, op: c.op, color, x1, y1, x2, y2, filled };
      }
      throw new Error(bad);
    }

    // The answer is over: reads what is left of each message. Throws only when nothing can be drawn.
    seal({ allowIncomplete = false } = {}) {
      for (const [id, line] of this.tail) this.parse(line.trim(), id, true);
      this.tail.clear();
      if (!this.hasDrawn) {
        const why = this.warnings.length ? ` (${this.warnings[0]})` : '';
        throw new Error(`AI가 올바른 그리기 명령을 보내지 않았습니다. 다시 시도해 주세요.${why}`);
      }
      if (!this.ended) {
        if (allowIncomplete) return { ended: false, incomplete: true };
        throw new Error('그리기 응답이 끝까지 도착하지 않았습니다.');
      }
      return { ended: true, incomplete: false };
    }

    get waiting() {
      return this.next >= this.commands.length && this.index >= this.points.length;
    }

    // about how many points are still to be drawn from what has come (for the playback speed)
    estimateRemaining() {
      const { w, h } = this.pic;
      const all = w * h;
      const clip = n => Math.min(Math.ceil(n), all);
      let n = this.points.length - this.index;
      for (let i = this.next; i < this.commands.length; i++) {
        const c = this.commands[i];
        if (!c) continue;
        if (c.op === 'dot') n += 1;
        else if (c.op === 'dots') n += c.points.length;
        else if (c.op === 'fill') n += clip(all / 4);
        else if (c.op === 'line') n += Math.max(Math.abs(c.x2 - c.x1), Math.abs(c.y2 - c.y1)) + 1;
        else if (c.op === 'rect' || c.op === 'ellipse') {
          const bw = Math.abs(c.x2 - c.x1) + 1, bh = Math.abs(c.y2 - c.y1) + 1;
          n += c.filled ? clip(bw * bh * (c.op === 'ellipse' ? 0.79 : 1)) : clip(2 * (bw + bh));
        } else if (c.op === 'poly') {
          const xs = c.points.map(p => p[0]), ys = c.points.map(p => p[1]);
          const bw = Math.max(...xs) - Math.min(...xs) + 1, bh = Math.max(...ys) - Math.min(...ys) + 1;
          n += c.filled ? clip(bw * bh / 2) : clip(2 * (bw + bh));
        }
      }
      return n;
    }

    // Expand one command at a time. A flood fill must see every preceding point.
    step(budget, showStages = false) {
      const before = this.count;
      while (budget > 0 && !this.waiting) {
        if (this.index >= this.points.length) {
          // Give the last strokes of this stage their own frame, even when
          // several short stages arrived together in a single response.
          const peek = this.commands[this.next];
          if (showStages && this.count > before && peek && (peek.op === 'stage' || peek.op === 'frame')) return true;
          const i = this.next++;
          const c = this.commands[i];
          if (!c) {
            // a number the AI skipped: later commands are already here
            this.canon[i] = LATE;
            this._skips.add(`${i + 1}`);
            this.warn(`${i + 1}번 명령이 오지 않아 건너뛰었습니다.`);
            continue;
          }
          if (c.op === 'end' || c.op === 'skip') continue;
          if (c.op === 'stage') {
            this.stage = c.name;
            this.stageIndex++;
            continue;
          }
          if (c.op === 'frame') {
            this._applyFrame(c);
            continue;
          }
          const pts = this._pointsOf(c);
          if (this.count + pts.length > MAX_POINTS) throw new Error('그리기 작업량이 너무 많습니다.');
          this.points = pts;
          this.color = c.color;
          this.index = 0;
          if (!this.points.length) continue;
        }
        const [x, y] = this.points[this.index++];
        this.pic.set(x, y, this.color);
        this.cursor = [x, y];
        this.count++;
        budget--;
      }
      return false;
    }

    _pointsOf(c) {
      const pic = this.pic;
      const inside = ([x, y]) => pic.inside(x, y);
      if (c.op === 'dot') return pic.inside(c.x, c.y) ? [[c.x, c.y]] : [];
      if (c.op === 'dots') return c.points.filter(inside);
      if (c.op === 'poly') return polygon(c.points, !!c.filled).filter(inside);
      if (c.op !== 'fill') return D[c.op](c.x1, c.y1, c.x2, c.y2, !!c.filled).filter(inside);
      const fx = Math.max(0, Math.min(pic.w - 1, c.x));
      const fy = Math.max(0, Math.min(pic.h - 1, c.y));
      if (Math.abs(c.x - fx) > 2 || Math.abs(c.y - fy) > 2) return [];
      const pts = D.area(pic, fx, fy);
      // An empty region that reaches the edge (but is not the whole canvas) is the background:
      // the outline the fill was meant for has a gap.
      if (this.guardFill && pic.get(fx, fy) === null && pts.length < pic.w * pic.h &&
          pts.some(([x, y]) => x === 0 || y === 0 || x === pic.w - 1 || y === pic.h - 1)) {
        this._skips.add(`${c.seq}`);
        this.warn(`${c.seq}번 채우기가 윤곽 틈으로 배경까지 번져 건너뛰었습니다.`);
        return [];
      }
      return pts;
    }

    _applyFrame(c) {
      if (this.frameOps >= MAX_AI_FRAMES) return;
      if (this.pic.isRecording()) this.pic.commit();
      if (c.index !== undefined) {
        const idx = c.index - 1;
        if (idx >= 0 && idx < this.pic.count()) this.pic.select(idx);
      } else if (this.pic.count() < MAX_AI_FRAMES) {
        this.pic.addFrame(c.mode === 'copy');
        this.frameOps++;
      }
      this.pic.begin();
      if (this.onFrameChange) this.onFrameChange();
    }
  }

  const api = { request, parseSize, pictureText, Drawing, polygon, normalizeColor };
  if (typeof module === 'object') module.exports = api;
  else root.SofiaDotAI = api;
})(globalThis);
