// The shape editor of the IDE: what a click on a `name.shape.json` opens (a tab, like the picture and the sound tabs).
// Corners are put, dragged, inserted and deleted on a canvas; the hit shape and the body are chosen in the side panel;
// `name.sf` is exported beside the file; and a button runs the pixel host on a little program that drops the shape on a
// floor, a ramp and a wall, to see how it falls. The rules are in shape-core.js (SofiaShapeCore), the design in
// Shape편집기-계획.md.
//
// The page makes one editor (SofiaShapeEditor.create(host)) and gives it a session per tab: the model of the file, its
// history, its view. The file is written by itself, a moment after each change (nothing to save; undo is in the session).
//
// host: { container, write(file, text), read(file), preview(files), copy(text), refreshTree(), confirm(text), notify(text, kind) }
'use strict';

(function (root) {
  const C = root.SofiaShapeCore;
  const PIECE_COLORS = ['#ff7a7a', '#7aff9a', '#7ab4ff', '#ffd27a', '#d27aff', '#7affef', '#ff7ad2', '#c8ff7a'];
  const GRID_COLOR = '#262a31';
  const GRID8_COLOR = '#323844';
  const HIT_COLOR = '#4fd1ff';
  const HIT_APPROX_COLOR = '#ffb347';
  const ERR_COLOR = '#ff5d5d';
  const PICK = 9;                           // how near (screen points) a click must be to a corner
  const EDGE_PICK = 7;
  const LIMIT = C.MAX_SIDE / 2;
  const HISTORY = 200;

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'text') {
        e.textContent = v;
      } else if (k === 'class') {
        e.className = v;
      } else if (k in e) {
        e[k] = v;
      } else {
        e.setAttribute(k, v);
      }
    }
    for (const kid of kids) {
      e.append(kid);
    }
    return e;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function create(host) {
    const box = host.container;
    box.textContent = '';
    const F = {};                           // the controls by name
    let s = null;                           // the session shown
    let raf = 0;
    let noticeTimer = 0;

    // ------------------------------------------------------------ the page

    const mkButton = (text, title, on) => {
      const b = el('button', { class: 'tb-btn', text, title, type: 'button' });
      b.addEventListener('click', () => on(b));
      return b;
    };

    const bar = el('div', { id: 'shape-bar' });
    F.tools = {};
    for (const [id, label, title] of [['draw', '✎ 그리기', '그리기 (V): 점 찍기. 닫힌 뒤에는 변을 눌러 점 끼우기, 점을 끌어 옮기기'], ['move', '✥ 옮기기', '옮기기 (S): 점이나 변 끌기, 빈 곳 끌면 화면 이동'], ['del', '✕ 지우기', '지우기 (D): 점을 눌러 없앤다']]) {
      F.tools[id] = mkButton(label, title, () => setTool(id));
      bar.append(F.tools[id]);
    }
    bar.append(el('span', { class: 'tb-sep' }));
    F.undo = mkButton('↶', '실행 취소 (Ctrl+Z)', () => undo());
    F.redo = mkButton('↷', '다시 실행 (Ctrl+Y)', () => redo());
    F.fit = mkButton('맞춤', '창에 맞추기 (F)', () => { fit(); invalidate(); });
    bar.append(F.undo, F.redo, F.fit, el('span', { class: 'tb-sep' }));
    bar.append(el('span', { class: 'shape-label', text: '점 맞춤' }));
    F.snap = el('select', { title: '점이 놓이는 간격' });
    F.snap.append(el('option', { value: '1', text: '1점' }), el('option', { value: '0.5', text: '반 점' }));
    F.snap.addEventListener('change', () => {
      if (s) {
        s.snap = Number(F.snap.value);
      }
      canvas.focus();
    });
    bar.append(F.snap, el('span', { class: 'shape-gap' }));
    F.title = el('span', { id: 'shape-title' });
    bar.append(F.title);

    const stage = el('div', { id: 'shape-stage' });
    const canvas = el('canvas', { id: 'shape-canvas', tabIndex: 0 });
    stage.append(canvas);
    const ctx = canvas.getContext('2d');

    const side = el('div', { id: 'shape-side' });
    const foot = el('div', { id: 'shape-foot' });
    F.pos = el('span', { id: 'shape-pos' });
    F.msg = el('span', { id: 'shape-msg' });
    F.saved = el('span', { id: 'shape-saved' });
    foot.append(F.pos, F.msg, F.saved);
    box.append(bar, el('div', { id: 'shape-main' }, stage, side), foot);

    // ---- the side panel: built once, the values set by syncPanel
    const section = (title) => {
      const d = el('div', { class: 'shape-sec' }, el('div', { class: 'shape-sec-title', text: title }));
      side.append(d);
      return d;
    };
    const row = (parent, label, ...ctl) => {
      const r = el('div', { class: 'shape-row' }, el('label', { text: label }), ...ctl);
      parent.append(r);
      return r;
    };
    const num = (key, min, step, onSet) => {
      const i = el('input', { type: 'number', min: String(min), step: String(step), class: 'shape-num' });
      i.addEventListener('change', () => {
        const v = Number(i.value);
        if (!s || !Number.isFinite(v) || v < min) {
          if (s && Number.isFinite(v) && v < min) {
            notice(`${min} 이상의 숫자를 입력하세요.`, true);
          }
          syncPanel();
          return;
        }
        onSet(v);
        afterEdit();
      });
      F[key] = i;
      return i;
    };

    const secShape = section('도형');
    F.preset = el('select', { title: '시작 모양으로 바꾼다' });
    F.preset.append(el('option', { value: '', text: '바꾸기…' }));
    for (const p of C.PRESETS) {
      F.preset.append(el('option', { value: p.id, text: p.label }));
    }
    F.preset.addEventListener('change', () => {
      const p = C.PRESETS.find((q) => q.id === F.preset.value);
      F.preset.value = '';
      if (s && p) {
        s.model.points = C.copyPoints(p.points);
        s.open.main = false;
        s.target = 'main';
        s.sel = [];
        afterEdit(true);
      }
    });
    row(secShape, '시작 모양', F.preset);
    F.color = el('input', { type: 'color', title: '색' });
    F.colorText = el('input', { type: 'text', class: 'shape-text', maxLength: 7, title: '#rrggbb' });
    F.color.addEventListener('input', () => {
      if (s) {
        s.model.color = F.color.value;
        F.colorText.value = F.color.value;
        if (s.rcache) {
          s.rcache.color = '';
        }
        scheduleSave();
        invalidate();
      }
    });
    F.color.addEventListener('change', () => afterEdit());
    F.colorText.addEventListener('change', () => {
      if (s && /^#[0-9a-fA-F]{6}$/.test(F.colorText.value)) {
        s.model.color = F.colorText.value.toLowerCase();
        afterEdit();
      } else {
        syncPanel();
      }
    });
    row(secShape, '색', F.color, F.colorText);
    const ops = el('div', { class: 'shape-row shape-ops' });
    for (const [text, title, f] of [
      ['새로', '점을 모두 지우고 처음부터 찍는다', () => clearTarget()],
      ['가운데', '그림 상자의 가운데를 (0, 0)에 맞춘다', () => centerShape()],
      ['↔', '좌우로 뒤집기', () => transform((x, y) => [-x, y])],
      ['↕', '위아래로 뒤집기', () => transform((x, y) => [x, -y])],
      ['⟳', '시계 방향으로 90도 돌리기', () => transform((x, y) => [-y, x], true)],
    ]) {
      ops.append(mkButton(text, title, f));
    }
    secShape.append(ops);
    F.info = el('div', { class: 'shape-info' });
    secShape.append(F.info);
    F.checks = el('div', { class: 'shape-checks' });
    secShape.append(F.checks);

    const secHit = section('판정 모양');
    F.hitMode = el('select', { title: '부딪힘과 누르기와 hitsPoint가 보는 모양' });
    for (const [v, t] of [['shape', '도형대로'], ['custom', '직접 그리기'], ['box', '상자'], ['circle', '원'], ['none', '바꾸지 않음']]) {
      F.hitMode.append(el('option', { value: v, text: t }));
    }
    F.hitMode.addEventListener('change', () => {
      if (s) {
        setHitMode(F.hitMode.value);
        afterEdit();
      }
    });
    row(secHit, '방식', F.hitMode);
    F.hitBox = el('div', { class: 'shape-fields' });
    row(F.hitBox, '너비', num('hitW', 0, 1, (v) => { s.model.hit.w = v; }));
    row(F.hitBox, '높이', num('hitH', 0, 1, (v) => { s.model.hit.h = v; }));
    F.hitCircle = el('div', { class: 'shape-fields' });
    row(F.hitCircle, '반지름', num('hitR', 0, 0.5, (v) => { s.model.hit.r = v; }));
    F.hitOffset = el('div', { class: 'shape-fields' });
    row(F.hitOffset, 'dx', num('hitDx', -512, 0.5, (v) => { s.model.hit.dx = v; }));
    row(F.hitOffset, 'dy', num('hitDy', -512, 0.5, (v) => { s.model.hit.dy = v; }));
    F.hitEdit = mkButton('판정 다각형 편집', '캔버스에서 판정 다각형의 점을 고친다 (그림은 흐리게)', () => {
      if (s && s.model.hit.mode === 'custom') {
        s.target = s.target === 'hit' ? 'main' : 'hit';
        s.sel = [];
        syncPanel();
        invalidate();
      }
    });
    secHit.append(F.hitBox, F.hitCircle, F.hitOffset, F.hitEdit);
    F.hitInfo = el('div', { class: 'shape-info' });
    secHit.append(F.hitInfo);

    const secBody = section('몸');
    F.bodyKind = el('select', { title: 'setBody의 종류' });
    for (const k of C.BODY_KINDS) {
      F.bodyKind.append(el('option', { value: k, text: { none: '없음(판정만)', static: 'static (고정)', dynamic: 'dynamic (움직임)', kinematic: 'kinematic (끌고 감)' }[k] }));
    }
    F.bodyKind.addEventListener('change', () => {
      if (s) {
        s.model.body.kind = F.bodyKind.value;
        afterEdit();
      }
    });
    row(secBody, '종류', F.bodyKind);
    row(secBody, 'bounce', num('bBounce', 0, 0.1, (v) => { s.model.body.bounce = v; }));
    row(secBody, 'friction', num('bFriction', 0, 0.1, (v) => { s.model.body.friction = v; }));
    F.bodySensor = el('input', { type: 'checkbox', title: '밀어내지 않고 겹침 사건만' });
    F.bodySensor.addEventListener('change', () => {
      if (s) {
        s.model.body.sensor = F.bodySensor.checked;
        afterEdit();
      }
    });
    row(secBody, 'sensor', F.bodySensor);
    row(secBody, 'damping', num('bDamping', 0, 0.5, (v) => { s.model.body.damping = v; }));
    F.bodyRotate = el('input', { type: 'checkbox', title: '부딪혀 돈다 (dynamic만)' });
    F.bodyRotate.addEventListener('change', () => {
      if (s) {
        s.model.body.rotate = F.bodyRotate.checked;
        afterEdit();
      }
    });
    row(secBody, 'rotate', F.bodyRotate);
    row(secBody, 'gravityScale', num('bGravity', -100, 0.1, (v) => { s.model.body.gravityScale = v; }));
    F.tag = el('input', { type: 'text', class: 'shape-text', maxLength: 32, title: 'setTag: 글자·숫자·_ . - 32자까지' });
    F.tag.addEventListener('change', () => {
      if (s && /^[\p{L}\p{N}_.-]{0,32}$/u.test(F.tag.value)) {
        s.model.body.tag = F.tag.value;
        afterEdit();
      } else {
        notice('이름표는 글자·숫자·_ . - 로 32자까지입니다.', true);
        syncPanel();
      }
    });
    row(secBody, '이름표', F.tag);
    F.bodyInfo = el('div', { class: 'shape-info', text: 'damping·rotate·gravityScale은 dynamic에서만 쓰입니다.' });
    secBody.append(F.bodyInfo);

    const secOut = section('내보내기와 시험');
    F.preview = mkButton('▶ 떨어뜨려 보기', '바닥과 비탈과 벽 위에 떨어뜨려 본다 (pixel 창. 클릭: 하나 더, `: 몸 테두리)', () => preview());
    F.export = mkButton('내보내기', '같은 폴더에 이름.sf를 쓴다', () => doExport());
    F.copy = mkButton('코드 복사', '내보낼 코드를 클립보드에 넣는다', () => copyCode());
    secOut.append(el('div', { class: 'shape-row shape-ops' }, F.preview, F.export, F.copy));
    F.outInfo = el('div', { class: 'shape-info' });
    secOut.append(F.outInfo);

    // ------------------------------------------------------------ the session

    // a session for a tab: the model of a file (null when it cannot be had) and what the tab remembers
    function session(file, model, text) {
      const name = C.moduleNameOf(file.slice(Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')) + 1));
      const sess = {
        path: file, name, model, saved: text, cur: '', undo: [], redo: [], tool: 'draw', target: 'main', snap: 1,
        open: { main: model.points.length < 3, hit: false }, sel: [], hilite: null, zoom: 0, ox: 0, oy: 0, fitted: false,
        timer: 0, savedAt: null, hover: null, drag: null, rcache: null, dirty: false, writing: null, space: false,
        problem: null, incompleteNoted: false, closed: false, moving: false,
      };
      sess.cur = snapOf(sess);
      return sess;
    }

    // what the history keeps: the model and which polygons are still being drawn (closing a shape is an edit too)
    function snapOf(sess) {
      return JSON.stringify({ model: sess.model, open: { main: sess.open.main, hit: sess.open.hit } });
    }

    function reload(sess, model, text) {
      sess.model = model;
      sess.saved = text;
      sess.undo = [];
      sess.redo = [];
      sess.open = { main: model.points.length < 3, hit: false };
      sess.cur = snapOf(sess);
      sess.target = 'main';
      sess.sel = [];
      sess.rcache = null;
      if (s === sess) {
        refresh();
        syncPanel();
        invalidate();
      }
    }

    function show(sess) {
      if (s && s !== sess) {
        s.space = false;
        saveNow(s);
      }
      s = sess;
      if (!s) {
        return;
      }
      s.space = false;
      F.title.textContent = s.path.slice(Math.max(s.path.lastIndexOf('\\'), s.path.lastIndexOf('/')) + 1);
      F.snap.value = String(s.snap);
      refresh();
      syncPanel();
      const mine = s;
      requestAnimationFrame(() => {
        if (s !== mine) {
          return;
        }
        resize();
        if (!s.fitted) {
          fit();
        }
        invalidate();
        canvas.focus({ preventScroll: true });
      });
    }

    // ------------------------------------------------------------ the model's own state

    const poly = (t = s.target) => (t === 'hit' ? s.model.hit.points : s.model.points);
    const isOpen = (t = s.target) => s.open[t] === true;
    const grid = () => s.snap;
    const snapv = (v) => Math.round(v / grid()) * grid();

    // the checks, the hit shape and the picture of the shape: after the corners or the choices changed
    function refresh() {
      const m = s.model;
      const pts = m.points;
      s.analysis = isOpen('main') || pts.length < 3 ? { ok: false, errors: [], warnings: [], open: true, w: 0, h: 0 } : C.analyze(pts);
      s.hitInfo = !s.analysis.ok ? null : C.hitOf(m);
      if (m.hit.mode === 'custom' && !isOpen('hit')) {
        s.hitAnalysis = C.analyze(m.hit.points);
      } else {
        s.hitAnalysis = null;
      }
      s.box = pts.length > 0 ? C.bbox(pts) : { cx: 0, cy: 0, w: 0, h: 0 };
      s.rcache = null;
    }

    // the model changed by an edit: one entry of history, a save a moment later
    function commit() {
      const now = snapOf(s);
      if (now === s.cur) {
        return false;
      }
      s.undo.push(s.cur);
      if (s.undo.length > HISTORY) {
        s.undo.shift();
      }
      s.cur = now;
      s.redo = [];
      s.hilite = null;
      scheduleSave();
      return true;
    }

    function afterEdit(refit = false) {
      commit();
      refresh();
      syncPanel();
      if (refit) {
        fit();
      }
      invalidate();
    }

    function restore(text) {
      const j = JSON.parse(text);
      s.model = j.model;
      s.cur = text;
      s.open = { main: j.open.main || s.model.points.length < 3, hit: s.model.hit.mode === 'custom' && (j.open.hit || s.model.hit.points.length < 3) };
      if (s.target === 'hit' && s.model.hit.mode !== 'custom') {
        s.target = 'main';
      }
      s.sel = [];
      s.hilite = null;
      refresh();
      syncPanel();
      scheduleSave();
      invalidate();
    }

    function undo() {
      if (s && s.undo.length > 0) {
        s.redo.push(s.cur);
        restore(s.undo.pop());
      }
    }

    function redo() {
      if (s && s.redo.length > 0) {
        s.undo.push(s.cur);
        restore(s.redo.pop());
      }
    }

    // ------------------------------------------------------------ saving

    function scheduleSave() {
      clearTimeout(s.timer);
      s.timer = 0;
      s.dirty = true;
      const mine = s;
      if (!mine.moving && !mine.closed) {
        mine.timer = setTimeout(() => {
          if (!mine.closed && !mine.moving) {
            saveNow(mine);
          }
        }, 450);
      }
      syncSaved();
    }

    function setMoving(sess, on) {
      if (!sess) {
        return;
      }
      sess.moving = !!on;
      if (sess.moving) {
        clearTimeout(sess.timer);
        sess.timer = 0;
      } else if (!sess.closed && sess.dirty && !sess.timer) {
        sess.timer = setTimeout(() => {
          if (!sess.closed && !sess.moving) {
            saveNow(sess);
          }
        }, 450);
      }
    }

    function repath(sess, newPath) {
      if (!sess || !newPath) {
        return;
      }
      sess.path = newPath;
      sess.name = C.moduleNameOf(newPath.slice(Math.max(newPath.lastIndexOf('\\'), newPath.lastIndexOf('/')) + 1));
      if (s === sess) {
        syncSaved();
      }
    }

    function discard(sess) {
      if (!sess) {
        return;
      }
      sess.closed = true;
      clearTimeout(sess.timer);
      sess.timer = 0;
    }

    // writes the file now when it changed (and has 3 corners at least); serializes concurrent writes per session
    function saveNow(sess) {
      clearTimeout(sess.timer);
      sess.timer = 0;
      const run = async () => {
        if (sess.moving) {
          return false;
        }
        if (sess.closed || !sess.dirty) {
          return true;
        }
        if (sess.model.points.length < 3 || (sess.model.hit.mode === 'custom' && sess.model.hit.points.length < 3)) {
          // BUG-06 / D1(a): incomplete shape stays dirty (confirm on close) without blocking F5; notify once
          sess.problem = '점이 3개 미만이라 저장하지 않았습니다';
          if (!sess.incompleteNoted) {
            sess.incompleteNoted = true;
            host.notify(`${sess.path}: 도형이 미완성(점 3개 미만)이라 디스크의 이전 버전으로 유지됩니다.`, 'info');
          }
          if (s === sess) {
            syncSaved();
          }
          return true;
        }
        sess.problem = null;
        sess.incompleteNoted = false;
        const text = C.serialize(sess.model);
        if (text === sess.saved) {
          sess.dirty = false;
          if (s === sess) {
            syncSaved();
          }
          return true;
        }
        const r = await host.write(sess.path, text);
        if (r && r.error) {
          host.notify(`${sess.path}: 저장하지 못했습니다: ${r.error}`, 'stderr');
          return false;
        }
        sess.saved = text;
        const stillDirty = C.serialize(sess.model) !== text;
        sess.dirty = stillDirty;
        sess.savedAt = new Date();
        if (s === sess) {
          syncSaved();
        }
        if (stillDirty && !sess.timer && !sess.closed && !sess.moving) {
          sess.timer = setTimeout(() => {
            if (!sess.closed && !sess.moving) {
              saveNow(sess);
            }
          }, 450);
        }
        return true;
      };
      const prev = sess.writing || Promise.resolve(true);
      const next = prev.then(run, run);
      sess.writing = next;
      next.finally(() => {
        if (sess.writing === next) {
          sess.writing = null;
        }
      });
      return next;
    }

    function syncSaved() {
      if (!s) {
        return;
      }
      const short = s.model.points.length < 3 || (s.model.hit.mode === 'custom' && s.model.hit.points.length < 3);
      F.saved.textContent = short ? '점이 3개가 되면 저장됩니다' : s.dirty ? '저장 중…' : s.savedAt ? `저장됨 ${s.savedAt.toLocaleTimeString()}` : '저장됨';
      F.saved.classList.toggle('warn', short);
    }

    function flush() {
      return s ? saveNow(s) : Promise.resolve(true);
    }

    // ------------------------------------------------------------ the panel

    function notice(text, bad) {
      F.msg.textContent = text;
      F.msg.classList.toggle('bad', !!bad);
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { F.msg.textContent = ''; F.msg.classList.remove('bad'); }, 5000);
    }

    function setTool(id) {
      if (s) {
        s.tool = id;
      }
      syncTools();
      canvas.focus();
    }

    function syncTools() {
      for (const [id, b] of Object.entries(F.tools)) {
        b.classList.toggle('on', !!s && s.tool === id);
      }
      F.undo.disabled = !s || s.undo.length === 0;
      F.redo.disabled = !s || s.redo.length === 0;
    }

    function setInput(i, v) {
      if (document.activeElement !== i) {
        i.value = String(v);
      }
    }

    function listOf(parent, items) {
      parent.textContent = '';
      for (const [text, cls, click] of items) {
        const d = el('div', { class: cls, text });
        if (click) {
          d.classList.add('click');
          d.addEventListener('click', click);
        }
        parent.append(d);
      }
    }

    function syncDynamicInfo() {
      if (!s) {
        return;
      }
      const m = s.model;
      const a = s.analysis;
      const b = s.box;
      const bits = [`꼭짓점 ${m.points.length}개`];
      if (m.points.length >= 3) {
        bits.push(`그림 ${C.fmt(b.w)} × ${C.fmt(b.h)}점`);
      }
      if (s.hitInfo && s.hitInfo.kind === 'polygon') {
        bits.push(`볼록 조각 ${s.hitInfo.parts.length}개`);
      }
      listOf(F.info, [[bits.join(' · '), '']]);
      const checks = [];
      if (isOpen('main')) {
        checks.push([m.points.length >= 3 ? '닫히지 않았습니다. 첫 점을 누르거나 Enter로 닫으세요.' : '점을 3개 이상 찍고 닫으세요.', 'warn']);
      } else if (a.ok) {
        checks.push(['✔ 도형이 올바릅니다.', 'ok']);
      }
      for (const e of a.errors) {
        checks.push([`✖ ${e.text}`, 'bad', () => { s.hilite = { target: 'main', verts: e.verts, edges: e.edges }; invalidate(); }]);
      }
      for (const w of a.warnings) {
        checks.push([`⚠ ${w.text}`, 'warn']);
      }
      if (s.hitAnalysis && !s.hitAnalysis.ok) {
        for (const e of s.hitAnalysis.errors) {
          checks.push([`✖ 판정 다각형: ${e.text}`, 'bad', () => { s.hilite = { target: 'hit', verts: e.verts, edges: e.edges }; invalidate(); }]);
        }
      }
      listOf(F.checks, checks);

      const hi = [];
      const h = s.hitInfo;
      if (m.hit.mode === 'none') {
        hi.push(['판정 모양을 바꾸지 않습니다(그림 상자).', '']);
      } else if (!h) {
        hi.push(['도형이 올바르지 않아 판정을 만들 수 없습니다.', 'warn']);
      } else if (h.kind === 'error') {
        hi.push([`✖ ${h.error}`, 'bad']);
      } else if (h.kind === 'polygon') {
        hi.push([h.exact ? `✔ 볼록 다각형 ${h.poly.length}개 꼭짓점 그대로 (setHitPolygon)` : `⚠ 호스트에 보내는 모양: 꼭짓점 ${h.poly.length}개의 볼록 다각형`, h.exact ? 'ok' : 'warn']);
        for (const n of h.notes) {
          hi.push([n, 'warn']);
        }
        if (h.thin.length > 0) {
          hi.push([`⚠ 조각 ${h.thin.map((i) => i + 1).join(', ')}번이 1점보다 얇습니다. 엔진이 합칠 수 있습니다.`, 'warn']);
        }
        hi.push(['하늘색 점선이 호스트가 쓰는 모양, 색 조각은 도형의 볼록 조각입니다.', '']);
      } else if (h.kind === 'box') {
        hi.push(['setHitBox: 점선 상자 (너비·높이는 점 격자 기준, dx·dy는 그 가운데에서).', '']);
      } else if (h.kind === 'circle') {
        hi.push(['setHitCircle: 점선 원.', '']);
      }
      listOf(F.hitInfo, hi);

      const canExport = a.ok && (!h || h.kind !== 'error');
      F.export.disabled = !s.name || !canExport;
      F.preview.disabled = !canExport;
      F.copy.disabled = !canExport;
    }

    function syncPanel() {
      syncTools();
      if (!s) {
        return;
      }
      const m = s.model;
      F.color.value = m.color;
      setInput(F.colorText, m.color);
      F.hitMode.value = m.hit.mode;
      F.hitBox.hidden = m.hit.mode !== 'box';
      F.hitCircle.hidden = m.hit.mode !== 'circle';
      F.hitOffset.hidden = !(m.hit.mode === 'box' || m.hit.mode === 'circle');
      F.hitEdit.hidden = m.hit.mode !== 'custom';
      F.hitEdit.classList.toggle('on', s.target === 'hit');
      F.hitEdit.textContent = s.target === 'hit' ? '← 그림 다각형으로' : '판정 다각형 편집';
      if (m.hit.mode === 'box') {
        setInput(F.hitW, m.hit.w);
        setInput(F.hitH, m.hit.h);
      } else if (m.hit.mode === 'circle') {
        setInput(F.hitR, m.hit.r);
      }
      if (m.hit.mode === 'box' || m.hit.mode === 'circle') {
        setInput(F.hitDx, m.hit.dx);
        setInput(F.hitDy, m.hit.dy);
      }

      const k = m.body.kind;
      F.bodyKind.value = k;
      const dyn = k === 'dynamic';
      setInput(F.bBounce, m.body.bounce);
      setInput(F.bFriction, m.body.friction);
      setInput(F.bDamping, m.body.damping);
      setInput(F.bGravity, m.body.gravityScale);
      F.bodySensor.checked = m.body.sensor;
      F.bodyRotate.checked = m.body.rotate;
      setInput(F.tag, m.body.tag);
      for (const c of [F.bBounce, F.bFriction, F.bodySensor]) {
        c.disabled = k === 'none';
      }
      for (const c of [F.bDamping, F.bodyRotate, F.bGravity]) {
        c.disabled = !dyn;
      }
      const out = [];
      if (!s.name) {
        out.push(['이 파일 이름으로는 내보낼 수 없습니다. 영문 소문자로 시작하는 이름(rock.shape.json)으로 바꾸세요.', 'warn']);
      } else {
        out.push([`내보내면 ${s.name}.sf: import ${s.name} 뒤 ${s.name}.spawn() (그림만 ${s.name}.make())`, '']);
      }
      listOf(F.outInfo, out);
      F.export.textContent = s.name ? `내보내기 → ${s.name}.sf` : '내보내기';
      syncDynamicInfo();
      syncSaved();
    }

    // ------------------------------------------------------------ the shape's actions

    function setHitMode(mode) {
      const m = s.model;
      const b = s.box;
      const cur = m.hit;
      if (mode === cur.mode) {
        return;
      }
      if (mode === 'shape' || mode === 'none') {
        m.hit = { mode };
      } else if (mode === 'box') {
        m.hit = { mode, w: Math.ceil(b.w), h: Math.ceil(b.h), dx: 0, dy: 0 };
      } else if (mode === 'circle') {
        m.hit = { mode, r: Math.max(b.w, b.h) / 2, dx: 0, dy: 0 };
      } else if (mode === 'custom') {
        const src = s.analysis.ok ? C.reduceTo(C.hull(m.points), C.MAX_PIECE) : C.copyPoints(m.points);
        m.hit = { mode, points: C.copyPoints(src.length >= 3 ? src : m.points) };
        s.open.hit = m.hit.points.length < 3;
      }
      if (s.target === 'hit' && mode !== 'custom') {
        s.target = 'main';
      }
      s.sel = [];
    }

    function clearTarget() {
      if (!s) {
        return;
      }
      const t = s.target;
      if (t === 'hit') {
        s.model.hit.points = [];
      } else {
        s.model.points = [];
      }
      s.open[t] = true;
      s.sel = [];
      s.tool = 'draw';
      afterEdit();
      notice('점을 찍어 새로 그리세요. 첫 점을 다시 누르면 닫힙니다.');
    }

    // a change of every corner: of the shape, and the custom hit polygon with it
    function transform(f, turn) {
      if (!s || s.model.points.length === 0) {
        return;
      }
      const m = s.model;
      const map = (list) => list.map((q) => { const r = f(q[0], q[1]); return [limit(r[0] + 0), limit(r[1] + 0)]; });
      m.points = map(m.points);
      if (m.hit.mode === 'custom') {
        m.hit.points = map(m.hit.points);
      } else if (m.hit.mode === 'box' || m.hit.mode === 'circle') {
        const d = f(m.hit.dx, m.hit.dy);
        m.hit.dx = limit(d[0] + 0);
        m.hit.dy = limit(d[1] + 0);
        if (turn && m.hit.mode === 'box') {
          [m.hit.w, m.hit.h] = [m.hit.h, m.hit.w];
        }
      }
      s.sel = [];
      afterEdit(true);
    }

    function centerShape() {
      if (!s || s.model.points.length === 0) {
        return;
      }
      const b = C.bbox(s.model.points);
      const dx = -snapv(b.cx);
      const dy = -snapv(b.cy);
      if (dx === 0 && dy === 0) {
        return;
      }
      const m = s.model;
      m.points = m.points.map((q) => [limit(q[0] + dx), limit(q[1] + dy)]);
      if (m.hit.mode === 'custom') {
        m.hit.points = m.hit.points.map((q) => [limit(q[0] + dx), limit(q[1] + dy)]);
      }
      afterEdit(true);
    }

    function deleteVertex(i) {
      const pts = poly();
      if (!isOpen() && pts.length <= 3) {
        notice('꼭짓점은 3개 아래로 줄일 수 없습니다. 모양을 바꾸려면 시작 모양이나 "새로"를 쓰세요.', true);
        return;
      }
      pts.splice(i, 1);
      s.sel = [];
      afterEdit();
    }

    function closeShape() {
      if (isOpen() && poly().length >= 3) {
        s.open[s.target] = false;
        afterEdit();
        notice('닫았습니다.');
      }
    }

    // ------------------------------------------------------------ the canvas

    const toWorld = (sx, sy) => [(sx - s.ox) / s.zoom, (sy - s.oy) / s.zoom];
    const toScreen = (wx, wy) => [wx * s.zoom + s.ox, wy * s.zoom + s.oy];

    function resize() {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, stage.clientWidth);
      const h = Math.max(1, stage.clientHeight);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
    }

    const cw = () => stage.clientWidth;
    const ch = () => stage.clientHeight;

    function fit() {
      if (!s) {
        return;
      }
      let pts = s.model.points.slice();
      if (s.model.hit.mode === 'custom') {
        pts = pts.concat(s.model.hit.points);
      }
      if (pts.length === 0) {
        s.zoom = 8;
        s.ox = cw() / 2;
        s.oy = ch() / 2;
      } else {
        const b = C.bbox(pts);
        const z = Math.min((cw() - 80) / Math.max(b.w, 8), (ch() - 80) / Math.max(b.h, 8));
        s.zoom = clamp(z >= 1 ? Math.floor(z) : z, 0.25, 48);
        s.ox = cw() / 2 - b.cx * s.zoom;
        s.oy = ch() / 2 - b.cy * s.zoom;
      }
      s.fitted = true;
    }

    function invalidate() {
      if (!raf) {
        raf = requestAnimationFrame(() => { raf = 0; draw(); });
      }
    }

    const rasterCv = document.createElement('canvas');
    const rasterCtx = rasterCv.getContext('2d');

    function rasterCanvas() {
      const hex = s.model.color;
      if (s.rcache && s.rcache.color === hex) {
        return s.rcache;
      }
      const r = s.rcache ? s.rcache.r : C.raster(s.model.points);
      let cv = null;
      if (r.w > 0 && r.h > 0) {
        if (rasterCv.width !== r.w || rasterCv.height !== r.h) {
          rasterCv.width = r.w;
          rasterCv.height = r.h;
        }
        const img = rasterCtx.createImageData(r.w, r.h);
        const R = parseInt(hex.slice(1, 3), 16);
        const G = parseInt(hex.slice(3, 5), 16);
        const B = parseInt(hex.slice(5, 7), 16);
        const data = img.data;
        const cells = r.cells;
        for (let i = 0; i < cells.length; i++) {
          if (cells[i]) {
            const p = i << 2;
            data[p] = R;
            data[p + 1] = G;
            data[p + 2] = B;
            data[p + 3] = 255;
          }
        }
        rasterCtx.putImageData(img, 0, 0);
        cv = rasterCv;
      }
      s.rcache = { cv, r, color: hex };
      return s.rcache;
    }

    function pathOf(list, close) {
      ctx.beginPath();
      list.forEach((q, i) => {
        const p = toScreen(q[0], q[1]);
        if (i === 0) {
          ctx.moveTo(p[0], p[1]);
        } else {
          ctx.lineTo(p[0], p[1]);
        }
      });
      if (close) {
        ctx.closePath();
      }
    }

    function drawGrid() {
      const z = s.zoom;
      const step = z >= 6 ? 1 : z >= 3 ? 2 : z >= 1.5 ? 4 : 8;
      const W = cw();
      const H = ch();
      const [x0, y0] = toWorld(0, 0);
      const [x1, y1] = toWorld(W, H);
      const xs0 = Math.floor(x0 / step) * step;
      const ys0 = Math.floor(y0 / step) * step;
      ctx.lineWidth = 1;

      // Batch into 3 stroke calls (minor, 8-cell, origin axes) instead of one call per line
      ctx.strokeStyle = GRID_COLOR;
      ctx.beginPath();
      for (let x = xs0; x <= x1; x += step) {
        if (x === 0 || x % 8 === 0) {
          continue;
        }
        const sx = Math.round(x * z + s.ox) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, H);
      }
      for (let y = ys0; y <= y1; y += step) {
        if (y === 0 || y % 8 === 0) {
          continue;
        }
        const sy = Math.round(y * z + s.oy) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();

      ctx.strokeStyle = GRID8_COLOR;
      ctx.beginPath();
      for (let x = Math.floor(x0 / 8) * 8; x <= x1; x += 8) {
        if (x === 0) {
          continue;
        }
        const sx = Math.round(x * z + s.ox) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, H);
      }
      for (let y = Math.floor(y0 / 8) * 8; y <= y1; y += 8) {
        if (y === 0) {
          continue;
        }
        const sy = Math.round(y * z + s.oy) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();

      ctx.strokeStyle = '#3d4a63';
      ctx.beginPath();
      if (0 >= x0 && 0 <= x1) {
        const sx = Math.round(s.ox) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, H);
      }
      if (0 >= y0 && 0 <= y1) {
        const sy = Math.round(s.oy) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();
    }

    function drawHit() {
      const m = s.model;
      const h = s.hitInfo;
      if (!h || h.kind === 'none' || h.kind === 'error') {
        return;
      }
      const b = s.box;
      ctx.save();
      ctx.lineWidth = 1.5;
      if (h.kind === 'polygon') {
        h.parts.forEach((part, i) => {
          pathOf(part.map((q) => [q[0] + b.cx, q[1] + b.cy]), true);
          ctx.fillStyle = `${PIECE_COLORS[i % PIECE_COLORS.length]}40`;
          ctx.fill();
          ctx.strokeStyle = `${PIECE_COLORS[i % PIECE_COLORS.length]}aa`;
          ctx.setLineDash([]);
          ctx.stroke();
        });
        pathOf(h.poly.map((q) => [q[0] + b.cx, q[1] + b.cy]), true);
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = h.exact ? HIT_COLOR : HIT_APPROX_COLOR;
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (h.kind === 'box') {
        const [a, c] = [toScreen(b.cx + h.dx - h.w / 2, b.cy + h.dy - h.h / 2), toScreen(b.cx + h.dx + h.w / 2, b.cy + h.dy + h.h / 2)];
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = HIT_COLOR;
        ctx.lineWidth = 2;
        ctx.strokeRect(a[0], a[1], c[0] - a[0], c[1] - a[1]);
      } else if (h.kind === 'circle') {
        const p = toScreen(b.cx + h.dx, b.cy + h.dy);
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = HIT_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p[0], p[1], Math.max(0, h.r * s.zoom), 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
      void m;
    }

    function drawPolygon(t, strong) {
      const pts = poly(t);
      if (pts.length === 0) {
        return;
      }
      const open = isOpen(t);
      const errEdges = new Set();
      const errVerts = new Set();
      if (t === 'main' && s.analysis) {
        for (const e of s.analysis.errors) {
          e.edges.forEach((i) => errEdges.add(i));
          e.verts.forEach((i) => errVerts.add(i));
        }
      } else if (t === 'hit' && s.hitAnalysis) {
        for (const e of s.hitAnalysis.errors) {
          e.edges.forEach((i) => errEdges.add(i));
          e.verts.forEach((i) => errVerts.add(i));
        }
      }
      if (s.hilite && (s.hilite.target ? s.hilite.target === t : t === s.target)) {
        s.hilite.edges.forEach((i) => errEdges.add(i));
        s.hilite.verts.forEach((i) => errVerts.add(i));
      }
      ctx.save();
      ctx.globalAlpha = strong ? 1 : 0.4;
      ctx.lineWidth = strong ? 1.5 : 1;
      ctx.setLineDash([]);
      const n = pts.length;
      const edges = open ? n - 1 : n;
      for (let i = 0; i < edges; i++) {
        const a = toScreen(pts[i][0], pts[i][1]);
        const c = toScreen(pts[(i + 1) % n][0], pts[(i + 1) % n][1]);
        ctx.strokeStyle = errEdges.has(i) ? ERR_COLOR : t === 'hit' ? HIT_COLOR : '#e6e9ef';
        ctx.lineWidth = errEdges.has(i) ? 3 : strong ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(c[0], c[1]);
        ctx.stroke();
      }
      if (open && s.hover && strong && s.tool === 'draw' && n > 0) {         // the next edge, to the pointer
        const a = toScreen(pts[n - 1][0], pts[n - 1][1]);
        const c = toScreen(s.hover[0], s.hover[1]);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = '#9aa6c8';
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(c[0], c[1]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (strong) {
        ctx.font = '10px "Segoe UI", sans-serif';
        for (let i = 0; i < n; i++) {
          const p = toScreen(pts[i][0], pts[i][1]);
          const sel = t === s.target && s.sel.includes(i);
          const bad = errVerts.has(i);
          ctx.fillStyle = bad ? ERR_COLOR : sel ? '#ffcc33' : i === 0 && open ? '#6dff8a' : '#ffffff';
          const r = sel || i === 0 ? 4.5 : 3.5;
          ctx.fillRect(Math.round(p[0] - r), Math.round(p[1] - r), r * 2, r * 2);
          ctx.strokeStyle = '#111';
          ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(p[0] - r) + 0.5, Math.round(p[1] - r) + 0.5, r * 2 - 1, r * 2 - 1);
          if (n <= 48) {
            ctx.fillStyle = '#8e97ab';
            ctx.fillText(String(i), p[0] + 7, p[1] - 6);
          }
        }
      }
      ctx.restore();
    }

    function draw() {
      if (!s) {
        return;
      }
      resize();
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#1b1d22';
      ctx.fillRect(0, 0, cw(), ch());
      drawGrid();
      const m = s.model;
      if (m.points.length >= 3 && !isOpen('main')) {
        const { cv, r } = rasterCanvas();
        if (cv) {
          const b = s.box;
          const [x, y] = toScreen(b.cx + r.ox, b.cy + r.oy);
          ctx.save();
          ctx.imageSmoothingEnabled = false;
          ctx.globalAlpha = s.target === 'hit' ? 0.45 : 1;
          ctx.drawImage(cv, x, y, r.w * s.zoom, r.h * s.zoom);
          ctx.restore();
        }
        const [cx, cy] = toScreen(s.box.cx, s.box.cy);          // the center of the box: the zero of the hit shape
        ctx.strokeStyle = '#ffffff55';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx - 6, cy + 0.5);
        ctx.lineTo(cx + 6, cy + 0.5);
        ctx.moveTo(cx + 0.5, cy - 6);
        ctx.lineTo(cx + 0.5, cy + 6);
        ctx.stroke();
      }
      drawHit();
      drawPolygon('main', s.target === 'main');
      if (m.hit.mode === 'custom') {
        drawPolygon('hit', s.target === 'hit');
      }
      if (s.hover && s.tool !== 'move') {
        const p = toScreen(s.hover[0], s.hover[1]);
        ctx.strokeStyle = '#ffffff88';
        ctx.lineWidth = 1;
        ctx.strokeRect(Math.round(p[0]) - 4.5, Math.round(p[1]) - 4.5, 9, 9);
      }
    }

    // ------------------------------------------------------------ the pointer

    function pointerAt(e) {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }

    function nearVertex(sx, sy) {
      const pts = poly();
      let best = -1;
      let bd = PICK;
      pts.forEach((q, i) => {
        const p = toScreen(q[0], q[1]);
        const d = Math.hypot(p[0] - sx, p[1] - sy);
        if (d <= bd) {
          bd = d;
          best = i;
        }
      });
      return best;
    }

    // the edge nearest to the point: its index, or -1
    function nearEdge(sx, sy) {
      const pts = poly();
      const n = pts.length;
      let best = -1;
      let bd = EDGE_PICK;
      for (let i = 0; i < (isOpen() ? n - 1 : n); i++) {
        const a = toScreen(pts[i][0], pts[i][1]);
        const c = toScreen(pts[(i + 1) % n][0], pts[(i + 1) % n][1]);
        const dx = c[0] - a[0];
        const dy = c[1] - a[1];
        const l = dx * dx + dy * dy;
        const t = l > 0 ? clamp(((sx - a[0]) * dx + (sy - a[1]) * dy) / l, 0, 1) : 0;
        const d = Math.hypot(sx - (a[0] + t * dx), sy - (a[1] + t * dy));
        if (d <= bd) {
          bd = d;
          best = i;
        }
      }
      return best;
    }

    function limit(v) {
      return clamp(v, -LIMIT, LIMIT);
    }

    function startDrag(idxs, wx, wy) {
      const pts = poly();
      s.drag = { kind: 'verts', start: [snapv(wx), snapv(wy)], orig: idxs.map((i) => [i, pts[i][0], pts[i][1]]), moved: false, lastDx: 0, lastDy: 0 };
    }

    function onDown(e) {
      if (!s) {
        return;
      }
      canvas.focus();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        // (a synthetic event has no pointer to capture)
      }
      const [sx, sy] = pointerAt(e);
      const [wx, wy] = toWorld(sx, sy);
      if (e.button === 1 || e.button === 2 || s.space) {
        s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy };
        return;
      }
      if (e.button !== 0) {
        return;
      }
      if (s.target === 'hit' && s.model.hit.mode !== 'custom') {
        s.target = 'main';
      }
      const pts = poly();
      const v = nearVertex(sx, sy);
      const px = snapv(wx);
      const py = snapv(wy);
      if (s.tool === 'del') {
        if (v >= 0) {
          deleteVertex(v);
        }
        return;
      }
      if (s.tool === 'draw' && isOpen()) {
        if (v >= 0 && (v === 0 || v === pts.length - 1) && pts.length >= 3) {
          closeShape();
          return;
        }
        if (pts.length >= C.MAX_POINTS) {
          notice(`꼭짓점은 ${C.MAX_POINTS}개까지 찍을 수 있습니다.`, true);
          return;
        }
        if (Math.abs(px) > LIMIT || Math.abs(py) > LIMIT) {
          notice(`${LIMIT}점 밖에는 점을 찍을 수 없습니다.`, true);
          return;
        }
        const last = pts[pts.length - 1];
        if (!last || last[0] !== px || last[1] !== py) {
          pts.push([px, py]);
          s.sel = [pts.length - 1];
          afterEdit();
        }
        return;
      }
      if (v >= 0) {
        if (e.shiftKey) {
          if (s.sel.includes(v)) {
            s.sel = s.sel.filter((i) => i !== v);
            invalidate();
            return;
          }
          s.sel = s.sel.concat(v);
        } else if (!s.sel.includes(v)) {
          s.sel = [v];
        }
        startDrag(s.sel, wx, wy);
        invalidate();
        return;
      }
      const ed = nearEdge(sx, sy);
      if (ed >= 0 && s.tool === 'draw') {                   // a corner into the edge, dragged where it is wanted
        if (pts.length >= C.MAX_POINTS) {
          notice(`꼭짓점은 ${C.MAX_POINTS}개까지 넣을 수 있습니다.`, true);
          return;
        }
        pts.splice(ed + 1, 0, [limit(px), limit(py)]);
        s.sel = [ed + 1];
        startDrag([ed + 1], wx, wy);
        s.drag.inserted = true;
        refresh();
        syncPanelLight();
        invalidate();
        return;
      }
      if (ed >= 0 && s.tool === 'move') {
        const j = (ed + 1) % pts.length;
        s.sel = [ed, j];
        startDrag([ed, j], wx, wy);
        invalidate();
        return;
      }
      if (s.tool === 'move' || s.tool === 'draw') {
        s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy, blank: true };
      }
    }

    function onMove(e) {
      if (!s) {
        return;
      }
      const [sx, sy] = pointerAt(e);
      const [wx, wy] = toWorld(sx, sy);
      const hx = snapv(wx);
      const hy = snapv(wy);
      const hoverChanged = !s.hover || s.hover[0] !== hx || s.hover[1] !== hy;
      if (hoverChanged) {
        s.hover = [hx, hy];
        F.pos.textContent = `x ${C.fmt(hx)}  y ${C.fmt(hy)}`;
      }
      const d = s.drag;
      if (d && d.kind === 'pan') {
        s.ox = d.ox + (sx - d.sx);
        s.oy = d.oy + (sy - d.sy);
        d.moved = d.moved || Math.hypot(sx - d.sx, sy - d.sy) > 3;
        invalidate();
      } else if (d && d.kind === 'verts') {
        const dx = hx - d.start[0];
        const dy = hy - d.start[1];
        if (dx === d.lastDx && dy === d.lastDy) {
          return;
        }
        d.lastDx = dx;
        d.lastDy = dy;
        const pts = poly();
        for (const [i, x, y] of d.orig) {
          pts[i] = [limit(x + dx), limit(y + dy)];
        }
        d.moved = d.moved || dx !== 0 || dy !== 0;
        refresh();
        syncPanelLight();
        invalidate();
      } else if (hoverChanged && s.tool !== 'move') {
        invalidate();
      }
    }

    // while a corner is dragged: only dynamic geometry info and checks, not untouched form inputs
    function syncPanelLight() {
      syncDynamicInfo();
    }

    function onUp(e) {
      if (!s) {
        return;
      }
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (err) {
        // (none held)
      }
      const d = s.drag;
      s.drag = null;
      if (d && d.kind === 'verts' && (d.moved || d.inserted)) {
        afterEdit();
      } else if (d && d.kind === 'pan' && d.blank && !d.moved) {
        s.sel = [];
        invalidate();
      }
    }

    function onWheel(e) {
      if (!s) {
        return;
      }
      e.preventDefault();
      const [sx, sy] = pointerAt(e);
      const [wx, wy] = toWorld(sx, sy);
      const z = clamp(s.zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), 0.25, 64);
      s.zoom = z;
      s.ox = sx - wx * z;
      s.oy = sy - wy * z;
      invalidate();
    }

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('pointerleave', () => {
      if (s && !s.drag) {
        s.hover = null;
        F.pos.textContent = '';
        invalidate();
      }
    });

    canvas.addEventListener('blur', () => {
      if (s) {
        s.space = false;
      }
    });

    canvas.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && s) {
        s.space = false;
      }
    });

    canvas.addEventListener('keydown', (e) => {
      if (!s) {
        return;
      }
      const ctl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (ctl && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
      } else if (ctl && k === 'y') {
        e.preventDefault();
        redo();
      } else if (ctl && k === 'a') {
        e.preventDefault();
        s.sel = poly().map((_, i) => i);
        invalidate();
      } else if (ctl) {
        return;                                  // (Ctrl+S and the others are the page's)
      } else if (e.code === 'Space') {
        e.preventDefault();
        s.space = true;
      } else if (k === 'v') {
        setTool('draw');
      } else if (k === 's') {
        setTool('move');
      } else if (k === 'd') {
        setTool('del');
      } else if (k === 'f') {
        fit();
        invalidate();
      } else if (k === 'enter') {
        closeShape();
      } else if (k === 'escape') {
        s.sel = [];
        s.hilite = null;
        invalidate();
      } else if (k === 'delete' || k === 'backspace') {
        e.preventDefault();
        if (isOpen() && poly().length > 0 && s.sel.length <= 1) {
          poly().pop();
          s.sel = [];
          afterEdit();
        } else if (s.sel.length > 0) {
          const pts = poly();
          const keep = pts.filter((_, i) => !s.sel.includes(i));
          if (!isOpen() && keep.length < 3) {
            notice('꼭짓점은 3개 아래로 줄일 수 없습니다.', true);
          } else {
            pts.splice(0, pts.length, ...keep);
            s.sel = [];
            afterEdit();
          }
        }
      } else if (k.startsWith('arrow') && s.sel.length > 0) {
        e.preventDefault();
        const g = grid();
        const dx = k === 'arrowleft' ? -g : k === 'arrowright' ? g : 0;
        const dy = k === 'arrowup' ? -g : k === 'arrowdown' ? g : 0;
        const pts = poly();
        for (const i of s.sel) {
          pts[i] = [limit(pts[i][0] + dx), limit(pts[i][1] + dy)];
        }
        afterEdit();
      } else if (k === '+' || k === '=') {
        const cx = cw() / 2;
        const cy = ch() / 2;
        const [wx, wy] = toWorld(cx, cy);
        const z = clamp(s.zoom * 1.2, 0.25, 64);
        s.zoom = z;
        s.ox = cx - wx * z;
        s.oy = cy - wy * z;
        invalidate();
      } else if (k === '-') {
        const cx = cw() / 2;
        const cy = ch() / 2;
        const [wx, wy] = toWorld(cx, cy);
        const z = clamp(s.zoom / 1.2, 0.25, 64);
        s.zoom = z;
        s.ox = cx - wx * z;
        s.oy = cy - wy * z;
        invalidate();
      }
    });

    new ResizeObserver(() => {
      if (s && !box.hidden) {
        resize();
        invalidate();
      }
    }).observe(stage);

    // ------------------------------------------------------------ export and the drop

    function dirOfFile(file) {
      return file.slice(0, Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')));
    }

    async function doExport() {
      if (!s || !s.name) {
        return;
      }
      await flush();
      const ex = C.exportSf(s.model, s.name);
      if (ex.error) {
        notice(ex.error, true);
        host.notify(`${s.path}: 내보내지 못했습니다: ${ex.error}`, 'stderr');
        return;
      }
      const sep = s.path.includes('\\') ? '\\' : '/';
      const file = `${dirOfFile(s.path)}${sep}${s.name}.sf`;
      const old = await host.read(file);
      if (!old.error && !old.text.startsWith(C.HEADER)) {
        if (!host.confirm(`${file}\n\n이미 있는 파일이고 Shape 편집기가 만든 것이 아닙니다. 덮어쓸까요?`)) {
          return;
        }
      }
      const r = await host.write(file, ex.text);
      if (r && r.error) {
        notice(`내보내지 못했습니다: ${r.error}`, true);
        return;
      }
      host.refreshTree();
      notice(`내보냈습니다: ${s.name}.sf`);
      host.notify(`Shape 편집기: ${file} 를 썼습니다.${ex.hit.kind === 'polygon' && !ex.hit.exact ? ' (판정은 볼록 껍질: ' + ex.hit.notes.join(' ') + ')' : ''}\n`, 'info');
    }

    async function copyCode() {
      if (!s) {
        return;
      }
      const ex = C.exportSf(s.model, s.name || 'shape');
      if (ex.error) {
        notice(ex.error, true);
        return;
      }
      try {
        await host.copy(ex.text);
        notice('코드를 복사했습니다.');
      } catch (e) {
        notice(`복사하지 못했습니다: ${e.message}`, true);
      }
    }

    async function preview() {
      if (!s) {
        return;
      }
      await flush();
      const files = C.previewFiles(s.model);
      if (files.error) {
        notice(files.error, true);
        return;
      }
      const r = await host.preview(files);
      if (r && r.error) {
        notice(r.error, true);
        host.notify(`${r.error}\n`, 'stderr');
      } else {
        notice('pixel 창에서 떨어뜨립니다. 클릭: 하나 더, `: 몸 테두리, Esc: 끝');
      }
    }

    // ------------------------------------------------------------ for the page and for the checks

    function state() {
      if (!s) {
        return null;
      }
      return {
        path: s.path, model: JSON.parse(JSON.stringify(s.model)), tool: s.tool, target: s.target, open: Object.assign({}, s.open), sel: s.sel.slice(),
        undo: s.undo.length, redo: s.redo.length, zoom: s.zoom, analysis: s.analysis, hit: s.hitInfo, dirty: s.dirty, saved: s.saved,
        name: s.name, canvas: { w: cw(), h: ch() },
        screen: (wx, wy) => toScreen(wx, wy),
      };
    }

    return { session, reload, show, flush, discard, setMoving, repath, saveSession: saveNow, state, doExport, preview, undo, redo, fit: () => { fit(); invalidate(); }, invalidate };
  }

  root.SofiaShapeEditor = { create };
})(window);
