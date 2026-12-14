// Shape editor core (the editor of `.shape.json` files, shape-editor.js): the rules of the model, with no page and no
// disk in it, so that `node --test core/test` can run them. The same file is a plain script in the IDE's page
// (global SofiaShapeCore) and a module in Node.
//
//   - the model of a file (parse / serialize), its checks, the starting shapes
//   - the shape's own checks (a simple polygon: no crossing edges, an area), its pieces (convex, 8 corners at most:
//     the most a Box2D polygon has), the one convex polygon the host can take today
//   - the points the pixel host draws for px.Shape (the same fill rule as px_shape.c), for the editor's picture
//   - the `.sf` module a shape is exported as, and the little program that drops it for a look
//
// Coordinates: x right, y down, the unit one point of the pixel host. `points` are as the editor shows them (any
// origin); the hit shape of the exported module is from the center of the box round `points` (what px.Shape
// takes as its center, and setHitPolygon as its zero: 규격.md 5.5).
'use strict';

(function (root) {
  const MAX_POINTS = 128;          // corners of a shape
  const MAX_PIECE = 8;             // corners of one convex piece (Box2D)
  const MAX_SIDE = 1024;           // the host's limit for a shape's width and height (PXS_MAXSIDE)
  const NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
  const RESERVED = new Set([
    'main', 'config', 'conf', 'pixel', 'px', 'sim', 'math', 'str', 'list', 'dict', 'os', 'io', 'json', 'sys', 'global', 'shape_under_test',
    'if', 'else', 'elseif', 'then', 'end', 'for', 'while', 'do', 'in', 'break', 'continue', 'func', 'return', 'class',
    'let', 'const', 'import', 'as', 'and', 'or', 'not', 'true', 'false', 'nil', 'super', 'self',
    'con', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  ]);
  const TAG_RE = /^[\p{L}\p{N}_.-]{0,32}$/u;
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const HIT_MODES = ['shape', 'custom', 'box', 'circle', 'none'];
  const BODY_KINDS = ['none', 'static', 'dynamic', 'kinematic'];
  const HEADER = '-- Shape 편집기가 만든 모듈입니다. 고치지 말고 편집기에서 다시 내보내세요.';

  // ---------------------------------------------------------------- numbers

  // a number as Sofia source: at most 4 decimals, no exponent, never -0
  function fmt(v) {
    const s = String(+Number(v).toFixed(4));
    return s === '-0' ? '0' : s;
  }

  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  function area2(p) {
    let s = 0;
    for (let i = 0; i < p.length; i++) {
      const a = p[i];
      const b = p[(i + 1) % p.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s;
  }

  const copyPoints = (p) => p.map((q) => [q[0], q[1]]);

  // the points in the direction of a positive area2 (a copy)
  function positive(p) {
    const q = copyPoints(p);
    return area2(q) < 0 ? q.reverse() : q;
  }

  function bbox(p) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const q of p) {
      x0 = Math.min(x0, q[0]);
      y0 = Math.min(y0, q[1]);
      x1 = Math.max(x1, q[0]);
      y1 = Math.max(y1, q[1]);
    }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }

  // ---------------------------------------------------------------- the model of a file

  function defaultBody() {
    return { kind: 'dynamic', bounce: 0.3, friction: 0.4, damping: 0, rotate: true, sensor: false, gravityScale: 1, tag: '' };
  }

  function defaultModel() {
    return { version: 1, color: '#8a8f98', points: [[0, -18], [20, 16], [-20, 16]], hit: { mode: 'shape' }, body: defaultBody() };
  }

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function checkPoints(list, what, min, max) {
    if (!Array.isArray(list) || list.length < min || list.length > max) {
      return `${what}은(는) ${min}개에서 ${max}개의 [x, y] 목록이어야 합니다.`;
    }
    for (let i = 0; i < list.length; i++) {
      const q = list[i];
      if (!Array.isArray(q) || q.length !== 2 || !isNum(q[0]) || !isNum(q[1])) {
        return `${what}의 ${i}번째가 [x, y]가 아닙니다.`;
      }
      if (Math.abs(q[0]) > MAX_SIDE / 2 || Math.abs(q[1]) > MAX_SIDE / 2) {
        return `${what}의 ${i}번째 점이 ${MAX_SIDE / 2}점을 넘습니다.`;
      }
    }
    return null;
  }

  // text of a file -> { model } or { error } (a Korean message). The model is checked in its shape, not in its geometry
  // (a shape with crossing edges can be opened to be mended).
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
    let err = checkPoints(j.points, 'points', 3, MAX_POINTS);
    if (err) {
      return { error: err };
    }
    const m = defaultModel();
    m.points = copyPoints(j.points);
    if (j.color !== undefined) {
      if (typeof j.color !== 'string' || !COLOR_RE.test(j.color)) {
        return { error: 'color가 #rrggbb 꼴이 아닙니다.' };
      }
      m.color = j.color.toLowerCase();
    }
    if (j.hit !== undefined) {
      const h = j.hit;
      if (h === null || typeof h !== 'object' || !HIT_MODES.includes(h.mode)) {
        return { error: `hit.mode는 ${HIT_MODES.join(', ')} 가운데 하나여야 합니다.` };
      }
      m.hit = { mode: h.mode };
      if (h.mode === 'custom') {
        err = checkPoints(h.points, 'hit.points', 3, MAX_POINTS);
        if (err) {
          return { error: err };
        }
        m.hit.points = copyPoints(h.points);
      } else if (h.mode === 'box' || h.mode === 'circle') {
        const keys = h.mode === 'box' ? ['w', 'h', 'dx', 'dy'] : ['r', 'dx', 'dy'];
        for (const k of keys) {
          const v = h[k] === undefined && (k === 'dx' || k === 'dy') ? 0 : h[k];
          if (!isNum(v) || (k !== 'dx' && k !== 'dy' && v < 0)) {
            return { error: `hit.${k}가 ${k === 'dx' || k === 'dy' ? '숫자' : '0 이상의 숫자'}여야 합니다.` };
          }
          m.hit[k] = v;
        }
      }
    }
    if (j.body !== undefined) {
      const b = j.body;
      if (b === null || typeof b !== 'object' || !BODY_KINDS.includes(b.kind)) {
        return { error: `body.kind는 ${BODY_KINDS.join(', ')} 가운데 하나여야 합니다.` };
      }
      const body = defaultBody();
      body.kind = b.kind;
      for (const k of ['bounce', 'friction', 'damping']) {
        if (b[k] !== undefined) {
          if (!isNum(b[k]) || b[k] < 0) {
            return { error: `body.${k}가 0 이상의 숫자여야 합니다.` };
          }
          body[k] = b[k];
        }
      }
      if (b.gravityScale !== undefined) {
        if (!isNum(b.gravityScale)) {
          return { error: 'body.gravityScale가 숫자여야 합니다.' };
        }
        body.gravityScale = b.gravityScale;
      }
      for (const k of ['rotate', 'sensor']) {
        if (b[k] !== undefined) {
          if (typeof b[k] !== 'boolean') {
            return { error: `body.${k}가 true나 false여야 합니다.` };
          }
          body[k] = b[k];
        }
      }
      if (b.tag !== undefined) {
        if (typeof b.tag !== 'string' || !TAG_RE.test(b.tag)) {
          return { error: 'body.tag는 글자·숫자·_ . - 로 32자까지입니다.' };
        }
        body.tag = b.tag;
      }
      m.body = body;
    }
    return { model: m };
  }

  // the model as the text of a file: one corner to a line
  function serialize(model) {
    const out = { version: 1, color: model.color, points: model.points, hit: model.hit, body: model.body };
    return JSON.stringify(out, null, 2).replace(/\[\s+(-?[\d.]+(?:e[+-]?\d+)?),\s+(-?[\d.]+(?:e[+-]?\d+)?)\s+\]/gi, '[$1, $2]') + '\n';
  }

  // the module name of a file name 'rock.shape.json' -> 'rock', or null when that is not a name a module can have
  function moduleNameOf(fileName) {
    const m = /^(.*)\.shape\.json$/i.exec(fileName);
    return m && NAME_RE.test(m[1]) && !RESERVED.has(m[1]) ? m[1] : null;
  }

  // ---------------------------------------------------------------- the shape's own checks

  function onSegment(a, b, p) {
    return Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
  }

  // true when the segments a-b and c-d have a point in common (touching counts)
  function segmentsMeet(a, b, c, d) {
    const d1 = cross(c, d, a);
    const d2 = cross(c, d, b);
    const d3 = cross(a, b, c);
    const d4 = cross(a, b, d);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
      return true;
    }
    return (d1 === 0 && onSegment(c, d, a)) || (d2 === 0 && onSegment(c, d, b)) || (d3 === 0 && onSegment(a, b, c)) || (d4 === 0 && onSegment(a, b, d));
  }

  // are all the points on one straight line? (a bow tie has no area either, but it is not that)
  function allOnLine(points) {
    const a = points[0];
    const b = points.find((q) => q[0] !== a[0] || q[1] !== a[1]);
    return b === undefined || points.every((q) => cross(a, b, q) === 0);
  }

  // The problems of the corners of a closed shape:
  //   { ok, errors: [{ code, text, verts, edges }], warnings: [{ code, text }], w, h }
  // edge i is the edge from corner i to corner i + 1. Codes: few, big, same, flat, cross, spike (errors); thin (warning).
  function analyze(points) {
    const errors = [];
    const warnings = [];
    const n = points.length;
    const box = n > 0 ? bbox(points) : { w: 0, h: 0 };
    const res = { ok: false, errors, warnings, w: box.w, h: box.h };
    if (n < 3) {
      errors.push({ code: 'few', text: '꼭짓점이 3개는 있어야 합니다.', verts: [], edges: [] });
      return res;
    }
    if (box.w > MAX_SIDE || box.h > MAX_SIDE) {
      errors.push({ code: 'big', text: `가로와 세로는 ${MAX_SIDE}점까지입니다.`, verts: [], edges: [] });
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (points[i][0] === points[j][0] && points[i][1] === points[j][1]) {
        errors.push({ code: 'same', text: `꼭짓점 ${i}과(와) ${j}이(가) 같은 자리입니다.`, verts: [i, j], edges: [] });
      }
    }
    if (errors.length === 0 && allOnLine(points)) {
      errors.push({ code: 'flat', text: '모든 꼭짓점이 한 줄 위에 있습니다.', verts: [], edges: [] });
    }
    if (errors.length === 0) {
      for (let i = 0; i < n; i++) {                       // an edge doubling back over the one before it
        const a = points[(i + n - 1) % n];
        const b = points[i];
        const c = points[(i + 1) % n];
        if (cross(a, b, c) === 0 && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0) {
          errors.push({ code: 'spike', text: `꼭짓점 ${i}에서 선이 되돌아갑니다.`, verts: [i], edges: [] });
        }
      }
      for (let i = 0; i < n; i++) {
        const a0 = points[i];
        const a1 = points[(i + 1) % n];
        const ax0 = a0[0] < a1[0] ? a0[0] : a1[0];
        const ax1 = a0[0] > a1[0] ? a0[0] : a1[0];
        const ay0 = a0[1] < a1[1] ? a0[1] : a1[1];
        const ay1 = a0[1] > a1[1] ? a0[1] : a1[1];
        for (let j = i + 1; j < n; j++) {
          if (j === i + 1 || (i === 0 && j === n - 1)) {
            continue;                                     // neighbours share a corner
          }
          const b0 = points[j];
          const b1 = points[(j + 1) % n];
          if ((b0[0] > b1[0] ? b0[0] : b1[0]) < ax0 || (b0[0] < b1[0] ? b0[0] : b1[0]) > ax1
            || (b0[1] > b1[1] ? b0[1] : b1[1]) < ay0 || (b0[1] < b1[1] ? b0[1] : b1[1]) > ay1) {
            continue;
          }
          if (segmentsMeet(a0, a1, b0, b1)) {
            errors.push({ code: 'cross', text: `선 ${i}과(와) 선 ${j}이(가) 엇갈리거나 닿습니다.`, verts: [], edges: [i, j] });
          }
        }
      }
    }
    if (errors.length === 0 && Math.min(box.w, box.h) < 1) {
      warnings.push({ code: 'thin', text: '가로나 세로가 1점보다 얇습니다. 점이 거의 그려지지 않고, 엔진이 모양을 잃을 수 있습니다.' });
    }
    res.ok = errors.length === 0;
    return res;
  }

  // ---------------------------------------------------------------- convex pieces

  // the corners with the ones on a straight line (and the repeated ones) left out
  function removeCollinear(p) {
    let q = copyPoints(p);
    for (let again = true; again && q.length >= 3;) {
      again = false;
      for (let i = 0; i < q.length; i++) {
        const a = q[(i + q.length - 1) % q.length];
        const b = q[i];
        const c = q[(i + 1) % q.length];
        if (cross(a, b, c) === 0) {
          q.splice(i, 1);
          again = true;
          break;
        }
      }
    }
    return q;
  }

  // a polygon with its corners in the direction of a positive area2: is every turn the same way (no straight corners)?
  function isConvex(p) {
    for (let i = 0; i < p.length; i++) {
      if (cross(p[(i + p.length - 1) % p.length], p[i], p[(i + 1) % p.length]) <= 0) {
        return false;
      }
    }
    return p.length >= 3;
  }

  // Ear clipping of a simple polygon of positive area2 with no straight corners: triangles of indices, or null
  function triangulate(p) {
    for (const strict of [false, true]) {                // a corner on a diagonal blocks an ear at first; then it may
      const idx = p.map((_, i) => i);
      const tris = [];
      let k = 0;
      while (idx.length > 3) {
        let found = -1;
        for (let t = 0; t < idx.length; t++) {
          const at = (k + t) % idx.length;
          const a = idx[(at + idx.length - 1) % idx.length];
          const b = idx[at];
          const c = idx[(at + 1) % idx.length];
          const pa = p[a];
          const pb = p[b];
          const pc = p[c];
          if (cross(pa, pb, pc) <= 0) {
            continue;
          }
          const minX = Math.min(pa[0], pb[0], pc[0]);
          const maxX = Math.max(pa[0], pb[0], pc[0]);
          const minY = Math.min(pa[1], pb[1], pc[1]);
          const maxY = Math.max(pa[1], pb[1], pc[1]);
          let free = true;
          for (const q of idx) {
            if (q === a || q === b || q === c) {
              continue;
            }
            const pq = p[q];
            if (pq[0] < minX || pq[0] > maxX || pq[1] < minY || pq[1] > maxY) {
              continue;
            }
            const s1 = cross(pa, pb, pq);
            const s2 = cross(pb, pc, pq);
            const s3 = cross(pc, pa, pq);
            if (strict ? s1 > 0 && s2 > 0 && s3 > 0 : s1 >= 0 && s2 >= 0 && s3 >= 0) {
              free = false;
              break;
            }
          }
          if (free) {
            found = at;
            break;
          }
        }
        if (found < 0) {
          break;
        }
        const a = idx[(found + idx.length - 1) % idx.length];
        const c = idx[(found + 1) % idx.length];
        tris.push([a, idx[found], c]);
        idx.splice(found, 1);
        k = found % idx.length;
      }
      if (idx.length === 3) {
        tris.push([idx[0], idx[1], idx[2]]);
        return tris;
      }
    }
    return null;
  }

  // two convex pieces of indices sharing an edge (u, v in one, v, u in the other) as one polygon of indices, or null
  function joinPieces(A, B) {
    for (let k = 0; k < A.length; k++) {
      const u = A[k];
      const v = A[(k + 1) % A.length];
      for (let l = 0; l < B.length; l++) {
        if (B[l] === v && B[(l + 1) % B.length] === u) {
          const a = [];
          for (let t = 1; t <= A.length; t++) {
            a.push(A[(k + t) % A.length]);                // from v round to u
          }
          for (let t = 2; t < B.length; t++) {
            a.push(B[(l + t) % B.length]);                // after u, up to the one before v
          }
          return a;
        }
      }
    }
    return null;
  }

  // the piece rotated to start at its lowest corner (x, then y): the same shape is always written the same way
  function canonical(piece) {
    let at = 0;
    for (let i = 1; i < piece.length; i++) {
      if (piece[i][0] < piece[at][0] || (piece[i][0] === piece[at][0] && piece[i][1] < piece[at][1])) {
        at = i;
      }
    }
    return piece.slice(at).concat(piece.slice(0, at));
  }

  // how thin a convex piece is: the least over its edges of the greatest distance of a corner from that edge's line
  function pieceWidth(piece) {
    let best = Infinity;
    for (let i = 0; i < piece.length; i++) {
      const a = piece[i];
      const b = piece[(i + 1) % piece.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len === 0) {
        continue;
      }
      let far = 0;
      for (const q of piece) {
        far = Math.max(far, Math.abs(cross(a, b, q)) / len);
      }
      best = Math.min(best, far);
    }
    return best;
  }

  // The convex pieces of a closed shape (Hertel-Mehlhorn over an ear clipping), each of 8 corners at most, in a fixed
  // order: { ok, pieces: [[[x, y], ...], ...], convex, thin: [piece index] } or { ok: false, error }
  // `convex`: the shape is one convex piece already (so the pieces are its own corners, nothing is cut).
  function decompose(points) {
    const a = analyze(points);
    if (!a.ok) {
      return { ok: false, error: a.errors[0].text };
    }
    const p = removeCollinear(positive(points));
    if (p.length < 3) {
      return { ok: false, error: '모든 꼭짓점이 한 줄 위에 있습니다.' };
    }
    let pieces;
    let convex = false;
    if (isConvex(p) && p.length <= MAX_PIECE) {
      pieces = [canonical(p)];
      convex = true;
    } else {
      const tris = triangulate(p);
      if (tris === null) {
        return { ok: false, error: '조각으로 나누지 못했습니다(꼭짓점이 겹치거나 아주 가까운지 보세요).' };
      }
      let polys = tris;
      for (let changed = true; changed;) {
        changed = false;
        for (let i = 0; i < polys.length && !changed; i++) {
          for (let j = i + 1; j < polys.length && !changed; j++) {
            const m = joinPieces(polys[i], polys[j]);
            if (m === null) {
              continue;
            }
            const pts = removeCollinear(m.map((k) => p[k]));
            if (pts.length <= MAX_PIECE && isConvex(pts)) {
              polys[i] = m;
              polys.splice(j, 1);
              changed = true;
            }
          }
        }
      }
      pieces = polys.map((m) => canonical(removeCollinear(m.map((k) => p[k]))));
      convex = pieces.length === 1;
    }
    const thin = [];
    pieces.forEach((q, i) => {
      if (pieceWidth(q) < 1) {
        thin.push(i);
      }
    });
    return { ok: true, pieces, convex, thin };
  }

  // the convex hull (positive area2, no straight corners)
  function hull(points) {
    const pts = copyPoints(points).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const uniq = pts.filter((q, i) => i === 0 || q[0] !== pts[i - 1][0] || q[1] !== pts[i - 1][1]);
    if (uniq.length < 3) {
      return uniq;
    }
    const build = (list) => {
      const out = [];
      for (const q of list) {
        while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) {
          out.pop();
        }
        out.push(q);
      }
      out.pop();
      return out;
    };
    return build(uniq).concat(build(uniq.slice().reverse()));
  }

  // a convex polygon with corners left out, always the one that takes the least area, until n are left (inside the
  // hull still; a copy)
  function reduceTo(poly, n) {
    const q = copyPoints(poly);
    while (q.length > n) {
      let best = 0;
      let least = Infinity;
      for (let i = 0; i < q.length; i++) {
        const a = Math.abs(cross(q[(i + q.length - 1) % q.length], q[i], q[(i + 1) % q.length]));
        if (a < least) {
          least = a;
          best = i;
        }
      }
      q.splice(best, 1);
    }
    return q;
  }

  // ---------------------------------------------------------------- the hit shape a model asks for

  const roundPoly = (list) => list.map((q) => [+fmt(q[0]), +fmt(q[1])]);

  // Mirrors px_dobj.c m_setHitPolygon on the 4-decimal numbers exportSf writes, so a polygon that rounds into
  // duplicate corners, a tiny inward dent (> 1e-9 * len) or zero area is caught and repaired before export.
  function hostAccepts(poly) {
    const n = poly.length;
    if (n < 3 || n > MAX_PIECE) {
      return false;
    }
    let area = 0;
    let ref = 0;
    for (let k = 0; k < n; k++) {
      const xk = poly[k][0];
      const yk = poly[k][1];
      if (!isNum(xk) || !isNum(yk) || Math.abs(xk) > 1e9 || Math.abs(yk) > 1e9) {
        return false;
      }
      const j = (k + 1) % n;
      const xj = poly[j][0];
      const yj = poly[j][1];
      if (xk === xj && yk === yj) {
        return false;
      }
      area += xk * yj - xj * yk;
      ref += Math.abs(xk * yj) + Math.abs(xj * yk);
    }
    if (!(Math.abs(area) > 1e-12 * ref)) {
      return false;
    }
    const sgn = area > 0 ? 1 : -1;
    let turn = 0;
    for (let k = 0; k < n; k++) {
      const i = (k + n - 1) % n;
      const j = (k + 1) % n;
      const ax = poly[k][0] - poly[i][0];
      const ay = poly[k][1] - poly[i][1];
      const bx = poly[j][0] - poly[k][0];
      const by = poly[j][1] - poly[k][1];
      const cr = sgn * (ax * by - ay * bx);
      const dot = ax * bx + ay * by;
      const len = Math.hypot(ax, ay) * Math.hypot(bx, by);
      if (cr < -1e-9 * len || (cr <= 1e-9 * len && dot < 0)) {
        return false;
      }
      turn += Math.atan2(cr, dot);
    }
    return Math.abs(turn - 2 * Math.PI) <= 1e-6;
  }

  // What the host can be given for the model's hit shape (the hit points from the center of the box round `points`):
  //   { kind: 'none' }
  //   { kind: 'box', w, h, dx, dy }  { kind: 'circle', r, dx, dy }
  //   { kind: 'polygon', poly, parts, exact, notes }   poly: the one convex polygon of 3 to 8 corners setHitPolygon takes;
  //     parts: the convex pieces the shape really is (what setHitParts will take); exact: poly is the shape itself
  //   { kind: 'error', error }
  function hitOf(model) {
    const mode = model.hit.mode;
    if (mode === 'none') {
      return { kind: 'none' };
    }
    if (mode === 'box') {
      const h = model.hit;
      return { kind: 'box', w: h.w, h: h.h, dx: h.dx, dy: h.dy };
    }
    if (mode === 'circle') {
      const h = model.hit;
      return { kind: 'circle', r: h.r, dx: h.dx, dy: h.dy };
    }
    const src = mode === 'custom' ? model.hit.points : model.points;
    const what = mode === 'custom' ? '판정 다각형' : '도형';
    const d = decompose(src);
    if (!d.ok) {
      return { kind: 'error', error: `${what}: ${d.error}` };
    }
    const c = bbox(model.points);
    const center = (list) => list.map((q) => [q[0] - c.cx, q[1] - c.cy]);
    const notes = [];
    let poly;
    let exact = true;
    if (d.convex) {
      poly = d.pieces[0];
    } else {
      exact = false;
      const h = hull(src);
      poly = h.length > MAX_PIECE ? reduceTo(h, MAX_PIECE) : h;
      notes.push(d.pieces.length > 1 && !isConvexLoose(src)
        ? `오목한 모양이라 조각 ${d.pieces.length}개입니다. 호스트가 아직 한 조각만 받아 볼록 껍질(꼭짓점 ${poly.length}개)로 내보냅니다.`
        : `꼭짓점이 ${MAX_PIECE}개를 넘어 가장 덜 깎이는 꼭짓점부터 빼 ${poly.length}개로 내보냅니다.`);
    }
    let centered = center(poly);
    if (!hostAccepts(roundPoly(centered))) {
      const h = hull(roundPoly(centered));
      const fixed = h.length > MAX_PIECE ? reduceTo(h, MAX_PIECE) : h;
      if (!hostAccepts(roundPoly(fixed))) {
        return { kind: 'error', error: `${what}: 소수점 넷째 자리로 반올림하면 판정 다각형의 넓이가 사라집니다.` };
      }
      centered = canonical(fixed);
      if (exact) {
        exact = false;
        notes.push(`반올림 뒤 일직선에 가깝거나 겹친 꼭짓점을 정리해 볼록 껍질(꼭짓점 ${centered.length}개)로 내보냅니다.`);
      }
    }
    return { kind: 'polygon', poly: centered, parts: d.pieces.map(center), exact, notes, thin: d.thin };
  }

  // is the closed shape convex (straight corners allowed, either direction)?
  function isConvexLoose(points) {
    return isConvex(removeCollinear(positive(points)));
  }

  // ---------------------------------------------------------------- the points of px.Shape

  // The points px.Shape draws for the corners (px_shape.c pxs_raster, the fill with no line): the grid is centered on
  // the box round the corners; a point is in when the winding at its center is not 0 or the center is on an edge.
  //   { w, h, cells: Uint8Array(w * h), ox, oy }  cell (i, j) has its center at (cx + ox + i + 0.5, cy + oy + j + 0.5),
  //   (cx, cy) the center of the box (bbox(points).cx / .cy), ox = -w / 2.
  const EPS = 1e-7;

  function cellsFor(len) {
    return Math.max(0, Math.ceil(len - EPS));
  }

  function raster(points) {
    const b = bbox(points);
    const w = cellsFor(b.w);
    const h = cellsFor(b.h);
    const out = { w, h, cells: new Uint8Array(w * h), ox: -w / 2, oy: -h / 2 };
    if (w === 0 || h === 0) {
      return out;
    }
    const n = points.length;
    const xs = new Float64Array(n + 1);
    const ys = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) {
      xs[k] = points[k][0] - b.x0;
      ys[k] = points[k][1] - b.y0;
    }
    xs[n] = xs[0];
    ys[n] = ys[0];
    const gx = b.w / 2 - w / 2;
    const gy = b.h / 2 - h / 2;
    const crX = new Float64Array(n);
    const crD = new Int8Array(n);
    const cells = out.cells;
    for (let j = 0; j < h; j++) {
      const yc = gy + j + 0.5;
      let nc = 0;
      for (let k = 0; k < n; k++) {
        const y0 = ys[k];
        const y1 = ys[k + 1];
        let dir;
        if (y0 <= yc && yc < y1) {
          dir = 1;
        } else if (y1 <= yc && yc < y0) {
          dir = -1;
        } else {
          continue;
        }
        const x0 = xs[k];
        const cx = x0 + ((yc - y0) * (xs[k + 1] - x0)) / (y1 - y0);
        // insertion sort (typical scanline has 2..8 crossings; avoids per-row object allocations)
        let pos = nc;
        while (pos > 0 && crX[pos - 1] > cx) {
          crX[pos] = crX[pos - 1];
          crD[pos] = crD[pos - 1];
          pos--;
        }
        crX[pos] = cx;
        crD[pos] = dir;
        nc++;
      }
      if (nc === 0) {
        continue;
      }
      const rowOff = j * w;
      let at = 0;
      let wind = 0;
      for (let i = 0; i < w; i++) {
        const xc = gx + i + 0.5;
        while (at < nc && crX[at] < xc) {
          wind += crD[at++];
        }
        if (wind !== 0) {
          cells[rowOff + i] = 1;
        }
      }
    }
    for (let k = 0; k < n; k++) {                         // the outline: a center within EPS of an edge is in
      const x0 = xs[k];
      const y0 = ys[k];
      const x1 = xs[k + 1];
      const y1 = ys[k + 1];
      const ylo = Math.min(y0, y1);
      const yhi = Math.max(y0, y1);
      for (let j = Math.max(0, Math.floor(ylo - EPS - gy - 0.5)); j <= Math.ceil(yhi + EPS - gy - 0.5) && j < h; j++) {
        const yc = gy + j + 0.5;
        let ta = 0;
        let tb = 1;
        if (y1 !== y0) {
          ta = (yc - EPS - y0) / (y1 - y0);
          tb = (yc + EPS - y0) / (y1 - y0);
          if (ta > tb) {
            [ta, tb] = [tb, ta];
          }
          ta = Math.max(0, ta);
          tb = Math.min(1, tb);
          if (ta > tb) {
            continue;
          }
        } else if (!(Math.abs(y0 - yc) <= EPS)) {
          continue;
        }
        let xa = x0 + ta * (x1 - x0);
        let xb = x0 + tb * (x1 - x0);
        if (xa > xb) {
          [xa, xb] = [xb, xa];
        }
        const rowOff = j * w;
        for (let i = Math.max(0, Math.floor(xa - EPS - gx - 0.5)); i <= Math.ceil(xb + EPS - gx - 0.5) && i < w; i++) {
          if (cells[rowOff + i] === 0 && distToSegment(gx + i + 0.5, yc, x0, y0, x1, y1) <= EPS) {
            cells[rowOff + i] = 1;
          }
        }
      }
    }
    return out;
  }

  function distToSegment(px, py, x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const l = dx * dx + dy * dy;
    let t = 0;
    if (l > 0) {
      t = Math.min(1, Math.max(0, ((px - x0) * dx + (py - y0) * dy) / l));
    }
    return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
  }

  // ---------------------------------------------------------------- the module a shape is exported as

  const pointList = (list) => `{${list.map((q) => `{${fmt(q[0])}, ${fmt(q[1])}}`).join(', ')}}`;

  // The text of `name.sf`, or { error } when the shape cannot be exported (crossing edges, a hit shape that cannot be made).
  function exportSf(model, name) {
    const a = analyze(model.points);
    if (!a.ok) {
      return { error: `도형: ${a.errors[0].text}` };
    }
    const hit = hitOf(model);
    if (hit.kind === 'error') {
      return { error: hit.error };
    }
    const b = model.body;
    const out = [];
    out.push(HEADER);
    out.push(`-- 쓰기: import ${name}   let s = ${name}.spawn()   (그림만: ${name}.make(), 몸은 ${name}.body(s))`);
    out.push('import pixel as px');
    out.push('');
    out.push(`let COLOR = '${model.color}'`);
    out.push(`let POINTS = ${pointList(model.points)}`);
    if (hit.kind === 'polygon') {
      out.push(`-- 판정: 꼭짓점 상자의 가운데에서 잰 좌표. HIT는 호스트가 지금 받는 볼록 한 조각${hit.exact ? '' : '(껍질, 도형 그대로가 아님)'}`);
      out.push(`let HIT = {${pointList(hit.poly)}}`);
      if (!hit.exact) {
        out.push('-- 도형 그대로의 볼록 조각들(자료일 뿐이다. 호스트에 setHitParts가 생기면 이것을 쓴다)');
        out.push(`let HIT_PARTS = {${hit.parts.map(pointList).join(', ')}}`);
      }
    }
    out.push(`let BODY_KIND = '${b.kind}'`);
    out.push(`let BODY = {bounce = ${fmt(b.bounce)}, friction = ${fmt(b.friction)}, damping = ${fmt(b.damping)}, rotate = ${b.rotate}, sensor = ${b.sensor}, gravityScale = ${fmt(b.gravityScale)}}`);
    out.push('');
    out.push('-- 그림과 판정 모양만 만든다(몸은 body). color를 주면 그 색');
    out.push('func make(color = nil)');
    out.push('    let s = px.Shape(POINTS, if color == nil then COLOR else color)');
    if (hit.kind === 'polygon') {
      out.push('    s.setHitPolygon(HIT[0])');
    } else if (hit.kind === 'box') {
      out.push(`    s.setHitBox(${fmt(hit.w)}, ${fmt(hit.h)}, ${fmt(hit.dx)}, ${fmt(hit.dy)})`);
    } else if (hit.kind === 'circle') {
      out.push(`    s.setHitCircle(${fmt(hit.r)}, ${fmt(hit.dx)}, ${fmt(hit.dy)})`);
    }
    if (b.tag !== '') {
      out.push(`    s.setTag('${b.tag}')`);
    }
    out.push('    return s');
    out.push('end');
    out.push('');
    out.push('-- 편집기에서 정한 몸을 붙인다. kind를 주면 그 종류, opts의 키(onHit 같은 함수도)는 정한 값을 덮는다');
    out.push('func body(s, kind = nil, opts = nil)');
    out.push('    let k = if kind == nil then BODY_KIND else kind');
    out.push("    if k == 'none' then");
    out.push('        return s');
    out.push('    end');
    out.push('    let o = {bounce = BODY.bounce, friction = BODY.friction, sensor = BODY.sensor}');
    out.push("    if k == 'dynamic' then");
    out.push('        o.damping = BODY.damping');
    out.push('        o.rotate = BODY.rotate');
    out.push('        o.gravityScale = BODY.gravityScale');
    out.push('    end');
    out.push('    if opts ~= nil then');
    out.push('        for key, v in opts do');
    out.push('            o[key] = v');
    out.push('        end');
    out.push('    end');
    out.push('    return s.setBody(k, o)');
    out.push('end');
    out.push('');
    out.push('-- 만들고 몸까지');
    out.push('func spawn(kind = nil, opts = nil)');
    out.push('    return body(make(), kind, opts)');
    out.push('end');
    return { text: out.join('\n') + '\n', hit };
  }

  // The files of the little program that drops the shape on a floor, a ramp and a wall to see how it falls (run by
  // the IDE from a folder of its own): { 'config.sf', 'main.sf', 'shape_under_test.sf' } or { error }
  function previewFiles(model) {
    const ex = exportSf(model, 'shape_under_test');
    if (ex.error) {
      return { error: ex.error };
    }
    const big = Math.max(bbox(model.points).w, bbox(model.points).h) > 100;
    const W = big ? 800 : 480;
    const H = big ? 600 : 360;
    const main = [
      'import pixel as px',
      'import shape_under_test as shp',
      '',
      `let W = ${W}`,
      `let H = ${H}`,
      'px.setGravity(0, 900)',
      "px.Rect(W, 16, '#3a4a68').setXY(W / 2, H - 8).setBody('static')",
      "let ramp = px.Rect(W * 0.45, 10, '#3a4a68').setXY(W * 0.25, H * 0.5).setRot(18)",
      "ramp.setBody('static')",
      "px.Rect(10, H * 0.4, '#3a4a68').setXY(W - 5, H - 16 - H * 0.2).setBody('static')",
      "px.Text('click: drop   `: outlines   Esc: quit', '#9aa6c8').setXY(W / 2, 12)",
      '',
      'let made = {}',
      'func drop(x, y)',
      '    let o = shp.spawn()',
      '    o.setXY(x, y)',
      '    made:push(o)',
      '    if len(made) > 12 then',
      '        made[0].remove()',
      '        made:remove(0)',
      '    end',
      'end',
      'drop(W * 0.2, H * 0.2)',
      'drop(W * 0.7, H * 0.2)',
      'let was = false',
      'px.run(func(dt)',
      "    let now = px.mousePressed('left')",
      '    if now and not was then',
      '        drop(px.mouseX(), px.mouseY())',
      '    end',
      '    was = now',
      'end)',
      '',
    ].join('\n');
    const config = `const HOST = 'pixel'\nconst WIDTH = ${W}\nconst HEIGHT = ${H}\nconst BACKGROUND = '#1b2340'\n`;
    return { 'config.sf': config, 'main.sf': main, 'shape_under_test.sf': ex.text };
  }

  // ---------------------------------------------------------------- starting shapes

  const PRESETS = [
    { id: 'triangle', label: '삼각형', points: [[0, -18], [20, 16], [-20, 16]] },
    { id: 'square', label: '사각형', points: [[-16, -16], [16, -16], [16, 16], [-16, 16]] },
    { id: 'pentagon', label: '오각형', points: [[0, -20], [19, -6], [12, 16], [-12, 16], [-19, -6]] },
    { id: 'hexagon', label: '육각형', points: [[-20, 0], [-10, -17], [10, -17], [20, 0], [10, 17], [-10, 17]] },
    { id: 'star', label: '별', points: [[0, -20], [5, -6], [19, -6], [8, 3], [12, 16], [0, 8], [-12, 16], [-8, 3], [-19, -6], [-5, -6]] },
    { id: 'arrow', label: '화살표', points: [[-20, -6], [4, -6], [4, -16], [20, 0], [4, 16], [4, 6], [-20, 6]] },
    { id: 'ell', label: 'ㄴ자 (오목)', points: [[-16, -16], [-4, -16], [-4, 4], [16, 4], [16, 16], [-16, 16]] },
  ];

  const api = {
    MAX_POINTS, MAX_PIECE, MAX_SIDE, HIT_MODES, BODY_KINDS, HEADER, PRESETS,
    fmt, cross, area2, bbox, positive, copyPoints,
    defaultBody, defaultModel, parseModel, serialize, moduleNameOf, NAME_RE, RESERVED,
    analyze, segmentsMeet, removeCollinear, isConvex, isConvexLoose, triangulate, decompose, hull, reduceTo, pieceWidth,
    hitOf, hostAccepts, raster, exportSf, previewFiles,
  };
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SofiaShapeCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
