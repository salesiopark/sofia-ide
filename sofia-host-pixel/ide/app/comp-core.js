// Composite-object ("ani") editor core: the rules of the model of `ani-<name>.json`, with no page and no disk in it, so
// that `node --test core/test` can run them. The same file is a plain script in the IDE's page (global SofiaCompCore)
// and a module in Node. The design is in 복합개체편집기-계획.md.
//
//   - the model of a file (parse / serialize), its checks
//   - the tree of parts (group, image, sprite, shape) and its operations
//   - the clips: tracks of keys, the pose at a frame, the transform of a part (the host's order: scale, turn, move)
//   - the compile of a clip to what the pixel host runs (one `shift` per part, one clock group for what happens at a
//     frame), and the `.sf` class module that is exported
//
// Time is whole frames at the file's `fps` (the project's FPS): the host rounds a step to whole frames (and carries
// the rest to the next step), so only keys on frames are exact. Coordinates: x right, y down, points of the pixel
// host; angles in degrees, clockwise.
'use strict';

(function (root) {
  const MAX_PARTS = 64;
  const MAX_DEPTH = 8;
  const MAX_CLIPS = 32;
  const MAX_KEYS = 256;
  const MAX_LENGTH = 3600;                 // frames of one clip
  const MAX_SIDE = 4096;
  const MAX_POINTS = 128;
  const NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
  const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
  const DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
  const RESERVED = new Set([
    'main', 'config', 'conf', 'lib', 'pixel', 'px', 'sim', 'math', 'str', 'list', 'dict', 'os', 'io', 'json', 'sys', 'bit', 'file', 'global', 'ani',
    'if', 'else', 'elseif', 'then', 'end', 'for', 'while', 'do', 'in', 'break', 'continue', 'func', 'return', 'class',
    'let', 'const', 'import', 'as', 'and', 'or', 'not', 'true', 'false', 'nil', 'super', 'self',
    'con', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  ]);
  const TYPES = ['group', 'image', 'sprite', 'shape'];
  const CONT = ['x', 'y', 'rot', 'scaleX', 'scaleY', 'alpha'];          // properties that go smoothly between keys
  const DISC = ['visible', 'seq'];                                      // what happens at a frame (the clip's markers too)
  const EASES = ['linear', 'in', 'out', 'inout', 'step'];
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const HEADER = '-- 복합개체 편집기가 만든 모듈입니다. 고치지 말고 편집기에서 다시 내보내세요.';
  const SETTER = { x: 'setX', y: 'setY', rot: 'setRot', scaleX: 'setScaleX', scaleY: 'setScaleY', alpha: 'setAlpha' };

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  // a file name the folder can hold and here() accepts, or the problem (Korean)
  const fileProblem = (n) => (typeof n === 'string' && FILE_RE.test(n) && !DEVICE_RE.test(n) && !/[. ]$/.test(n) ? null : '폴더 안에 둘 수 있는 파일 이름(영문·숫자·_ . -)이 아닙니다.');
  const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

  // a number as Sofia source: at most 4 decimals, no exponent, never -0
  function fmt(v) {
    const s = String(+Number(v).toFixed(4));
    return s === '-0' ? '0' : s;
  }

  // ---------------------------------------------------------------- names

  // a module/part name problem as a Korean message, or null
  function nameProblem(name, what) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      return `${what}은(는) 영문 소문자로 시작하고 소문자·숫자·_ 로 24자까지여야 합니다(예: hero, arm_r).`;
    }
    if (RESERVED.has(name)) {
      return `${what} '${name}'은(는) 예약어라서 쓸 수 없습니다.`;
    }
    return null;
  }

  // the module name of an `ani-<name>.json` file name (null when it is not one)
  function moduleNameOf(file) {
    const base = String(file).slice(Math.max(String(file).lastIndexOf('/'), String(file).lastIndexOf('\\')) + 1);
    const m = /^ani-([a-z][a-z0-9_]{0,23})\.json$/.exec(base);
    return m && !nameProblem(m[1], '이름') ? m[1] : null;
  }

  const className = (name) => name.split('_').filter(Boolean).map((s) => s[0].toUpperCase() + s.slice(1)).join('') || 'Ani';

  // ---------------------------------------------------------------- the model

  function defaultModel(name, fps) {
    return { version: 1, name: name || 'ani', fps: fps || 60, parts: [], clips: [] };
  }

  const clone = (v) => JSON.parse(JSON.stringify(v));

  function basePart(type, id) {
    const p = { id, type, parent: null, x: 0, y: 0, rot: 0, scaleX: 1, scaleY: 1, alpha: 1, visible: true };
    if (type !== 'group') {
      p.anchor = [0.5, 0.5];
    }
    return p;
  }

  // a new part (not yet in a model). extra: { file, ... } the type's own fields
  function newPart(type, id, extra) {
    return Object.assign(basePart(type, id), extra || {});
  }

  function checkAnims(list, n, what) {
    if (!Array.isArray(list) || list.length > 64) {
      return `${what}: anims가 64개까지의 목록이 아닙니다.`;
    }
    for (const a of list) {
      if (!a || typeof a.name !== 'string' || !/^[\p{L}\p{N}_.-]{1,24}$/u.test(a.name) || !Array.isArray(a.frames) || a.frames.length < 1 ||
        a.frames.length > 256 || !a.frames.every((f) => isInt(f, 0, Math.max(0, n - 1))) || !isNum(a.time) || a.time <= 0 || a.time > 3600 ||
        !isInt(a.loops === undefined ? 0 : a.loops, 0, 999)) {
        return `${what}: 애니메이션 '${a && a.name}'의 모양이 맞지 않습니다.`;
      }
    }
    return null;
  }

  function checkPart(p, i) {
    const w = `부품 ${i}(${p && p.id})`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return `${w}가 { } 가 아닙니다.`;
    }
    const np = nameProblem(p.id, '부품 이름');
    if (np) {
      return `${w}: ${np}`;
    }
    if (!TYPES.includes(p.type)) {
      return `${w}: type이 ${TYPES.join(', ')} 중 하나가 아닙니다.`;
    }
    if (p.parent !== null && typeof p.parent !== 'string') {
      return `${w}: parent가 이름이나 null이 아닙니다.`;
    }
    for (const k of CONT) {
      if (!isNum(p[k]) || Math.abs(p[k]) > 1e6) {
        return `${w}: ${k}가 숫자가 아닙니다.`;
      }
    }
    if (p.alpha < 0 || p.alpha > 1) {
      return `${w}: alpha가 0~1이 아닙니다.`;
    }
    if (typeof p.visible !== 'boolean') {
      return `${w}: visible이 true/false가 아닙니다.`;
    }
    if (p.type !== 'group') {
      if (!Array.isArray(p.anchor) || p.anchor.length !== 2 || !p.anchor.every(isNum) || p.anchor.some((a) => a < -4 || a > 5)) {
        return `${w}: anchor가 [ax, ay]가 아닙니다.`;
      }
      if (fileProblem(p.file)) {
        return `${w}: file이 폴더 안의 파일 이름이 아닙니다.`;
      }
    }
    if (p.type === 'sprite') {
      if (!isInt(p.fw, 1, MAX_SIDE) || !isInt(p.fh, 1, MAX_SIDE) || !isInt(p.n, 1, 1024) || !isInt(p.cols === undefined ? 0 : p.cols, 0, 1024)) {
        return `${w}: fw, fh, n이 맞지 않습니다.`;
      }
      const ap = checkAnims(p.anims, p.n, w);
      if (ap) {
        return ap;
      }
      if (p.seq !== null && p.seq !== undefined && !p.anims.some((a) => a.name === p.seq)) {
        return `${w}: seq '${p.seq}'이(가) 시트의 애니메이션에 없습니다.`;
      }
    }
    if (p.type === 'shape') {
      if (!Array.isArray(p.points) || p.points.length < 3 || p.points.length > MAX_POINTS ||
        !p.points.every((q) => Array.isArray(q) && q.length === 2 && isNum(q[0]) && isNum(q[1]) && Math.abs(q[0]) <= MAX_SIDE && Math.abs(q[1]) <= MAX_SIDE)) {
        return `${w}: points가 3~${MAX_POINTS}개의 [x, y] 목록이 아닙니다.`;
      }
      if (typeof p.color !== 'string' || !COLOR_RE.test(p.color)) {
        return `${w}: color가 #rrggbb가 아닙니다.`;
      }
    }
    return null;
  }

  function trackProblem(model, clip, t, ti) {
    const w = `클립 ${clip.name}의 트랙 ${ti}`;
    if (!t || typeof t !== 'object') {
      return `${w}가 { } 가 아닙니다.`;
    }
    const p = model.parts.find((q) => q.id === t.part);
    if (!p) {
      return `${w}: 부품 '${t.part}'이(가) 없습니다.`;
    }
    if (!CONT.includes(t.prop) && !DISC.includes(t.prop)) {
      return `${w}: prop '${t.prop}'을(를) 모릅니다.`;
    }
    if (t.prop === 'seq' && p.type !== 'sprite') {
      return `${w}: seq는 sprite 부품에만 씁니다.`;
    }
    if (!Array.isArray(t.keys) || t.keys.length < 1 || t.keys.length > MAX_KEYS) {
      return `${w}: keys가 1~${MAX_KEYS}개의 목록이 아닙니다.`;
    }
    let last = -1;
    for (const k of t.keys) {
      if (!k || !isInt(k.f, 0, clip.length) || k.f <= last) {
        return `${w}: 키의 f는 0~${clip.length}의 정수이고 앞의 키보다 커야 합니다.`;
      }
      last = k.f;
      if (CONT.includes(t.prop)) {
        if (!isNum(k.v) || (t.prop === 'alpha' && (k.v < 0 || k.v > 1)) || Math.abs(k.v) > 1e6) {
          return `${w}: 키 ${k.f}의 값이 맞지 않습니다.`;
        }
        if (k.ease !== undefined && !EASES.includes(k.ease)) {
          return `${w}: 키 ${k.f}의 ease가 ${EASES.join(', ')} 중 하나가 아닙니다.`;
        }
      } else if (t.prop === 'visible') {
        if (typeof k.v !== 'boolean') {
          return `${w}: 키 ${k.f}의 값이 true/false가 아닙니다.`;
        }
      } else if (t.prop === 'seq') {
        if (k.v !== null && !p.anims.some((a) => a.name === k.v)) {
          return `${w}: 키 ${k.f}의 애니메이션 '${k.v}'이(가) 시트에 없습니다.`;
        }
        if (k.loops !== undefined && !isInt(k.loops, 0, 999)) {
          return `${w}: 키 ${k.f}의 loops가 0~999가 아닙니다.`;
        }
      }
    }
    return null;
  }

  // the problems of a model as Korean messages (an empty list when it is sound)
  function problems(model) {
    const out = [];
    const m = model;
    if (!m || typeof m !== 'object') {
      return ['모델이 없습니다.'];
    }
    const np = nameProblem(m.name, '이름');
    if (np) {
      out.push(np);
    }
    if (!isInt(m.fps, 1, 240)) {
      out.push('fps가 1~240의 정수가 아닙니다.');
    }
    if (!Array.isArray(m.parts) || m.parts.length > MAX_PARTS) {
      out.push(`parts가 ${MAX_PARTS}개까지의 목록이 아닙니다.`);
      return out;
    }
    const ids = new Set();
    m.parts.forEach((p, i) => {
      const pr = checkPart(p, i);
      if (pr) {
        out.push(pr);
      } else if (ids.has(p.id)) {
        out.push(`부품 이름 '${p.id}'이(가) 겹칩니다.`);
      }
      if (p && typeof p.id === 'string') {
        ids.add(p.id);
      }
    });
    if (out.length > 0) {
      return out;
    }
    for (const p of m.parts) {
      if (p.parent !== null) {
        const par = m.parts.find((q) => q.id === p.parent);
        if (!par) {
          out.push(`부품 '${p.id}'의 부모 '${p.parent}'이(가) 없습니다.`);
        } else if (par.type !== 'group') {
          out.push(`부품 '${p.id}'의 부모 '${p.parent}'은(는) group이 아닙니다(group만 자식을 담습니다).`);
        }
      }
      let d = 0;
      let q = p;
      while (q && q.parent !== null && d <= MAX_DEPTH + 1) {
        q = m.parts.find((r) => r.id === q.parent);
        d++;
      }
      if (d > MAX_DEPTH) {
        out.push(`부품 '${p.id}'이(가) ${MAX_DEPTH}단보다 깊거나 부모가 돌고 있습니다.`);
      }
    }
    if (out.length > 0) {
      return out;
    }
    if (!Array.isArray(m.clips) || m.clips.length > MAX_CLIPS) {
      out.push(`clips가 ${MAX_CLIPS}개까지의 목록이 아닙니다.`);
      return out;
    }
    const names = new Set();
    for (const c of m.clips) {
      if (!c || typeof c !== 'object') {
        out.push('클립이 { } 가 아닙니다.');
        continue;
      }
      const cp = nameProblem(c.name, '클립 이름');
      if (cp) {
        out.push(cp);
      } else if (names.has(c.name)) {
        out.push(`클립 이름 '${c.name}'이(가) 겹칩니다.`);
      }
      names.add(c.name);
      if (!isInt(c.length, 1, MAX_LENGTH)) {
        out.push(`클립 ${c.name}: length가 1~${MAX_LENGTH}의 정수(프레임)가 아닙니다.`);
        continue;
      }
      if (typeof c.loop !== 'boolean') {
        out.push(`클립 ${c.name}: loop가 true/false가 아닙니다.`);
      }
      if (!Array.isArray(c.tracks)) {
        out.push(`클립 ${c.name}: tracks가 목록이 아닙니다.`);
        continue;
      }
      const markers = c.markers === undefined ? [] : c.markers;
      if (!Array.isArray(markers) || markers.length > MAX_KEYS) {
        out.push(`클립 ${c.name}: markers가 ${MAX_KEYS}개까지의 목록이 아닙니다.`);
      } else {
        for (const mk of markers) {
          if (!mk || !isInt(mk.f, 0, c.length - 1) || typeof mk.name !== 'string' || !/^[\p{L}\p{N}_.-]{1,24}$/u.test(mk.name)) {
            out.push(`클립 ${c.name}: 이름표는 { f: 0~${c.length - 1}, name: 글자·숫자·_ . - 24자까지 } 입니다.`);
            break;
          }
        }
      }
      const seen = new Set();
      c.tracks.forEach((t, ti) => {
        const tp = trackProblem(m, c, t, ti);
        if (tp) {
          out.push(tp);
        } else if (seen.has(`${t.part}.${t.prop}`)) {
          out.push(`클립 ${c.name}: 트랙 ${t.part}.${t.prop}이(가) 겹칩니다.`);
        }
        seen.add(`${t.part}.${t.prop}`);
      });
    }
    return out;
  }

  // text of a file -> { model } or { error }. A model that is not sound is an error (the first problem).
  function parseModel(text) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return { error: `JSON이 아닙니다: ${e.message}` };
    }
    if (j === null || typeof j !== 'object' || Array.isArray(j)) {
      return { error: '파일의 맨 바깥이 { } 이어야 합니다.' };
    }
    if (j.version !== 1) {
      return { error: `알 수 없는 version입니다(${JSON.stringify(j.version)}). 1만 읽을 수 있습니다.` };
    }
    if (Array.isArray(j.clips)) {
      for (const c of j.clips) {
        if (c && Array.isArray(c.tracks)) {
          for (const t of c.tracks) {
            if (t && Array.isArray(t.keys)) {
              t.keys.sort((a, b) => a.f - b.f);
            }
          }
        }
      }
    }
    const p = problems(j);
    if (p.length > 0) {
      return { error: p[0] };
    }
    return { model: normalize(j) };
  }

  // the model with every optional field filled in the same order (so that serialize is stable)
  function normalize(j) {
    const m = { version: 1, name: j.name, fps: j.fps, parts: [], clips: [] };
    for (const p of j.parts) {
      const q = basePart(p.type, p.id);
      Object.assign(q, clone(p));
      if (p.type === 'sprite') {
        q.cols = p.cols || 0;
        q.seq = p.seq === undefined ? null : p.seq;
        q.anims = clone(p.anims).map((a) => ({ name: a.name, frames: a.frames, time: a.time, loops: a.loops || 0 }));
      }
      m.parts.push(q);
    }
    for (const c of j.clips) {
      m.clips.push({
        name: c.name, length: c.length, loop: c.loop,
        markers: (c.markers || []).map((k) => ({ f: k.f, name: k.name })).sort((a, b) => a.f - b.f),
        tracks: c.tracks.map((t) => ({ part: t.part, prop: t.prop, keys: t.keys.map((k) => clone(k)) })),
      });
    }
    return m;
  }

  function serialize(model) {
    return `${JSON.stringify(model, null, 1)}\n`;
  }

  // ---------------------------------------------------------------- the tree

  const partOf = (model, id) => model.parts.find((p) => p.id === id) || null;
  const childrenOf = (model, id) => model.parts.filter((p) => p.parent === id);

  function depthOf(model, id) {
    let d = 0;
    let p = partOf(model, id);
    while (p && p.parent !== null) {
      p = partOf(model, p.parent);
      d++;
    }
    return d;
  }

  function isInside(model, id, ancestor) {
    let p = partOf(model, id);
    while (p) {
      if (p.id === ancestor) {
        return true;
      }
      p = p.parent === null ? null : partOf(model, p.parent);
    }
    return false;
  }

  // the parts as a flat list in drawing order (a parent, then its children), with depth
  function flatTree(model) {
    const out = [];
    const walk = (parent, depth) => {
      for (const p of childrenOf(model, parent)) {
        out.push({ part: p, depth });
        if (p.type === 'group') {
          walk(p.id, depth + 1);
        }
      }
    };
    walk(null, 0);
    return out;
  }

  // a free name like base, base_2, ... (base made a legal name first)
  function uniqueId(model, base, taken) {
    let b = String(base || 'part').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '');
    if (b === '') {
      b = 'part';
    }
    b = b.slice(0, 20);
    const used = (n) => model.parts.some((p) => p.id === n) || (taken && taken.has(n)) || RESERVED.has(n);
    if (!used(b)) {
      return b;
    }
    for (let i = 2; i < 1000; i++) {
      if (!used(`${b}_${i}`)) {
        return `${b}_${i}`;
      }
    }
    return `${b}_x`;
  }

  // adds part p (made by newPart) under `parent` (a group id or null); { ok } or { error }
  function addPart(model, p, parent) {
    if (model.parts.length >= MAX_PARTS) {
      return { error: `부품은 ${MAX_PARTS}개까지입니다.` };
    }
    if (parent !== null && parent !== undefined) {
      const par = partOf(model, parent);
      if (!par || par.type !== 'group') {
        return { error: '부품은 묶음(group) 안에만 넣을 수 있습니다.' };
      }
      if (depthOf(model, parent) + 1 >= MAX_DEPTH) {
        return { error: `묶음은 ${MAX_DEPTH}단까지입니다.` };
      }
    }
    p.parent = parent === undefined ? null : parent;
    const pr = checkPart(p, model.parts.length);
    if (pr) {
      return { error: pr };
    }
    if (partOf(model, p.id)) {
      return { error: `부품 이름 '${p.id}'이(가) 겹칩니다.` };
    }
    model.parts.push(p);
    return { ok: true };
  }

  // removes a part and everything inside it, and their tracks
  function removePart(model, id) {
    const gone = new Set(model.parts.filter((p) => isInside(model, p.id, id)).map((p) => p.id));
    model.parts = model.parts.filter((p) => !gone.has(p.id));
    for (const c of model.clips) {
      c.tracks = c.tracks.filter((t) => !gone.has(t.part));
    }
    return [...gone];
  }

  function renamePart(model, id, to) {
    const np = nameProblem(to, '부품 이름');
    if (np) {
      return { error: np };
    }
    if (to !== id && partOf(model, to)) {
      return { error: `부품 이름 '${to}'이(가) 이미 있습니다.` };
    }
    const p = partOf(model, id);
    if (!p) {
      return { error: `부품 '${id}'이(가) 없습니다.` };
    }
    for (const q of model.parts) {
      if (q.parent === id) {
        q.parent = to;
      }
    }
    for (const c of model.clips) {
      for (const t of c.tracks) {
        if (t.part === id) {
          t.part = to;
        }
      }
    }
    p.id = to;
    return { ok: true };
  }

  // moves part `id` under `parent` (a group id or null), before the part `before` (null: last); the local values stay
  function movePart(model, id, parent, before) {
    const p = partOf(model, id);
    if (!p) {
      return { error: '부품이 없습니다.' };
    }
    if (parent !== null) {
      const par = partOf(model, parent);
      if (!par || par.type !== 'group') {
        return { error: '부품은 묶음(group) 안에만 넣을 수 있습니다.' };
      }
      if (isInside(model, parent, id)) {
        return { error: '부품을 자기 안에 넣을 수 없습니다.' };
      }
    }
    const sub = model.parts.filter((q) => isInside(model, q.id, id));
    const extra = parent === null ? 0 : depthOf(model, parent) + 1;
    const deepest = Math.max(...sub.map((q) => depthOf(model, q.id) - depthOf(model, id)));
    if (extra + deepest >= MAX_DEPTH) {
      return { error: `묶음은 ${MAX_DEPTH}단까지입니다.` };
    }
    const i = model.parts.indexOf(p);
    model.parts.splice(i, 1);
    p.parent = parent;
    let at = model.parts.length;
    if (before) {
      const b = model.parts.findIndex((q) => q.id === before && q.parent === parent);
      if (b >= 0) {
        at = b;
      }
    }
    model.parts.splice(at, 0, p);
    return { ok: true };
  }

  // moves a part one step among its brothers (dir -1: earlier = drawn lower, +1: later = drawn higher)
  function stepPart(model, id, dir) {
    const p = partOf(model, id);
    const sib = childrenOf(model, p.parent);
    const k = sib.indexOf(p) + dir;
    if (k < 0 || k >= sib.length) {
      return false;
    }
    const other = sib[k];
    const a = model.parts.indexOf(p);
    const b = model.parts.indexOf(other);
    model.parts[a] = other;
    model.parts[b] = p;
    return true;
  }

  // ---------------------------------------------------------------- clips

  const clipOf = (model, name) => model.clips.find((c) => c.name === name) || null;

  function addClip(model, name, length, loop) {
    const np = nameProblem(name, '클립 이름');
    if (np) {
      return { error: np };
    }
    if (clipOf(model, name)) {
      return { error: `클립 이름 '${name}'이(가) 이미 있습니다.` };
    }
    if (model.clips.length >= MAX_CLIPS) {
      return { error: `클립은 ${MAX_CLIPS}개까지입니다.` };
    }
    const c = { name, length: length || model.fps, loop: loop !== false, markers: [], tracks: [] };
    model.clips.push(c);
    return { ok: true, clip: c };
  }

  function removeClip(model, name) {
    model.clips = model.clips.filter((c) => c.name !== name);
  }

  function renameClip(model, name, to) {
    const np = nameProblem(to, '클립 이름');
    if (np) {
      return { error: np };
    }
    if (to !== name && clipOf(model, to)) {
      return { error: `클립 이름 '${to}'이(가) 이미 있습니다.` };
    }
    clipOf(model, name).name = to;
    return { ok: true };
  }

  function setClipLength(model, clip, length) {
    if (!isInt(length, 1, MAX_LENGTH)) {
      return { error: `길이는 1~${MAX_LENGTH} 프레임입니다.` };
    }
    clip.length = length;
    for (const t of clip.tracks) {
      t.keys = t.keys.filter((k) => k.f <= length);
    }
    clip.tracks = clip.tracks.filter((t) => t.keys.length > 0);
    clip.markers = (clip.markers || []).filter((k) => k.f < length);
    return { ok: true };
  }

  // markers: names the game receives (h.onEvent(name)) at a frame of the clip, 0 .. length - 1
  function addMarker(clip, f, name) {
    if (!isInt(f, 0, clip.length - 1)) {
      return { error: `이름표는 0~${clip.length - 1} 프레임에 둡니다.` };
    }
    if (typeof name !== 'string' || !/^[\p{L}\p{N}_.-]{1,24}$/u.test(name)) {
      return { error: '이름표는 글자·숫자·_ . - 로 24자까지입니다.' };
    }
    clip.markers = clip.markers || [];
    if (clip.markers.length >= MAX_KEYS) {
      return { error: `이름표는 ${MAX_KEYS}개까지입니다.` };
    }
    const k = clip.markers.find((m) => m.f === f && m.name === name);
    if (!k) {
      clip.markers.push({ f, name });
      clip.markers.sort((a, b) => a.f - b.f);
    }
    return { ok: true };
  }

  function removeMarker(clip, f, name) {
    const n = (clip.markers || []).length;
    clip.markers = (clip.markers || []).filter((m) => !(m.f === f && m.name === name));
    return clip.markers.length !== n;
  }

  const trackOf = (clip, part, prop) => clip.tracks.find((t) => t.part === part && t.prop === prop) || null;

  // sets (or adds) the key of track part.prop at frame f; extra: { ease } or { loops }
  function setKey(clip, part, prop, f, v, extra) {
    let t = trackOf(clip, part, prop);
    if (!t) {
      t = { part, prop, keys: [] };
      clip.tracks.push(t);
    }
    const k = t.keys.find((q) => q.f === f);
    if (k) {
      k.v = v;
      if (extra) {
        Object.assign(k, extra);
      }
      return k;
    }
    if (t.keys.length >= MAX_KEYS) {
      return null;
    }
    const nk = Object.assign({ f, v }, extra || {});
    t.keys.push(nk);
    t.keys.sort((a, b) => a.f - b.f);
    return nk;
  }

  function removeKey(clip, part, prop, f) {
    const t = trackOf(clip, part, prop);
    if (!t) {
      return false;
    }
    const n = t.keys.length;
    t.keys = t.keys.filter((k) => k.f !== f);
    if (t.keys.length === 0) {
      clip.tracks = clip.tracks.filter((q) => q !== t);
    }
    return t.keys.length !== n;
  }

  // moves the key at frame f to frame to (not onto another key); the result is the key or null
  function moveKey(clip, part, prop, f, to) {
    const t = trackOf(clip, part, prop);
    if (!t || to < 0 || to > clip.length || (to !== f && t.keys.some((k) => k.f === to))) {
      return null;
    }
    const k = t.keys.find((q) => q.f === f);
    if (!k) {
      return null;
    }
    k.f = to;
    t.keys.sort((a, b) => a.f - b.f);
    return k;
  }

  // ---------------------------------------------------------------- the pose at a frame

  const EASE = {
    linear: (u) => u,
    in: (u) => u * u,
    out: (u) => 1 - (1 - u) * (1 - u),
    inout: (u) => u * u * (3 - 2 * u),
    step: (u) => (u < 1 ? 0 : 1),            // holds the value until the next key (a flip, a jump)
  };

  // The keys a track really has in a clip: a looping clip closes on its first value at its last frame (so the lap
  // joins), keys at or after the end of a looping clip do not count.
  function effectiveKeys(clip, t) {
    const ks = t.keys.filter((k) => (clip.loop ? k.f < clip.length : k.f <= clip.length));
    if (clip.loop && ks.length > 0) {
      ks.push({ f: clip.length, v: ks[0].v, ease: 'linear' });
    }
    return ks;
  }

  function keyValue(ks, f) {
    if (f <= ks[0].f) {
      return ks[0].v;
    }
    const last = ks[ks.length - 1];
    if (f >= last.f) {
      return last.v;
    }
    let i = 0;
    while (ks[i + 1].f <= f) {
      i++;
    }
    const a = ks[i];
    const b = ks[i + 1];
    const u = (f - a.f) / (b.f - a.f);
    return a.v + (b.v - a.v) * EASE[a.ease || 'linear'](u);
  }

  // the value of a continuous property of a part at frame f (the base value when the clip does not move it)
  function valueAt(model, clip, id, prop, f) {
    const p = partOf(model, id);
    const t = clip ? trackOf(clip, id, prop) : null;
    if (!t) {
      return p[prop];
    }
    const ks = effectiveKeys(clip, t);
    return ks.length === 0 ? p[prop] : keyValue(ks, f);
  }

  // the state of a discrete track at frame f: the last key at or before f ({ f, v, ...}) or null
  function stateAt(clip, t, f) {
    let r = null;
    for (const k of t.keys) {
      if (k.f <= f && k.f <= clip.length) {
        r = k;
      }
    }
    return r;
  }

  // Pose of every part at frame f of the clip (clip null: the base pose): { id: { x, y, rot, scaleX, scaleY, alpha,
  // visible, seq, seqFrom, seqLoops } }. seq is the name playing (null: stopped), seqLoops null: the sequence's own.
  function poseAt(model, clip, f) {
    const out = {};
    for (const p of model.parts) {
      const o = { x: p.x, y: p.y, rot: p.rot, scaleX: p.scaleX, scaleY: p.scaleY, alpha: p.alpha, visible: p.visible };
      if (p.type === 'sprite') {
        o.seq = p.seq === undefined ? null : p.seq;
        o.seqFrom = 0;
        o.seqLoops = null;
      }
      if (clip) {
        for (const k of CONT) {
          o[k] = valueAt(model, clip, p.id, k, f);
        }
        const tv = trackOf(clip, p.id, 'visible');
        if (tv) {
          const s = stateAt(clip, tv, f);
          o.visible = s ? s.v : p.visible;
        }
        const ts = trackOf(clip, p.id, 'seq');
        if (ts) {
          const s = stateAt(clip, ts, f);
          if (s) {
            o.seq = s.v;
            o.seqFrom = s.f;
            o.seqLoops = s.loops === undefined ? null : s.loops;
          }
        }
      }
      out[p.id] = o;
    }
    return out;
  }

  // the transform (canvas order: a, b, c, d, e, f: x' = a·x + c·y + e, y' = b·x + d·y + f) from a part's own
  // coordinates to the object's: scale, turn (clockwise), move; the parents' first
  function localMatrix(o) {
    const r = (o.rot * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    return [c * o.scaleX, s * o.scaleX, -s * o.scaleY, c * o.scaleY, o.x, o.y];
  }

  function mul(m, n) {
    return [
      m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
    ];
  }

  const IDENTITY = [1, 0, 0, 1, 0, 0];

  // the matrices of every part (to the composite's coordinates) for a pose
  function worldMatrices(model, pose) {
    const out = {};
    const get = (id) => {
      if (out[id]) {
        return out[id];
      }
      const p = partOf(model, id);
      const parent = p.parent === null ? IDENTITY : get(p.parent);
      out[id] = mul(parent, localMatrix(pose[id]));
      return out[id];
    };
    for (const p of model.parts) {
      get(p.id);
    }
    return out;
  }

  const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

  function invert(m) {
    const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) < 1e-12) {
      return null;
    }
    const a = m[3] / det;
    const b = -m[1] / det;
    const c = -m[2] / det;
    const d = m[0] / det;
    return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
  }

  // ---------------------------------------------------------------- compile

  // the frames in the open range (a, b) where a segment with an ease is cut into short straight pieces (whole frames)
  function easeCuts(a, b, ease) {
    if (ease === 'step') {
      return b - a >= 2 ? [b - 1] : [];       // holds, then jumps in the last frame (the same at every whole frame)
    }
    const n = Math.min(b - a, 8);
    const out = [];
    for (let i = 1; i < n; i++) {
      const f = a + Math.round((i * (b - a)) / n);
      if (f > a && f < b && !out.includes(f)) {
        out.push(f);
      }
    }
    return out;
  }

  const sameNum = (a, b) => Math.abs(a - b) < 1e-9;

  // the steps of one part in a clip: { init: { prop: value } (the values at frame 0 of the moved properties),
  // steps: [{ frames, set: { prop: value } }] (a step with an empty set only waits) } or null when nothing moves
  function compilePart(model, clip, id) {
    const tracks = clip.tracks.filter((t) => t.part === id && CONT.includes(t.prop));
    if (tracks.length === 0) {
      return null;
    }
    const cuts = new Set([0, clip.length]);
    const eff = {};
    for (const t of tracks) {
      const ks = effectiveKeys(clip, t);
      eff[t.prop] = ks;
      for (let i = 0; i < ks.length; i++) {
        cuts.add(ks[i].f);
        if (i + 1 < ks.length && (ks[i].ease || 'linear') !== 'linear') {
          for (const f of easeCuts(ks[i].f, ks[i + 1].f, ks[i].ease)) {
            cuts.add(f);
          }
        }
      }
    }
    const at = [...cuts].filter((f) => f >= 0 && f <= clip.length).sort((a, b) => a - b);
    const init = {};
    for (const t of tracks) {
      init[t.prop] = eff[t.prop].length === 0 ? partOf(model, id)[t.prop] : keyValue(eff[t.prop], 0);
    }
    const steps = [];
    for (let i = 0; i + 1 < at.length; i++) {
      const a = at[i];
      const b = at[i + 1];
      const set = {};
      for (const t of tracks) {
        const ks = eff[t.prop];
        if (ks.length === 0) {
          continue;
        }
        const va = keyValue(ks, a);
        const vb = keyValue(ks, b);
        if (!sameNum(va, vb)) {
          set[t.prop] = vb;
        }
      }
      const prev = steps[steps.length - 1];
      if (prev && Object.keys(prev.set).length === 0 && Object.keys(set).length === 0) {
        prev.frames += b - a;
      } else {
        steps.push({ frames: b - a, set });
      }
    }
    if (steps.every((s) => Object.keys(s.set).length === 0)) {
      return { init, steps: [] };                // (keys that never change the value: only the start value)
    }
    return { init, steps };
  }

  // The state of the discrete tracks at the start of a lap (frame 0), the events inside it, and (for a non-looping
  // clip) discrete keys at frame clip.length applied when the final lap finishes:
  // { start: [op], events: [{ f, ops: [op] }], end: [op] } with op = { part, prop, v, loops? } or { prop: 'marker', v: name }.
  // In every list the markers come last: what the game does on a marker may play or stop the composite.
  function compileEvents(model, clip) {
    const start = [];
    const end = [];
    const byFrame = new Map();
    for (const t of clip.tracks) {
      if (!DISC.includes(t.prop)) {
        continue;
      }
      const p = partOf(model, t.part);
      const s = stateAt(clip, t, 0);
      if (s) {
        start.push({ part: t.part, prop: t.prop, v: s.v, loops: s.loops });
      } else if (t.prop === 'visible') {
        start.push({ part: t.part, prop: 'visible', v: p.visible });
      } else {
        start.push({ part: t.part, prop: 'seq', v: p.seq === undefined ? null : p.seq });
      }
      for (const k of t.keys) {
        if (k.f > 0 && k.f < clip.length) {
          if (!byFrame.has(k.f)) {
            byFrame.set(k.f, []);
          }
          byFrame.get(k.f).push({ part: t.part, prop: t.prop, v: k.v, loops: k.loops });
        } else if (!clip.loop && clip.length > 0 && k.f === clip.length) {
          end.push({ part: t.part, prop: t.prop, v: k.v, loops: k.loops });
        }
      }
    }
    for (const mk of clip.markers || []) {
      if (mk.f === 0) {
        start.push({ prop: 'marker', v: mk.name });
      } else if (mk.f < clip.length) {
        if (!byFrame.has(mk.f)) {
          byFrame.set(mk.f, []);
        }
        byFrame.get(mk.f).push({ prop: 'marker', v: mk.name });
      }
    }
    const markersLast = (ops) => ops.filter((o) => o.prop !== 'marker').concat(ops.filter((o) => o.prop === 'marker'));
    const events = [...byFrame.entries()].sort((a, b) => a[0] - b[0]).map(([f, ops]) => ({ f, ops: markersLast(ops) }));
    return { start: markersLast(start), events, end };
  }

  // the plan of a clip: what play() does (used by exportSf and the tests)
  function compileClip(model, clip) {
    const parts = [];
    for (const p of model.parts) {
      const cp = compilePart(model, clip, p.id);
      if (cp) {
        parts.push(Object.assign({ id: p.id }, cp));
      }
    }
    return Object.assign({ length: clip.length, loop: clip.loop, parts }, compileEvents(model, clip));
  }

  // ---------------------------------------------------------------- export

  const q = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

  // a time of whole frames as Sofia source: seconds, an exact decimal or a fraction of the file's fps
  function secs(frames, fps) {
    const v = frames / fps;
    const s = String(+v.toFixed(6));
    return Math.abs(+s - v) < 1e-12 ? s : `${frames} / ${fps}`;
  }

  const pointList = (pts) => `{${pts.map((a) => `{${fmt(a[0])}, ${fmt(a[1])}}`).join(', ')}}`;

  function animCode(a, fps) {
    void fps;
    return `{time = ${fmt(a.time)}, frames = {${a.frames.join(', ')}}}`;
  }

  function opCode(model, op, v) {
    const p = partOf(model, op.part);
    const who = `p_${op.part}`;
    if (op.prop === 'visible') {
      return [`${who}.${op.v ? 'show' : 'hide'}()`];
    }
    if (op.prop === 'marker') {
      return ['if me.gen == gen and me.onEvent ~= nil then', `    me.onEvent(${q(op.v)})`, 'end'];
    }
    // seq
    if (op.v === null) {
      return [`${who}.stop()`];
    }
    const a = p.anims.find((x) => x.name === op.v);
    const loops = op.loops !== undefined ? op.loops : a.loops;
    return [`${who}.play(${animCode(a, v)}, ${loops === 0 ? 'px.INF' : loops})`];
  }

  // lines of a clip's method
  function clipMethod(model, clip) {
    const plan = compileClip(model, clip);
    const fps = model.fps;
    const used = new Set();
    for (const p of plan.parts) {
      used.add(p.id);
    }
    const mark = (op) => {
      if (op.prop !== 'marker') {
        used.add(op.part);
      }
    };
    plan.start.forEach(mark);
    plan.events.forEach((e) => e.ops.forEach(mark));
    plan.end.forEach(mark);
    const L = [];
    L.push(`    func play_${clip.name}(loops, onEnd)`);
    L.push('        let me = self');
    L.push('        let gen = self.gen');
    L.push(`        let laps = if loops == nil then ${clip.loop ? 'math.HUGE' : '1'} else loops`);
    for (const p of model.parts) {
      if (used.has(p.id)) {
        L.push(`        let p_${p.id} = self.parts[${q(p.id)}]`);
      }
    }
    const startLines = [];
    for (const op of plan.start) {
      startLines.push(...opCode(model, op, fps));
    }
    const lapResetLines = [];
    if (!clip.loop) {
      for (const p of plan.parts) {
        if (p.steps.length === 0) {
          continue;
        }
        for (const k of CONT) {
          if (p.init[k] !== undefined) {
            lapResetLines.push(`p_${p.id}.${SETTER[k]}(${fmt(p.init[k])})`);
          }
        }
      }
    }
    const endLines = [];
    for (const op of plan.end) {
      endLines.push(...opCode(model, op, fps));
    }
    const emitStart = (ind) => startLines.map((s) => `${ind}${s}`);
    // the start values of the moved properties, then their steps
    for (const p of plan.parts) {
      for (const k of CONT) {
        if (p.init[k] !== undefined) {
          L.push(`        p_${p.id}.${SETTER[k]}(${fmt(p.init[k])})`);
        }
      }
    }
    L.push(...emitStart('        '));
    for (const p of plan.parts) {
      if (p.steps.length === 0) {
        continue;
      }
      const steps = p.steps.map((s) => {
        const props = CONT.filter((k) => s.set[k] !== undefined).map((k) => `, ${k} = ${fmt(s.set[k])}`).join('');
        return `{time = ${secs(s.frames, fps)}${props}}`;
      });
      L.push(`        p_${p.id}.shift({${steps.join(', ')}}, laps)`);
    }
    // the clock: one step to each frame something happens at, the last one to the end of the lap
    const evNames = [];
    plan.events.forEach((e, i) => {
      const name = `ev${i}`;
      evNames.push(name);
      L.push(`        func ${name}(o, n)`);
      L.push('            if me.gen ~= gen then');
      L.push('                return');
      L.push('            end');
      for (const op of e.ops) {
        for (const s of opCode(model, op, fps)) {
          L.push(`            ${s}`);
        }
      }
      L.push('        end');
    });
    L.push('        func lapEnd(o, n)');
    L.push('            if me.gen ~= gen then');
    L.push('                return');
    L.push('            end');
    L.push('            if n < laps then');
    for (const s of lapResetLines) {
      L.push(`                ${s}`);
    }
    for (const s of startLines) {
      L.push(`                ${s}`);
    }
    if (lapResetLines.length === 0 && startLines.length === 0) {
      L.push('                return');
    }
    L.push('            else');
    for (const s of endLines) {
      L.push(`                ${s}`);
    }
    L.push('                me.clipName = nil');
    L.push('                if onEnd ~= nil then');
    L.push('                    onEnd(me)');
    L.push('                end');
    L.push('            end');
    L.push('        end');
    const steps = [];
    let at = 0;
    plan.events.forEach((e, i) => {
      steps.push(`{time = ${secs(e.f - at, fps)}, onEnd = ${evNames[i]}}`);
      at = e.f;
    });
    steps.push(`{time = ${secs(clip.length - at, fps)}, onEnd = lapEnd}`);
    L.push(`        self.clock.shift({${steps.join(', ')}}, laps)`);
    L.push('    end');
    return L;
  }

  function partInit(model, p, parentVar) {
    const L = [];
    const v = `p_${p.id}`;
    if (p.type === 'group') {
      L.push(`        let ${v} = px.Group()`);
    } else if (p.type === 'image') {
      L.push(`        let ${v} = px.Image(here(${q(p.file)}))`);
    } else if (p.type === 'sprite') {
      L.push(`        let ${v} = px.Sprite(SHEET_${p.id.toUpperCase()})`);
    } else {
      L.push(`        let ${v} = px.Shape(${pointList(p.points)}, ${q(p.color)})`);
    }
    L.push(`        ${parentVar}.add(${v})`);
    return L;
  }

  function resetLines(model, p) {
    const v = `p_${p.id}`;
    const L = [];
    if (p.type !== 'group' && (p.anchor[0] !== 0.5 || p.anchor[1] !== 0.5)) {
      L.push(`        ${v}.setAnchor(${fmt(p.anchor[0])}, ${fmt(p.anchor[1])})`);
    }
    // (every value, every time: the clip before may have moved any of them)
    L.push(`        ${v}.setXY(${fmt(p.x)}, ${fmt(p.y)})`);
    L.push(`        ${v}.setRot(${fmt(p.rot)})`);
    L.push(`        ${v}.setScaleX(${fmt(p.scaleX)})`);
    L.push(`        ${v}.setScaleY(${fmt(p.scaleY)})`);
    L.push(`        ${v}.setAlpha(${fmt(p.alpha)})`);
    L.push(`        ${v}.${p.visible ? 'show' : 'hide'}()`);
    L.push(`        ${v}.stopMove()`);
    return L;
  }

  // The class module of a model: { text } or { error }. `name` is the module name (the file's `ani-<name>.json`).
  function exportSf(model, name) {
    const probs = problems(model);
    if (probs.length > 0) {
      return { error: probs[0] };
    }
    const mod = name || model.name;
    const np = nameProblem(mod, '이름');
    if (np) {
      return { error: np };
    }
    const cls = className(mod);
    const fps = model.fps;
    const L = [];
    L.push(HEADER);
    L.push(`-- 쓰기: import ani.${mod}.${mod}   let h = ${mod}.spawn(x, y)   h.play('${model.clips.length > 0 ? model.clips[0].name : 'clip'}')`);
    L.push(`-- 부품 ${model.parts.length}개, 클립 ${model.clips.length}개, 원본 ani-${mod}.json (${fps} FPS로 만들었습니다)`);
    L.push('import pixel as px');
    L.push('');
    for (const p of model.parts) {
      if (p.type === 'sprite') {
        L.push(`let SHEET_${p.id.toUpperCase()} = px.ImageSheet(here(${q(p.file)}), ${p.fw}, ${p.fh}, ${p.n})`);
      }
    }
    if (model.parts.some((p) => p.type === 'sprite')) {
      L.push('');
    }
    L.push(`class ${cls}(px.Group)`);
    L.push('    let parts = nil');
    L.push('    let clock = nil');
    L.push('    let clipName = nil');
    L.push('    let onEvent = nil');
    L.push('    let gen = 0');
    L.push('    func init()');
    L.push('        super.init()');
    L.push('        self.parts = {=}');
    for (const { part: p } of flatTree(model)) {
      L.push(...partInit(model, p, p.parent === null ? 'self' : `p_${p.parent}`));
      L.push(`        self.parts[${q(p.id)}] = p_${p.id}`);
    }
    L.push('        self.clock = px.Group()');
    L.push('        self.add(self.clock)');
    L.push('        self.reset()');
    L.push('    end');
    L.push('');
    L.push('    -- 부품 하나(이름은 편집기의 부품 이름)');
    L.push('    func part(id)');
    L.push('        return self.parts[id]');
    L.push('    end');
    L.push('');
    L.push('    -- 움직임을 멈추고 모든 부품을 처음 자세로 되돌린다');
    L.push('    func reset()');
    L.push('        self.stop()');
    for (const p of model.parts) {
      L.push(`        let p_${p.id} = self.parts[${q(p.id)}]`);
      L.push(...resetLines(model, p));
      if (p.type === 'sprite') {
        if (p.seq) {
          const a = p.anims.find((x) => x.name === p.seq);
          L.push(`        p_${p.id}.play(${animCode(a, fps)}, ${a.loops === 0 ? 'px.INF' : a.loops})`);
        } else {
          L.push(`        p_${p.id}.setFrame(0)`);
        }
      }
    }
    L.push('    end');
    L.push('');
    L.push('    -- 모든 부품의 움직임을 멈춘다(자세는 그대로)');
    L.push('    func stop()');
    L.push('        self.gen = self.gen + 1');
    L.push('        self.clock.stopShift()');
    L.push('        self.clipName = nil');
    L.push('        for _, p in self.parts do');
    L.push('            p.stopShift()');
    L.push('        end');
    for (const p of model.parts) {
      if (p.type === 'sprite') {
        L.push(`        self.parts[${q(p.id)}].stop()`);
      }
    }
    L.push('    end');
    L.push('');
    L.push('    -- 일시 정지와 이어가기(클립, 부품의 움직임, 스프라이트)');
    L.push('    func pause()');
    L.push('        self.clock.pauseShift()');
    L.push('        for _, p in self.parts do');
    L.push('            p.pauseShift()');
    L.push('        end');
    for (const p of model.parts) {
      if (p.type === 'sprite') {
        L.push(`        self.parts[${q(p.id)}].pause()`);
      }
    }
    L.push('    end');
    L.push('');
    L.push('    func resume()');
    L.push('        self.clock.resumeShift()');
    L.push('        for _, p in self.parts do');
    L.push('            p.resumeShift()');
    L.push('        end');
    for (const p of model.parts) {
      if (p.type === 'sprite') {
        L.push(`        self.parts[${q(p.id)}].resume()`);
      }
    }
    L.push('    end');
    L.push('');
    L.push('    -- 지금 돌고 있는 클립의 이름(없으면 nil)');
    L.push('    func playing()');
    L.push('        return self.clipName');
    L.push('    end');
    L.push('');
    L.push(`    -- 클립을 처음 자세에서 시작한다. loops: 되풀이 횟수(없으면 편집기에서 정한 대로), onEnd(h): 끝났을 때`);
    L.push('    func play(name, loops = nil, onEnd = nil)');
    L.push('        self.reset()');
    L.push('        self.clipName = name');
    model.clips.forEach((c, i) => {
      L.push(`        ${i === 0 ? 'if' : 'elseif'} name == ${q(c.name)} then`);
      L.push(`            self.play_${c.name}(loops, onEnd)`);
    });
    if (model.clips.length > 0) {
      L.push('        else');
      L.push("            self.clipName = nil");
      L.push("            error('모르는 클립: {name}', 2)");
      L.push('        end');
    } else {
      L.push("        self.clipName = nil");
      L.push("        error('클립이 없습니다: {name}', 2)");
    }
    L.push('    end');
    for (const c of model.clips) {
      L.push('');
      L.push(...clipMethod(model, c));
    }
    L.push('end');
    L.push('');
    L.push('-- 만든다. 그룹이라서 setXY, setRot, shift 같은 것을 그대로 쓴다');
    L.push('func spawn(x = 0, y = 0)');
    L.push(`    let h = ${cls}()`);
    L.push('    h.setXY(x, y)');
    L.push('    return h');
    L.push('end');
    return { text: `${L.join('\n')}\n`, className: cls };
  }

  // The little program that shows a model: the composite in the middle, clips by click (and the first one playing).
  // → { 'config.sf', 'main.sf', 'ani/<name>/<name>.sf' } (the other files of the folder are copied by the IDE).
  function previewFiles(model, name) {
    const ex = exportSf(model, name);
    if (ex.error) {
      return { error: ex.error };
    }
    const W = 320;
    const H = 240;
    const names = model.clips.map((c) => q(c.name)).join(', ');
    const main = [
      'import pixel as px',
      `import ani.${name}.${name}`,
      '',
      `let h = ${name}.spawn(${W / 2}, ${H / 2})`,
      `let names = {${names}}`,
      'let which = 0',
      'if len(names) > 0 then',
      '    h.play(names[0])',
      'end',
      "px.Text('click: next clip   Esc: quit', '#9aa6c8').setXY(" + `${W / 2}, 12)`,
      `let label = px.Text(if len(names) > 0 then names[0] else '', '#ffd27a').setXY(${W / 2}, ${H - 12})`,
      'let was = false',
      'px.run(func(dt)',
      "    let now = px.mousePressed('left')",
      '    if now and not was and len(names) > 0 then',
      '        which = (which + 1) % len(names)',
      '        h.play(names[which])',
      '        label.setText(names[which])',
      '    end',
      '    was = now',
      'end)',
      '',
    ].join('\n');
    const config = `const HOST = 'pixel'\nconst WIDTH = ${W}\nconst HEIGHT = ${H}\nconst FPS = ${model.fps}\nconst BACKGROUND = '#1b2340'\n`;
    return { 'config.sf': config, 'main.sf': main, [`ani/${name}/${name}.sf`]: ex.text };
  }

  root.SofiaCompCore = {
    MAX_PARTS, MAX_DEPTH, MAX_CLIPS, MAX_KEYS, MAX_LENGTH, MAX_SIDE, TYPES, CONT, DISC, EASES, HEADER, EASE,
    nameProblem, moduleNameOf, className, fmt, defaultModel, newPart, basePart, clone, problems, parseModel, serialize, normalize,
    partOf, childrenOf, depthOf, isInside, flatTree, uniqueId, addPart, removePart, renamePart, movePart, stepPart,
    clipOf, addClip, removeClip, renameClip, setClipLength, addMarker, removeMarker, trackOf, setKey, removeKey, moveKey, fileProblem,
    effectiveKeys, keyValue, valueAt, stateAt, poseAt, localMatrix, mul, worldMatrices, apply, invert, IDENTITY,
    compilePart, compileEvents, compileClip, exportSf, previewFiles, secs,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = root.SofiaCompCore;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
