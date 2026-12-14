// The composite-object editor of the IDE: what a click on an `ani-<name>.json` opens (a tab, like the shape and dot
// editors). A tree of parts (groups, pictures, sprite sheets, shapes) is placed on a canvas (배치), and each part is moved
// from one place to another over frames (움직임): the playhead is put on a frame, the part is dragged, a key is made.
// The model is saved by itself a moment after each change, together with the class module `<name>.sf`.
// The rules are in comp-core.js (SofiaCompCore), the design in 복합개체편집기-계획.md.
//
// The page makes one editor (SofiaCompEditor.create(host)) and gives it a session per tab.
//
// host: { container, write(file, text), read(file), readPng(file), pick(dir), importFiles(dir, paths, name),
//         preview(dir, files, name), projectFps(dir), copy(text), refreshTree(), confirm(text), notify(text, kind),
//         dialog(spec), openAsset(file) }
'use strict';

(function (root) {
  const C = root.SofiaCompCore;
  const SC = root.SofiaShapeCore;
  const DC = root.SofiaDotCore;
  const HISTORY = 200;
  const LABEL_W = 168;                      // the timeline's names column
  const ROW_H = 18;
  const RULER_H = 22;
  const GRID_COLOR = '#262a31';
  const GRID8_COLOR = '#323844';
  const AXIS_COLOR = '#4a5568';
  const SEL_COLOR = '#4fd1ff';
  const PICK = 6;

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
  const round = (v, step) => Math.round(v / step) * step;
  const short = (n) => String(+Number(n).toFixed(3));
  const dirOf = (file) => file.slice(0, Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')));
  const baseOf = (file) => file.slice(Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')) + 1);
  const joinPath = (dir, name) => `${dir}${dir.includes('\\') ? '\\' : '/'}${name}`;
  const ICON = { group: '▸', image: '▣', sprite: '▤', shape: '⬠' };

  function create(host) {
    const box = host.container;
    box.textContent = '';
    const F = {};                           // the controls by name
    let s = null;                           // the session shown
    let noticeTimer = 0;
    let raf = 0;
    const assets = new Map();               // dir + file → { w, h, canvas, meta, mtime } while it loads: { loading }

    // ------------------------------------------------------------ the page

    const mkButton = (text, title, on) => {
      const b = el('button', { class: 'tb-btn', text, title, type: 'button' });
      b.addEventListener('click', () => on(b));
      return b;
    };

    const bar = el('div', { id: 'comp-bar' });
    F.modeSetup = mkButton('배치', '처음 자세를 정한다: 부품을 끌면 처음 자세가 바뀐다', () => setMode('setup'));
    F.modeAnim = mkButton('움직임', '클립의 프레임을 골라 부품을 끌면 그 프레임에 키가 찍힌다', () => setMode('anim'));
    bar.append(F.modeSetup, F.modeAnim, el('span', { class: 'tb-sep' }));
    F.tools = {};
    for (const [id, label, title] of [
      ['move', '✥ 옮기기', '옮기기 (V): 부품을 끌어 옮긴다'],
      ['rotate', '⟳ 돌리기', '돌리기 (R): 기준점을 중심으로 돌린다 (Shift: 15도씩)'],
      ['scale', '⤢ 크기', '크기 (S): 끌어서 키운다 (Shift: 가로만, Alt: 세로만)'],
      ['pivot', '◎ 기준점', '기준점 (P, 배치에서만): 누른 곳이 기준점(돌고 늘어나는 중심)이 된다'],
    ]) {
      F.tools[id] = mkButton(label, title, () => setTool(id));
      bar.append(F.tools[id]);
    }
    bar.append(el('span', { class: 'tb-sep' }));
    F.undo = mkButton('↶', '실행 취소 (Ctrl+Z)', () => undo());
    F.redo = mkButton('↷', '다시 실행 (Ctrl+Y)', () => redo());
    F.fit = mkButton('맞춤', '창에 맞추기 (F)', () => { fit(); invalidate(); });
    bar.append(F.undo, F.redo, F.fit, el('span', { class: 'tb-sep' }));
    bar.append(el('span', { class: 'comp-label', text: '맞춤' }));
    F.snap = el('select', { title: '끌 때 값이 맞춰지는 간격' });
    F.snap.append(el('option', { value: '1', text: '정수' }), el('option', { value: '0', text: '끔' }));
    F.snap.addEventListener('change', () => {
      if (s) {
        s.snap = F.snap.value === '1';
      }
      canvas.focus();
    });
    bar.append(F.snap, el('span', { class: 'comp-gap' }));
    F.preview = mkButton('▶ 호스트에서 보기', '진짜 pixel 호스트로 내보낸 모듈을 돌려 본다 (클릭: 다음 클립)', () => preview());
    F.export = mkButton('내보내기', '같은 폴더에 이름.sf를 쓴다', () => doExport());
    F.reload = mkButton('원본 다시 읽기', '그림·도형 파일을 다시 읽는다 (도트 편집기나 Shape 편집기에서 고친 뒤)', () => syncAssets(s, true));
    bar.append(F.preview, F.export, F.reload);
    F.title = el('span', { id: 'comp-title' });
    bar.append(F.title);

    const tree = el('div', { id: 'comp-tree' });
    const treeBar = el('div', { id: 'comp-tree-bar' });
    F.addGroup = mkButton('＋묶음', '묶음(group)을 더한다: 그 안에 부품을 담고 한꺼번에 움직인다', () => addGroup());
    F.addAsset = mkButton('＋그림·도형…', 'PNG 그림이나 .shape.json 도형을 골라 부품으로 더한다 (이 폴더로 복사된다)', () => addAssets());
    F.up = mkButton('↑', '아래로 그리기 → 위로 (같은 묶음 안에서 한 칸 뒤로)', () => stepSel(1));
    F.down = mkButton('↓', '한 칸 앞으로 (더 아래에 그려진다)', () => stepSel(-1));
    F.del = mkButton('✕', '고른 부품을 지운다 (Delete)', () => deleteSel());
    treeBar.append(F.addGroup, F.addAsset, F.up, F.down, F.del);
    F.treeList = el('div', { id: 'comp-tree-list' });
    F.treeList.addEventListener('dragover', (e) => e.preventDefault());
    F.treeList.addEventListener('drop', (e) => {
      if (e.target === F.treeList) {
        dropPart(e.dataTransfer.getData('text/plain'), null, 1);
      }
    });
    tree.append(treeBar, F.treeList);

    const stage = el('div', { id: 'comp-stage' });
    const canvas = el('canvas', { id: 'comp-canvas', tabIndex: 0 });
    stage.append(canvas);
    const ctx = canvas.getContext('2d');

    const side = el('div', { id: 'comp-side' });

    const time = el('div', { id: 'comp-time' });
    const timeBar = el('div', { id: 'comp-time-bar' });
    F.clip = el('select', { title: '클립(움직임 하나)' });
    F.clip.addEventListener('change', () => {
      if (s) {
        s.clip = F.clip.value || null;
        s.frame = 0;
        s.ksel = [];
        stopPlay();
        afterNav();
      }
    });
    F.clipAdd = mkButton('＋', '새 클립', () => addClip());
    F.clipRename = mkButton('이름', '클립 이름 바꾸기', () => renameClip());
    F.clipDel = mkButton('✕', '클립 지우기', () => deleteClip());
    F.len = el('input', { type: 'number', min: '1', max: String(C.MAX_LENGTH), step: '1', class: 'comp-num', title: '클립 길이(프레임)' });
    F.len.addEventListener('change', () => {
      const clip = curClip();
      if (clip) {
        const v = Math.round(Number(F.len.value));
        if (v < clip.length && clip.tracks.some((t) => t.keys.some((k) => k.f > v))) {
          if (!host.confirm('줄이면 끝 뒤의 키가 지워집니다. 줄일까요?')) {
            syncTime();
            return;
          }
        }
        const r = C.setClipLength(s.model, clip, v);
        if (r.error) {
          notice(r.error, true);
        }
        s.frame = Math.min(s.frame, maxFrame());
        afterEdit();
      }
    });
    F.loop = el('input', { type: 'checkbox', title: '되풀이: 마지막 프레임이 처음 자세로 이어진다' });
    F.loop.addEventListener('change', () => {
      const clip = curClip();
      if (clip) {
        clip.loop = F.loop.checked;
        s.frame = Math.min(s.frame, maxFrame());
        afterEdit();
      }
    });
    F.play = mkButton('▶', '재생/멈춤 (Space)', () => togglePlay());
    F.prev = mkButton('◀', '한 프레임 앞 (←)', () => gotoFrame(s.frame - 1));
    F.next = mkButton('▶|', '한 프레임 뒤 (→)', () => gotoFrame(s.frame + 1));
    F.frame = el('input', { type: 'number', min: '0', step: '1', class: 'comp-num', title: '지금 프레임' });
    F.frame.addEventListener('change', () => gotoFrame(Math.round(Number(F.frame.value))));
    F.keyAll = mkButton('◆ 키', '고른 부품의 모든 값을 지금 프레임의 키로 찍는다 (K, Shift+K: 모든 부품)', () => keyAll(false));
    F.marker = mkButton('＋이름표', '지금 프레임에 이름표를 둔다: 게임이 h.onEvent(이름)으로 받는다', () => addMarkerHere());
    F.timeInfo = el('span', { id: 'comp-time-info' });
    timeBar.append(el('span', { class: 'comp-label', text: '클립' }), F.clip, F.clipAdd, F.clipRename, F.clipDel,
      el('span', { class: 'comp-label', text: '길이' }), F.len, el('label', { class: 'comp-label' }, F.loop, document.createTextNode('되풀이')),
      el('span', { class: 'tb-sep' }), F.play, F.prev, F.frame, F.next, F.keyAll, F.marker, F.timeInfo);
    const tcWrap = el('div', { id: 'comp-time-wrap' });
    const tcanvas = el('canvas', { id: 'comp-time-canvas', tabIndex: 0 });
    tcWrap.append(tcanvas);
    const tctx = tcanvas.getContext('2d');
    time.append(timeBar, tcWrap);

    const foot = el('div', { id: 'comp-foot' });
    F.pos = el('span', { id: 'comp-pos' });
    F.msg = el('span', { id: 'comp-msg' });
    F.saved = el('span', { id: 'comp-saved' });
    foot.append(F.pos, F.msg, F.saved);
    box.append(bar, el('div', { id: 'comp-main' }, tree, stage, side), time, foot);

    // ---- the side panel: built once, the values set by syncPanel
    const section = (title) => {
      const d = el('div', { class: 'comp-sec' }, el('div', { class: 'comp-sec-title', text: title }));
      side.append(d);
      return d;
    };
    const row = (parent, label, ...ctl) => {
      const r = el('div', { class: 'comp-row' }, el('label', { text: label }), ...ctl);
      parent.append(r);
      return r;
    };

    const secPart = section('부품');
    F.id = el('input', { type: 'text', class: 'comp-text', maxLength: 24, title: '부품 이름 (a~z 소문자로 시작, 소문자·숫자·_)' });
    F.id.addEventListener('change', () => {
      const p = selPart();
      if (!p) {
        return;
      }
      const r = C.renamePart(s.model, p.id, F.id.value.trim());
      if (r.error) {
        notice(r.error, true);
        syncPanel();
        return;
      }
      s.sel = F.id.value.trim();
      afterEdit();
    });
    row(secPart, '이름', F.id);
    F.kind = el('div', { class: 'comp-info' });
    secPart.append(F.kind);
    F.file = el('div', { class: 'comp-info' });
    F.fileOpen = mkButton('✎ 원본 편집', '이 그림·도형을 도트 편집기·Shape 편집기 탭으로 연다', () => {
      const p = selPart();
      if (p && p.file) {
        host.openAsset(joinPath(s.dir, p.file));
      }
    });
    secPart.append(F.file, F.fileOpen);

    const secPose = section('자세');
    F.poseNote = el('div', { class: 'comp-info' });
    secPose.append(F.poseNote);
    F.num = {};
    F.keyBtn = {};
    const readContNum = (raw, prop) => {
      const str = String(raw).trim();
      if (str === '') {
        return null;
      }
      const v = Number(str);
      if (!Number.isFinite(v) || Math.abs(v) > 1e6) {
        return null;
      }
      return prop === 'alpha' ? clamp(v, 0, 1) : v;
    };
    const numRow = (key, label, step, min, max) => {
      const i = el('input', { type: 'number', step: String(step), class: 'comp-num', title: label });
      if (min !== undefined) {
        i.min = String(min);
      }
      if (max !== undefined) {
        i.max = String(max);
      }
      i.addEventListener('change', () => {
        const p = selPart();
        const v = readContNum(i.value, key);
        if (!p || v === null) {
          syncPanel();
          return;
        }
        if (setProp(p.id, key, v)) {
          afterEdit();
        } else {
          syncPanel();
        }
      });
      const kb = el('button', { class: 'tb-btn comp-key', text: '◇', title: '이 값의 키: 지금 프레임에 찍기/지우기', type: 'button' });
      kb.addEventListener('click', () => toggleKey(key));
      F.num[key] = i;
      F.keyBtn[key] = kb;
      row(secPose, label, i, kb);
    };
    numRow('x', 'x', 1);
    numRow('y', 'y', 1);
    numRow('rot', '회전(도)', 1);
    numRow('scaleX', '가로 배', 0.05);
    numRow('scaleY', '세로 배', 0.05);
    numRow('alpha', '투명도', 0.05, 0, 1);
    F.visible = el('input', { type: 'checkbox', title: '보임' });
    F.visible.addEventListener('change', () => {
      const p = selPart();
      if (p && setProp(p.id, 'visible', F.visible.checked)) {
        afterEdit();
      }
    });
    F.keyBtn.visible = el('button', { class: 'tb-btn comp-key', text: '◇', title: '보임의 키', type: 'button' });
    F.keyBtn.visible.addEventListener('click', () => toggleKey('visible'));
    row(secPose, '보임', F.visible, F.keyBtn.visible);
    F.anchorRow = el('div', { class: 'comp-row' });
    F.ax = el('input', { type: 'number', step: '0.05', class: 'comp-num', title: '기준점 가로 비율 (0 왼쪽 ~ 1 오른쪽)' });
    F.ay = el('input', { type: 'number', step: '0.05', class: 'comp-num', title: '기준점 세로 비율 (0 위 ~ 1 아래)' });
    const anchorSet = () => {
      const p = selPart();
      const sx = F.ax.value.trim();
      const sy = F.ay.value.trim();
      const ax = sx === '' ? NaN : Number(sx);
      const ay = sy === '' ? NaN : Number(sy);
      if (p && p.type !== 'group' && Number.isFinite(ax) && Number.isFinite(ay)) {
        setAnchorKeep(p, clamp(ax, -4, 5), clamp(ay, -4, 5));
        afterEdit();
      } else {
        syncPanel();
      }
    };
    F.ax.addEventListener('change', anchorSet);
    F.ay.addEventListener('change', anchorSet);
    F.anchorRow.append(el('label', { text: '기준점' }), F.ax, F.ay);
    secPose.append(F.anchorRow);
    F.seqRow = el('div', { class: 'comp-row' });
    F.seq = el('select', { title: '스프라이트가 돌리는 애니메이션 (움직임에서는 그 프레임에서 바뀐다)' });
    F.seq.addEventListener('change', () => {
      const p = selPart();
      if (p && p.type === 'sprite' && setProp(p.id, 'seq', F.seq.value === '' ? null : F.seq.value)) {
        afterEdit();
      }
    });
    F.keyBtn.seq = el('button', { class: 'tb-btn comp-key', text: '◇', title: '애니메이션 바꾸기의 키', type: 'button' });
    F.keyBtn.seq.addEventListener('click', () => toggleKey('seq'));
    F.seqRow.append(el('label', { text: '시퀀스' }), F.seq, F.keyBtn.seq);
    secPose.append(F.seqRow);
    F.colorRow = el('div', { class: 'comp-row' });
    F.color = el('input', { type: 'color', title: '도형의 색' });
    F.color.addEventListener('change', () => {
      const p = selPart();
      if (p && p.type === 'shape') {
        p.color = F.color.value;
        afterEdit();
      }
    });
    F.colorRow.append(el('label', { text: '색' }), F.color);
    secPose.append(F.colorRow);

    const secKey = section('고른 키');
    F.keyInfo = el('div', { class: 'comp-info' });
    secKey.append(F.keyInfo);
    F.keyVal = el('input', { type: 'number', step: '0.1', class: 'comp-num', title: '키의 값' });
    F.keyVal.addEventListener('change', () => {
      const k = firstKey();
      const v = k && k.prop ? readContNum(F.keyVal.value, k.prop) : null;
      if (v === null) {
        syncPanel();
        return;
      }
      editKey((key) => { key.v = v; });
    });
    F.keyEase = el('select', { title: '이 키에서 다음 키까지의 움직임' });
    for (const [v, t] of [['linear', '직선'], ['in', '천천히 시작'], ['out', '천천히 끝'], ['inout', '양쪽 천천히'], ['step', '계단(다음 키에서 한 번에)']]) {
      F.keyEase.append(el('option', { value: v, text: t }));
    }
    F.keyEase.addEventListener('change', () => editKey((k) => { k.ease = F.keyEase.value; }));
    F.keyRow = row(secKey, '값', F.keyVal);
    F.keyEaseRow = row(secKey, '보간', F.keyEase);
    F.keyDel = mkButton('키 지우기', '고른 키를 지운다 (Delete)', () => deleteKeys());
    secKey.append(F.keyDel);

    const secOut = section('내보내기');
    F.auto = el('input', { type: 'checkbox', checked: true, title: '저장할 때 이름.sf도 다시 쓴다' });
    F.auto.addEventListener('change', () => {
      if (s) {
        s.autoExport = F.auto.checked;
        if (s.autoExport) {
          scheduleSave();
        }
      }
    });
    row(secOut, '자동 내보내기', F.auto);
    F.fps = el('input', { type: 'number', min: '1', max: '240', step: '1', class: 'comp-num', title: '클립을 만들 때의 FPS: 프로젝트(config.sf)의 FPS와 같아야 합니다' });
    F.fps.addEventListener('change', () => {
      const v = Math.round(Number(F.fps.value));
      if (s && v >= 1 && v <= 240) {
        s.model.fps = v;
        afterEdit();
      } else {
        syncPanel();
      }
    });
    row(secOut, 'FPS', F.fps);
    F.outInfo = el('div', { class: 'comp-info' });
    secOut.append(F.outInfo);
    F.copy = mkButton('코드 복사', '내보낼 코드를 클립보드에 넣는다', () => copyCode());
    secOut.append(F.copy);

    // ------------------------------------------------------------ the session

    function session(file, model, text) {
      const name = C.moduleNameOf(baseOf(file));
      const sess = {
        path: file, dir: dirOf(file), name, model, saved: text, cur: '', undo: [], redo: [], mode: model.parts.length > 0 && model.clips.length > 0 ? 'anim' : 'setup',
        tool: 'move', clip: model.clips.length > 0 ? model.clips[0].name : null, frame: 0, sel: null, ksel: [], snap: true,
        zoom: 0, ox: 0, oy: 0, fitted: false, timer: 0, dirty: false, writing: null, savedAt: null, autoExport: true, exported: null,
        sfOk: false, drag: null, space: false, projFps: null, playing: false, tscroll: 0, problem: null,
        exportOk: true, incompleteNoted: false, closed: false, moving: false,
      };
      sess.cur = snapOf(sess);
      return sess;
    }

    const snapOf = (sess) => JSON.stringify(sess.model);

    function reload(sess, model, text) {
      sess.model = model;
      sess.saved = text;
      sess.undo = [];
      sess.redo = [];
      sess.cur = snapOf(sess);
      sess.sel = null;
      sess.ksel = [];
      if (!C.clipOf(model, sess.clip)) {
        sess.clip = model.clips.length > 0 ? model.clips[0].name : null;
      }
      sess.frame = 0;
      if (s === sess) {
        refreshAll();
      }
    }

    function show(sess) {
      if (s && s !== sess) {
        stopPlay();
        saveNow(s);
      }
      s = sess;
      if (!s) {
        stopPlay();
        return;
      }
      F.title.textContent = baseOf(s.path);
      F.snap.value = s.snap ? '1' : '0';
      F.auto.checked = s.autoExport;
      refreshAll();
      host.projectFps(s.dir).then((v) => {
        if (s === sess) {
          sess.projFps = v;
          syncSaved();
        }
      });
      syncAssets(s, false);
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

    function refreshAll() {
      renderTree();
      syncTools();
      syncClips();
      syncPanel();
      syncTime();
      syncSaved();
      invalidate();
    }

    // ------------------------------------------------------------ small helpers of the model

    const curClip = () => (s && s.clip ? C.clipOf(s.model, s.clip) : null);
    const selPart = () => (s && s.sel ? C.partOf(s.model, s.sel) : null);
    const maxFrame = () => {
      const clip = curClip();
      return clip ? (clip.loop ? clip.length - 1 : clip.length) : 0;
    };
    const fpsOf = () => s.model.fps;

    // the pose that is shown: the first pose (배치), or the clip at the playhead (움직임)
    function curPose() {
      const clip = s.mode === 'anim' ? curClip() : null;
      return C.poseAt(s.model, clip, clip ? s.frame : 0);
    }

    function notice(text, bad) {
      F.msg.textContent = text;
      F.msg.classList.toggle('bad', !!bad);
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { F.msg.textContent = ''; F.msg.classList.remove('bad'); }, 5000);
    }

    // sets a property of a part: the first pose in 배치, a key at the playhead in 움직임. → true when it was set
    function setProp(id, prop, v) {
      const m = s.model;
      const p = C.partOf(m, id);
      if (!p) {
        return false;
      }
      if (prop === 'alpha') {
        v = clamp(v, 0, 1);
      }
      const clip = s.mode === 'anim' ? curClip() : null;
      if (s.mode === 'anim' && !clip) {
        notice('움직임을 만들려면 먼저 클립을 만드세요 (＋).', true);
        return false;
      }
      if (!clip) {
        if (prop === 'seq') {
          p.seq = v;
        } else {
          p[prop] = v;
        }
        return true;
      }
      if (clip.loop && s.frame >= clip.length) {
        notice('되풀이 클립의 마지막 프레임은 처음 자세와 같아서 키를 찍을 수 없습니다.', true);
        return false;
      }
      const t = C.trackOf(clip, id, prop);
      if (!t && s.frame > 0) {
        const start = prop === 'visible' ? p.visible : prop === 'seq' ? (p.seq === undefined ? null : p.seq) : p[prop];
        C.setKey(clip, id, prop, 0, start);
      }
      if (!C.setKey(clip, id, prop, s.frame, v)) {
        notice(`한 트랙에 키는 ${C.MAX_KEYS}개까지입니다.`, true);
        return false;
      }
      return true;
    }

    // the value of a property now (what is shown)
    const valueNow = (id, prop) => curPose()[id][prop];

    // keys the property at the playhead from what is shown, or removes that key
    function toggleKey(prop) {
      const p = selPart();
      const clip = curClip();
      if (!p || s.mode !== 'anim' || !clip) {
        notice('키는 움직임에서 클립을 골라 찍습니다.', true);
        return;
      }
      if (clip.loop && s.frame >= clip.length) {
        return;
      }
      const t = C.trackOf(clip, p.id, prop);
      if (t && t.keys.some((k) => k.f === s.frame)) {
        C.removeKey(clip, p.id, prop, s.frame);
      } else {
        const v = valueNow(p.id, prop);
        if (!setProp(p.id, prop, v)) {
          return;
        }
      }
      afterEdit();
    }

    // K: every continuous value of the selected part (all parts with Shift) as keys at the playhead
    function keyAll(all) {
      const clip = curClip();
      if (s.mode !== 'anim' || !clip) {
        notice('키는 움직임에서 클립을 골라 찍습니다.', true);
        return;
      }
      const ids = all ? s.model.parts.map((p) => p.id) : s.sel ? [s.sel] : [];
      if (ids.length === 0) {
        notice('키를 찍을 부품을 고르세요.', true);
        return;
      }
      const pose = curPose();
      for (const id of ids) {
        for (const k of C.CONT) {
          setProp(id, k, pose[id][k]);
        }
      }
      afterEdit();
    }

    // moves the anchor of a part to (ax, ay) of its picture without moving the picture (the first position changes)
    function setAnchorKeep(p, ax, ay) {
      const size = sizeOf(p);
      const dx = (ax - p.anchor[0]) * size.w;
      const dy = (ay - p.anchor[1]) * size.h;
      const m = C.localMatrix({ x: 0, y: 0, rot: p.rot, scaleX: p.scaleX, scaleY: p.scaleY });
      p.x += m[0] * dx + m[2] * dy;
      p.y += m[1] * dx + m[3] * dy;
      p.anchor = [ax, ay];
    }

    // ------------------------------------------------------------ history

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
      scheduleSave();
      return true;
    }

    // after any change of the model that is a whole step: history, panels, picture
    function afterEdit() {
      commit();
      validateSel();
      renderTree();
      syncClips();
      syncPanel();
      syncTime();
      invalidate();
    }

    // after the playhead or the clip moved (no model change)
    function afterNav() {
      syncClips();
      syncPanel();
      syncTime();
      invalidate();
    }

    function validateSel() {
      if (s.sel && !C.partOf(s.model, s.sel)) {
        s.sel = null;
      }
      if (s.clip && !C.clipOf(s.model, s.clip)) {
        s.clip = s.model.clips.length > 0 ? s.model.clips[0].name : null;
      }
      s.ksel = s.ksel.filter((k) => keyExists(k));
    }

    function restore(text) {
      s.model = JSON.parse(text);
      s.cur = text;
      validateSel();
      s.frame = Math.min(s.frame, maxFrame());
      refreshAll();
      scheduleSave();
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
      } else if (!sess.closed && (sess.dirty || sess.exportOk === false) && !sess.timer) {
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
      sess.dir = dirOf(newPath);
      sess.name = C.moduleNameOf(newPath);
      sess.sfOk = false;
      sess.exported = null;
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

    // writes ani-<name>.json (and <name>.sf) now when they changed; serializes concurrent writes per session
    function saveNow(sess) {
      clearTimeout(sess.timer);
      sess.timer = 0;
      const run = async () => {
        if (sess.moving) {
          return false;
        }
        if (sess.closed || (!sess.dirty && sess.exportOk !== false)) {
          return true;
        }
        const probs = C.problems(sess.model);
        if (probs.length > 0) {
          // BUG-06 / D1(a): invalid/incomplete ani stays dirty without blocking F5; notify once
          sess.problem = probs[0];
          if (!sess.incompleteNoted) {
            sess.incompleteNoted = true;
            host.notify(`${sess.path}: 복합개체가 미완성(${probs[0]})이라 디스크의 이전 버전으로 유지됩니다.`, 'info');
          }
          if (s === sess) {
            syncSaved();
          }
          return true;
        }
        sess.problem = null;
        sess.incompleteNoted = false;
        const text = C.serialize(sess.model);
        if (text !== sess.saved) {
          const r = await host.write(sess.path, text);
          if (r && r.error) {
            host.notify(`${sess.path}: 저장하지 못했습니다: ${r.error}`, 'stderr');
            return false;
          }
          sess.saved = text;
        }
        if (sess.autoExport && sess.name) {
          const sfOk = await writeSf(sess, false);
          // If the user declined overwriting an external .sf, writeSf turned autoExport off intentionally.
          sess.exportOk = sfOk || !sess.autoExport;
          if (!sess.exportOk) {
            host.notify(`${sess.path}: ${sess.name}.sf 내보내기에 실패했습니다.`, 'stderr');
            if (s === sess) {
              syncSaved();
            }
            return false;
          }
        } else {
          sess.exportOk = true;
        }
        const stillDirty = C.serialize(sess.model) !== sess.saved;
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

    // writes <name>.sf (only when the text changed; a file that is not ours is asked about once). → true when it is there
    async function writeSf(sess, loud) {
      const ex = C.exportSf(sess.model, sess.name);
      if (ex.error) {
        if (loud) {
          notice(ex.error, true);
        }
        return false;
      }
      if (!loud && sess.exported === ex.text) {
        return true;
      }
      const file = joinPath(sess.dir, `${sess.name}.sf`);
      if (!sess.sfOk) {
        const old = await host.read(file);
        if (!old.error && !old.text.startsWith(C.HEADER.slice(0, 12))) {
          if (!host.confirm(`${file}\n\n이미 있는 파일이고 복합개체 편집기가 만든 것이 아닙니다. 덮어쓸까요?`)) {
            sess.autoExport = false;
            if (s === sess) {
              F.auto.checked = false;
            }
            return false;
          }
        }
        sess.sfOk = true;
      }
      const r = await host.write(file, ex.text);
      if (r && r.error) {
        notice(`내보내지 못했습니다: ${r.error}`, true);
        return false;
      }
      sess.exported = ex.text;
      host.refreshTree();
      return true;
    }

    function syncSaved() {
      if (!s) {
        return;
      }
      const bits = [];
      if (s.problem) {
        bits.push(`저장하지 않음: ${s.problem}`);
      } else if (s.exportOk === false) {
        bits.push(`${s.name}.sf 내보내기 실패`);
      } else {
        bits.push(s.dirty ? '저장 중…' : s.savedAt ? `저장됨 ${s.savedAt.toLocaleTimeString()}` : '저장됨');
      }
      if (s.name && baseOf(s.dir) !== s.name) {
        bits.push(`폴더 이름(${baseOf(s.dir)})이 ${s.name}과 다릅니다`);
      }
      if (s.projFps && s.projFps !== s.model.fps) {
        bits.push(`프로젝트 FPS ${s.projFps} ≠ 이 파일 ${s.model.fps}`);
      }
      F.saved.textContent = bits.join(' · ');
      F.saved.classList.toggle('warn', !!s.problem || (s.projFps && s.projFps !== s.model.fps));
    }

    function flush() {
      return s ? saveNow(s) : Promise.resolve(true);
    }

    // ------------------------------------------------------------ assets (pictures and shapes of the folder)

    const assetKey = (sess, file) => `${sess.dir}|${file}`;

    function assetOf(file) {
      const a = assets.get(assetKey(s, file));
      return a && !a.loading ? a : null;
    }

    function loadAsset(sess, file, force) {
      const key = assetKey(sess, file);
      const have = assets.get(key);
      if (have && !force) {
        return have.loading || Promise.resolve(have);
      }
      const p = host.readPng(joinPath(sess.dir, file)).then((r) => {
        if (!r || r.error) {
          const a = { error: r ? r.error : file, w: 0, h: 0, canvas: null };
          assets.set(key, a);
          return a;
        }
        const cv = document.createElement('canvas');
        cv.width = r.w;
        cv.height = r.h;
        cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.rgba), r.w, r.h), 0, 0);
        const a = { w: r.w, h: r.h, canvas: cv, meta: r.meta, mtime: r.mtime };
        assets.set(key, a);
        if (s === sess) {
          invalidate();
        }
        return a;
      });
      assets.set(key, { loading: p, w: 0, h: 0, canvas: null });
      return p;
    }

    // the size of a part's picture in points (a part whose file is gone has a small box)
    function sizeOf(p) {
      if (p.type === 'sprite') {
        return { w: p.fw, h: p.fh };
      }
      if (p.type === 'shape') {
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const q of p.points) {
          x0 = Math.min(x0, q[0]);
          y0 = Math.min(y0, q[1]);
          x1 = Math.max(x1, q[0]);
          y1 = Math.max(y1, q[1]);
        }
        return { w: x1 - x0, h: y1 - y0, x0, y0 };
      }
      if (p.type === 'image') {
        const a = assetOf(p.file);
        return a && a.canvas ? { w: a.w, h: a.h } : { w: 16, h: 16 };
      }
      return { w: 0, h: 0 };
    }

    // reads the files of the parts again: loads the pictures; a sheet's frame size and sequences and a shape's corners and
    // color are copied again into the model when the file changed (what is no longer there is dropped from the clips)
    async function syncAssets(sess, loud) {
      if (!sess) {
        return;
      }
      let changed = 0;
      const dropped = [];
      for (const p of sess.model.parts) {
        if (p.type === 'group') {
          continue;
        }
        if (p.type === 'shape') {
          const r = await host.read(joinPath(sess.dir, p.file));
          const parsed = r.error ? null : SC.parseModel(r.text);
          if (parsed && parsed.model) {
            const pts = parsed.model.points;
            if (JSON.stringify(pts) !== JSON.stringify(p.points) || parsed.model.color !== p.color) {
              p.points = pts.map((q) => [q[0], q[1]]);
              p.color = parsed.model.color;
              changed++;
            }
          }
          continue;
        }
        const a = await loadAsset(sess, p.file, !!loud || !assets.has(assetKey(sess, p.file)));
        if (p.type === 'sprite' && a && a.canvas && a.meta) {
          const m = DC.parseMeta(a.meta, a.w, a.h);
          if (m && (m.fw !== p.fw || m.fh !== p.fh || m.n !== p.n || m.cols !== p.cols || JSON.stringify(m.anims) !== JSON.stringify(p.anims))) {
            p.fw = m.fw;
            p.fh = m.fh;
            p.n = m.n;
            p.cols = m.cols;
            p.anims = m.anims.map((x) => ({ name: x.name, frames: x.frames.slice(), time: x.time, loops: x.loops }));
            if (p.seq && !p.anims.some((x) => x.name === p.seq)) {
              p.seq = null;
              dropped.push(`${p.id}의 기본 시퀀스`);
            }
            for (const c of sess.model.clips) {
              for (const t of c.tracks) {
                if (t.part === p.id && t.prop === 'seq') {
                  const n = t.keys.length;
                  t.keys = t.keys.filter((k) => k.v === null || p.anims.some((x) => x.name === k.v));
                  if (t.keys.length !== n) {
                    dropped.push(`${c.name}의 ${p.id} 시퀀스 키 ${n - t.keys.length}개`);
                  }
                }
              }
              c.tracks = c.tracks.filter((t) => t.keys.length > 0);
            }
            changed++;
          }
        }
      }
      if (changed > 0 && s === sess) {
        if (dropped.length > 0) {
          host.notify(`복합개체 편집기: 시트가 바뀌어 지웠습니다: ${dropped.join(', ')}\n`, 'info');
        }
        notice(`원본이 바뀐 부품 ${changed}개를 다시 읽었습니다.`);
        afterEdit();
      } else if (loud && s === sess) {
        notice('원본을 다시 읽었습니다.');
        invalidate();
      }
    }

    // ------------------------------------------------------------ the parts (tree, add, delete)

    function parentForNew() {
      const p = selPart();
      if (!p) {
        return null;
      }
      return p.type === 'group' ? p.id : p.parent;
    }

    function addGroup() {
      if (!s) {
        return;
      }
      const g = C.newPart('group', C.uniqueId(s.model, 'group'));
      const r = C.addPart(s.model, g, parentForNew());
      if (r.error) {
        notice(r.error, true);
        return;
      }
      s.sel = g.id;
      afterEdit();
    }

    async function addAssets() {
      if (!s) {
        return;
      }
      const paths = await host.pick(s.dir);
      if (!paths || paths.length === 0) {
        return;
      }
      await addAssetFiles(paths);
    }

    // imports the files into the folder and makes a part of each (PNG with a sheet's meta: a sprite; any other PNG: a
    // picture; .shape.json: a shape)
    async function addAssetFiles(paths) {
      const sess = s;
      const got = await host.importFiles(sess.dir, paths, sess.name);
      if (!got || got.error) {
        notice(got ? got.error : '가져오지 못했습니다.', true);
        return;
      }
      let last = null;
      for (const g of got) {
        const stem = g.name.replace(/\.shape\.json$/i, '').replace(/\.png$/i, '');
        const parent = parentForNew();
        let part;
        if (g.kind === 'shape') {
          const r = await host.read(joinPath(sess.dir, g.name));
          const parsed = r.error ? { error: r.error } : SC.parseModel(r.text);
          if (parsed.error) {
            notice(`${g.name}: ${parsed.error}`, true);
            continue;
          }
          part = C.newPart('shape', C.uniqueId(sess.model, stem), {
            file: g.name, points: parsed.model.points.map((q) => [q[0], q[1]]), color: parsed.model.color,
          });
        } else {
          const a = await loadAsset(sess, g.name, true);
          if (!a || !a.canvas) {
            notice(`${g.name}: ${a ? a.error : '읽지 못했습니다'}`, true);
            continue;
          }
          const m = a.meta ? DC.parseMeta(a.meta, a.w, a.h) : null;
          if (m && (m.n > 1 || m.anims.length > 0)) {
            part = C.newPart('sprite', C.uniqueId(sess.model, stem), {
              file: g.name, fw: m.fw, fh: m.fh, n: m.n, cols: m.cols, seq: m.anims.length > 0 ? m.anims[0].name : null,
              anims: m.anims.map((x) => ({ name: x.name, frames: x.frames.slice(), time: x.time, loops: x.loops })),
            });
          } else {
            part = C.newPart('image', C.uniqueId(sess.model, stem), { file: g.name });
          }
        }
        const r = C.addPart(sess.model, part, parent);
        if (r.error) {
          notice(r.error, true);
          break;
        }
        last = part.id;
      }
      if (last && s === sess) {
        s.sel = last;
        host.refreshTree();
        afterEdit();
        fit();
        invalidate();
      }
    }

    function deleteSel() {
      const p = selPart();
      if (!p) {
        return;
      }
      C.removePart(s.model, p.id);
      s.sel = null;
      afterEdit();
    }

    function stepSel(dir) {
      const p = selPart();
      if (p && C.stepPart(s.model, p.id, dir)) {
        afterEdit();
      }
    }

    function renderTree() {
      const list = F.treeList;
      list.textContent = '';
      if (!s) {
        return;
      }
      const flat = C.flatTree(s.model);
      if (flat.length === 0) {
        list.append(el('div', { class: 'comp-empty', text: '부품이 없습니다. ＋그림·도형… 이나 ＋묶음으로 시작하세요.' }));
      }
      for (const { part: p, depth } of flat) {
        const r = el('div', { class: `comp-node${s.sel === p.id ? ' on' : ''}`, draggable: true, title: p.file || p.type });
        r.dataset.id = p.id;
        r.style.paddingLeft = `${6 + depth * 14}px`;
        r.append(el('span', { class: 'comp-ico', text: ICON[p.type] }), el('span', { class: 'comp-name', text: p.id }));
        if (!p.visible) {
          r.append(el('span', { class: 'comp-hid', text: '숨김' }));
        }
        r.addEventListener('click', () => select(p.id));
        r.addEventListener('dblclick', () => {
          F.id.focus();
          F.id.select();
        });
        r.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', p.id);
          e.dataTransfer.effectAllowed = 'move';
        });
        r.addEventListener('dragover', (e) => {
          e.preventDefault();
          const rc = r.getBoundingClientRect();
          const y = (e.clientY - rc.top) / rc.height;
          r.classList.toggle('into', p.type === 'group' && y > 0.25 && y < 0.75);
          r.classList.toggle('above', !(p.type === 'group' && y > 0.25 && y < 0.75) && y <= 0.5);
          r.classList.toggle('below', !(p.type === 'group' && y > 0.25 && y < 0.75) && y > 0.5);
        });
        r.addEventListener('dragleave', () => r.classList.remove('into', 'above', 'below'));
        r.addEventListener('drop', (e) => {
          e.preventDefault();
          r.classList.remove('into', 'above', 'below');
          const id = e.dataTransfer.getData('text/plain');
          const rc = r.getBoundingClientRect();
          const y = (e.clientY - rc.top) / rc.height;
          dropPart(id, p, y);
        });
        list.append(r);
      }
      F.up.disabled = F.down.disabled = F.del.disabled = !s.sel;
    }

    // a part dropped on `target` (null: on the empty list): into a group (the middle), or before/after the target
    function dropPart(id, target, y) {
      if (!C.partOf(s.model, id) || (target && target.id === id)) {
        return;
      }
      let parent;
      let before = null;
      if (!target) {
        parent = null;
      } else if (target.type === 'group' && y > 0.25 && y < 0.75) {
        parent = target.id;
      } else {
        parent = target.parent;
        if (y <= 0.5) {
          before = target.id;
        } else {
          const sib = C.childrenOf(s.model, parent);
          const k = sib.findIndex((q) => q.id === target.id);
          before = k + 1 < sib.length && sib[k + 1].id !== id ? sib[k + 1].id : null;
        }
      }
      const r = C.movePart(s.model, id, parent, before);
      if (r.error) {
        notice(r.error, true);
        return;
      }
      afterEdit();
    }

    function select(id) {
      s.sel = id;
      s.ksel = [];
      renderTree();
      syncPanel();
      syncTime();
      invalidate();
    }

    // ------------------------------------------------------------ clips

    async function ask(title, label, initial, check) {
      return new Promise((resolve) => {
        const wrap = el('div');
        const inp = el('input', { type: 'text', class: 'comp-text', value: initial });
        const err = el('div', { class: 'modal-error' });
        wrap.append(el('div', { text: label }), inp, err);
        let done = false;
        let dlg = null;
        const finish = (v) => {
          if (!done) {
            done = true;
            resolve(v);
          }
          if (dlg) {
            dlg.close();
          }
        };
        const submit = () => {
          const v = inp.value.trim();
          const bad = check(v);
          if (bad) {
            err.textContent = bad;
            inp.focus();
            return;
          }
          finish(v);
        };
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            submit();
          }
        });
        dlg = host.dialog({
          title, body: wrap, width: 380, onClose: () => finish(null),
          actions: [{ label: '취소', onClick: () => finish(null) }, { label: '확인', primary: true, onClick: submit }],
        });
        inp.focus();
        inp.select();
      });
    }

    async function addClip() {
      if (!s) {
        return;
      }
      const base = s.model.clips.length === 0 ? 'idle' : 'clip';
      let n = base;
      for (let i = 2; C.clipOf(s.model, n); i++) {
        n = `${base}_${i}`;
      }
      const name = await ask('새 클립', '클립 이름 (a~z로 시작, 소문자·숫자·_)', n, (v) => C.nameProblem(v, '클립 이름') || (C.clipOf(s.model, v) ? '이미 있는 이름입니다.' : null));
      if (!name) {
        return;
      }
      const r = C.addClip(s.model, name, s.model.fps, true);
      if (r.error) {
        notice(r.error, true);
        return;
      }
      s.clip = name;
      s.frame = 0;
      s.ksel = [];
      setMode('anim', true);
      afterEdit();
    }

    async function renameClip() {
      const clip = curClip();
      if (!clip) {
        return;
      }
      const name = await ask('클립 이름 바꾸기', '새 이름', clip.name, (v) => (v === clip.name ? null : C.nameProblem(v, '클립 이름') || (C.clipOf(s.model, v) ? '이미 있는 이름입니다.' : null)));
      if (name && name !== clip.name) {
        C.renameClip(s.model, clip.name, name);
        s.clip = name;
        afterEdit();
      }
    }

    function deleteClip() {
      const clip = curClip();
      if (!clip || !host.confirm(`클립 '${clip.name}'을(를) 지울까요? (되돌리기로 살릴 수 있습니다)`)) {
        return;
      }
      C.removeClip(s.model, clip.name);
      s.clip = s.model.clips.length > 0 ? s.model.clips[0].name : null;
      s.frame = 0;
      s.ksel = [];
      afterEdit();
    }

    async function addMarkerHere() {
      const clip = curClip();
      if (!clip) {
        notice('이름표는 클립에 둡니다. 먼저 클립을 만드세요.', true);
        return;
      }
      if (s.frame >= clip.length) {
        notice(`이름표는 0~${clip.length - 1} 프레임에 둡니다.`, true);
        return;
      }
      const name = await ask('이름표', `${s.frame}프레임에 둘 이름표 (게임이 h.onEvent(이름)으로 받습니다)`, 'step', (v) => (/^[\p{L}\p{N}_.-]{1,24}$/u.test(v) ? null : '글자·숫자·_ . - 로 24자까지입니다.'));
      if (name) {
        const r = C.addMarker(clip, s.frame, name);
        if (r.error) {
          notice(r.error, true);
          return;
        }
        s.ksel = [{ marker: true, f: s.frame, name }];
        afterEdit();
      }
    }

    function setMode(mode, quiet) {
      if (!s) {
        return;
      }
      s.mode = mode;
      if (mode === 'setup') {
        stopPlay();
        if (s.tool === 'pivot') {
          s.tool = 'move';
        }
      } else if (!curClip() && !quiet && s.model.clips.length === 0) {
        notice('움직임을 만들려면 클립이 필요합니다. 클립 옆의 ＋를 누르세요.');
      }
      syncTools();
      syncClips();
      syncPanel();
      syncTime();
      invalidate();
    }

    function setTool(id) {
      if (!s) {
        return;
      }
      if (id === 'pivot' && s.mode !== 'setup') {
        notice('기준점은 배치에서만 바꿉니다.', true);
        return;
      }
      s.tool = id;
      syncTools();
      canvas.focus();
    }

    // ------------------------------------------------------------ the playhead and playing

    function gotoFrame(f) {
      if (!s) {
        return;
      }
      stopPlay();
      s.frame = clamp(Number.isFinite(f) ? f : 0, 0, maxFrame());
      afterNav();
    }

    function togglePlay() {
      if (!s) {
        return;
      }
      if (s.playing) {
        stopPlay();
        afterNav();
        return;
      }
      const clip = curClip();
      if (!clip) {
        notice('재생할 클립이 없습니다.', true);
        return;
      }
      if (s.mode !== 'anim') {
        setMode('anim', true);
      }
      s.playing = true;
      const from = clip.loop || s.frame < clip.length ? s.frame : 0;
      const t0 = performance.now();
      const mine = s;
      const tick = (now) => {
        if (s !== mine || !mine.playing) {
          return;
        }
        const c = C.clipOf(mine.model, mine.clip);
        if (!c) {
          mine.playing = false;
          return;
        }
        const steps = Math.floor(((now - t0) / 1000) * mine.model.fps);
        let f = from + steps;
        if (c.loop) {
          f %= c.length;
        } else if (f >= c.length) {
          f = c.length;
          mine.playing = false;
        }
        if (f !== mine.frame || !mine.playing) {
          mine.frame = f;
          syncTimeLight();
          invalidate();
        }
        if (mine.playing) {
          raf = requestAnimationFrame(tick);
        } else {
          afterNav();
        }
      };
      raf = requestAnimationFrame(tick);
      syncTime();
    }

    function stopPlay() {
      if (s && s.playing) {
        s.playing = false;
      }
      cancelAnimationFrame(raf);
      raf = 0;
      if (F.play) {
        F.play.textContent = '▶';
      }
    }

    // ------------------------------------------------------------ the panel

    function syncTools() {
      if (!s) {
        return;
      }
      F.modeSetup.classList.toggle('on', s.mode === 'setup');
      F.modeAnim.classList.toggle('on', s.mode === 'anim');
      for (const [id, b] of Object.entries(F.tools)) {
        b.classList.toggle('on', s.tool === id);
      }
      F.tools.pivot.disabled = s.mode !== 'setup';
      F.undo.disabled = s.undo.length === 0;
      F.redo.disabled = s.redo.length === 0;
      F.up.disabled = F.down.disabled = F.del.disabled = !s.sel;
    }

    function syncClips() {
      if (!s) {
        return;
      }
      F.clip.textContent = '';
      F.clip.append(el('option', { value: '', text: s.model.clips.length === 0 ? '(클립 없음)' : '(고르세요)' }));
      for (const c of s.model.clips) {
        F.clip.append(el('option', { value: c.name, text: c.name }));
      }
      F.clip.value = s.clip || '';
      const clip = curClip();
      F.len.value = clip ? String(clip.length) : '';
      F.len.disabled = !clip;
      F.loop.checked = clip ? clip.loop : false;
      F.loop.disabled = !clip;
      F.clipRename.disabled = F.clipDel.disabled = !clip;
      F.marker.disabled = !clip;
      F.keyAll.disabled = !clip || s.mode !== 'anim';
      F.frame.max = String(maxFrame());
      F.frame.disabled = !clip;
      F.play.disabled = F.prev.disabled = F.next.disabled = !clip;
      syncTools();
    }

    function syncPanel() {
      if (!s) {
        return;
      }
      const p = selPart();
      const clip = s.mode === 'anim' ? curClip() : null;
      const pose = p ? curPose()[p.id] : null;
      side.classList.toggle('none', !p);
      F.id.value = p ? p.id : '';
      F.id.disabled = !p;
      F.kind.textContent = p ? `${{ group: '묶음', image: '그림', sprite: '스프라이트 시트', shape: '도형' }[p.type]}${p.parent ? ` · 안: ${p.parent}` : ''}` : '부품을 고르세요';
      F.file.textContent = p && p.file ? p.file : '';
      F.fileOpen.hidden = !(p && p.file);
      F.poseNote.textContent = !p ? '' : s.mode === 'anim' ? (clip ? `${clip.name} ${s.frame}프레임 (값을 바꾸면 이 프레임에 키가 찍힙니다)` : '움직임에는 클립이 필요합니다') : '처음 자세 (값을 바꾸면 처음 자세가 바뀝니다)';
      for (const k of C.CONT) {
        const i = F.num[k];
        i.disabled = !p;
        if (p && document.activeElement !== i) {
          i.value = short(pose[k]);
        }
        const t = clip && p ? C.trackOf(clip, p.id, k) : null;
        const here = !!t && t.keys.some((q) => q.f === s.frame);
        F.keyBtn[k].textContent = here ? '◆' : t ? '◈' : '◇';
        F.keyBtn[k].classList.toggle('on', here);
        F.keyBtn[k].disabled = !clip || !p;
        F.keyBtn[k].title = here ? '이 프레임의 키를 지운다' : '이 프레임에 키를 찍는다';
      }
      F.visible.disabled = !p;
      F.visible.checked = p ? pose.visible : false;
      for (const k of ['visible', 'seq']) {
        const t = clip && p ? C.trackOf(clip, p.id, k) : null;
        const here = !!t && t.keys.some((q) => q.f === s.frame);
        F.keyBtn[k].textContent = here ? '◆' : t ? '◈' : '◇';
        F.keyBtn[k].classList.toggle('on', here);
        F.keyBtn[k].disabled = !clip || !p;
      }
      F.anchorRow.hidden = !p || p.type === 'group';
      F.ax.disabled = F.ay.disabled = s.mode !== 'setup';
      if (p && p.type !== 'group') {
        if (document.activeElement !== F.ax) {
          F.ax.value = short(p.anchor[0]);
        }
        if (document.activeElement !== F.ay) {
          F.ay.value = short(p.anchor[1]);
        }
      }
      F.seqRow.hidden = !(p && p.type === 'sprite');
      if (p && p.type === 'sprite') {
        F.seq.textContent = '';
        F.seq.append(el('option', { value: '', text: '(멈춤: 첫 프레임)' }));
        for (const a of p.anims) {
          F.seq.append(el('option', { value: a.name, text: `${a.name} (${a.frames.length}장, ${short(a.time)}초)` }));
        }
        F.seq.value = pose.seq === null || pose.seq === undefined ? '' : pose.seq;
        F.seq.disabled = false;
      }
      F.colorRow.hidden = !(p && p.type === 'shape');
      if (p && p.type === 'shape') {
        F.color.value = p.color;
      }
      F.copy.disabled = false;
      F.fps.value = String(s.model.fps);
      // the selected key
      const k = firstKey();
      const kInfo = k ? describeKey(k) : null;
      F.keyInfo.textContent = kInfo ? kInfo.text : '시간표에서 키(◆)를 누르면 여기서 고칩니다';
      F.keyRow.hidden = !(kInfo && kInfo.num);
      F.keyEaseRow.hidden = !(kInfo && kInfo.cont);
      F.keyDel.disabled = !k;
      if (kInfo && kInfo.num && document.activeElement !== F.keyVal) {
        F.keyVal.value = short(kInfo.key.v);
      }
      if (kInfo && kInfo.cont) {
        F.keyEase.value = kInfo.key.ease || 'linear';
      }
      const ex = C.exportSf(s.model, s.name || 'ani');
      F.outInfo.textContent = ex.error ? `내보낼 수 없음: ${ex.error}` : s.name ? `이름.sf → ${s.name}.sf (게임에서 import ani.${s.name}.${s.name})` : '이 파일 이름에서 모듈 이름을 알 수 없습니다';
      F.outInfo.classList.toggle('bad', !!ex.error);
      syncTools();
    }

    // ------------------------------------------------------------ keys (selection, edit)

    const keyExists = (k) => {
      const clip = curClip();
      if (!clip) {
        return false;
      }
      if (k.marker) {
        return (clip.markers || []).some((m) => m.f === k.f && m.name === k.name);
      }
      if (k.prop) {
        const t = C.trackOf(clip, k.part, k.prop);
        return !!t && t.keys.some((q) => q.f === k.f);
      }
      return clip.tracks.some((t) => t.part === k.part && t.keys.some((q) => q.f === k.f));
    };

    // the selected key item → the key object (the first one of a part's frame)
    function firstKey() {
      const clip = curClip();
      if (!clip || s.ksel.length === 0) {
        return null;
      }
      return s.ksel[0];
    }

    function describeKey(k) {
      const clip = curClip();
      if (k.marker) {
        return { text: `이름표 ${k.name}, ${k.f}프레임` };
      }
      if (k.prop) {
        const t = C.trackOf(clip, k.part, k.prop);
        const key = t ? t.keys.find((q) => q.f === k.f) : null;
        if (!key) {
          return null;
        }
        const cont = C.CONT.includes(k.prop);
        return { key, cont, num: cont, text: `${k.part}.${k.prop} ${k.f}프레임${cont ? '' : `: ${key.v === null ? '멈춤' : String(key.v)}`}` };
      }
      const n = clip.tracks.filter((t) => t.part === k.part && t.keys.some((q) => q.f === k.f)).length;
      return { text: `${k.part}의 ${k.f}프레임 키 ${n}개 (끌어서 옮기고, 펼치면 하나씩 고칩니다)` };
    }

    function editKey(fn) {
      const k = firstKey();
      const clip = curClip();
      if (!k || !k.prop || !clip) {
        return;
      }
      const t = C.trackOf(clip, k.part, k.prop);
      const key = t ? t.keys.find((q) => q.f === k.f) : null;
      if (key) {
        fn(key);
        if (k.prop === 'alpha') {
          key.v = clamp(key.v, 0, 1);
        }
        afterEdit();
      }
    }

    function deleteKeys() {
      const clip = curClip();
      if (!clip || s.ksel.length === 0) {
        return;
      }
      for (const k of s.ksel) {
        if (k.marker) {
          C.removeMarker(clip, k.f, k.name);
        } else if (k.prop) {
          C.removeKey(clip, k.part, k.prop, k.f);
        } else {
          for (const t of clip.tracks.slice()) {
            if (t.part === k.part) {
              C.removeKey(clip, t.part, t.prop, k.f);
            }
          }
        }
      }
      s.ksel = [];
      afterEdit();
    }

    // ------------------------------------------------------------ timeline

    // the rows of the timeline: the ruler, the markers, a row for each part (and the tracks of the selected one)
    function timeRows() {
      const clip = curClip();
      const rows = [{ kind: 'ruler', h: RULER_H }, { kind: 'markers', h: ROW_H }];
      for (const { part: p, depth } of C.flatTree(s.model)) {
        rows.push({ kind: 'part', id: p.id, depth, h: ROW_H });
        if (clip && s.sel === p.id) {
          for (const t of clip.tracks) {
            if (t.part === p.id) {
              rows.push({ kind: 'prop', id: p.id, prop: t.prop, h: ROW_H });
            }
          }
        }
      }
      let y = 0;
      for (const r of rows) {
        r.y = y;
        y += r.h;
      }
      return { rows, total: y };
    }

    const ppf = () => {
      const clip = curClip();
      const len = clip ? clip.length : 24;
      const w = Math.max(200, tcanvas.clientWidth - LABEL_W - 20);
      return clamp(w / Math.max(1, len), 4, 24);
    };
    const frameX = (f) => LABEL_W + f * ppf() - s.tscroll;
    const xFrame = (x) => Math.round((x - LABEL_W + s.tscroll) / ppf());

    function drawTime() {
      if (!s) {
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      const w = tcanvas.clientWidth;
      const h = tcanvas.clientHeight;
      if (tcanvas.width !== Math.round(w * dpr) || tcanvas.height !== Math.round(h * dpr)) {
        tcanvas.width = Math.round(w * dpr);
        tcanvas.height = Math.round(h * dpr);
      }
      tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      tctx.clearRect(0, 0, w, h);
      tctx.fillStyle = '#1e1e1e';
      tctx.fillRect(0, 0, w, h);
      const clip = curClip();
      const { rows, total } = timeRows();
      s.trows = rows;
      s.ttotal = total;
      tctx.font = '11px sans-serif';
      tctx.textBaseline = 'middle';
      if (!clip) {
        tctx.fillStyle = '#888';
        tctx.fillText(s.model.clips.length === 0 ? '클립이 없습니다. 위의 ＋로 클립(움직임 하나)을 만드세요.' : '클립을 고르세요.', 12, 40);
        return;
      }
      const pf = ppf();
      const len = clip.length;
      const x0 = frameX(0);
      const x1 = frameX(len);
      // names column
      for (const r of rows) {
        if (r.kind === 'part') {
          const p = C.partOf(s.model, r.id);
          tctx.fillStyle = s.sel === r.id ? '#2a3a4c' : r.y % (ROW_H * 2) === 0 ? '#222' : '#1e1e1e';
          tctx.fillRect(0, r.y, w, r.h);
          tctx.fillStyle = s.sel === r.id ? '#fff' : '#bbb';
          tctx.fillText(`${ICON[p.type]} ${p.id}`, 8 + r.depth * 12, r.y + r.h / 2);
        } else if (r.kind === 'prop') {
          tctx.fillStyle = '#242a31';
          tctx.fillRect(0, r.y, w, r.h);
          tctx.fillStyle = '#8fb4d8';
          tctx.fillText(`    ${r.prop}`, 14, r.y + r.h / 2);
        } else if (r.kind === 'markers') {
          tctx.fillStyle = '#26221a';
          tctx.fillRect(0, r.y, w, r.h);
          tctx.fillStyle = '#d8b46f';
          tctx.fillText('이름표', 8, r.y + r.h / 2);
        }
      }
      // the frames area
      tctx.save();
      tctx.beginPath();
      tctx.rect(LABEL_W, 0, w - LABEL_W, h);
      tctx.clip();
      tctx.fillStyle = '#25282e';
      tctx.fillRect(x0, 0, x1 - x0, h);
      // ruler
      tctx.fillStyle = '#2b2f36';
      tctx.fillRect(LABEL_W, 0, w - LABEL_W, RULER_H);
      const stepMajor = pf >= 12 ? 5 : pf >= 6 ? 10 : 20;
      for (let f = 0; f <= len; f++) {
        const x = frameX(f);
        if (x < LABEL_W - 2 || x > w + 2) {
          continue;
        }
        const major = f % stepMajor === 0;
        tctx.strokeStyle = major ? '#4a5260' : '#333a44';
        tctx.beginPath();
        tctx.moveTo(x + 0.5, major ? 6 : 14);
        tctx.lineTo(x + 0.5, major ? total : RULER_H);
        tctx.stroke();
        if (major) {
          tctx.fillStyle = '#aab';
          tctx.fillText(String(f), x + 3, 9);
        }
      }
      tctx.fillStyle = '#778';
      tctx.fillText(`${len}프레임`, x1 + 4, 9);
      // keys
      const sel = (k) => s.ksel.some((q) => q.f === k.f && q.part === k.part && q.prop === k.prop && q.marker === k.marker && q.name === k.name);
      const diamond = (x, y, on, ghost, color) => {
        tctx.beginPath();
        tctx.moveTo(x, y - 5);
        tctx.lineTo(x + 5, y);
        tctx.lineTo(x, y + 5);
        tctx.lineTo(x - 5, y);
        tctx.closePath();
        tctx.globalAlpha = ghost ? 0.35 : 1;
        tctx.fillStyle = on ? '#fff' : color;
        tctx.fill();
        tctx.strokeStyle = on ? '#4fd1ff' : '#111';
        tctx.lineWidth = on ? 2 : 1;
        tctx.stroke();
        tctx.lineWidth = 1;
        tctx.globalAlpha = 1;
      };
      for (const r of rows) {
        const cy = r.y + r.h / 2;
        if (r.kind === 'markers') {
          for (const mk of clip.markers || []) {
            diamond(frameX(mk.f), cy, sel({ marker: true, f: mk.f, name: mk.name }), false, '#e0b050');
            tctx.fillStyle = '#d8b46f';
            tctx.fillText(mk.name, frameX(mk.f) + 7, cy);
          }
        } else if (r.kind === 'part') {
          const frames = new Set();
          for (const t of clip.tracks) {
            if (t.part === r.id) {
              for (const k of t.keys) {
                if (k.f <= len) {
                  frames.add(k.f);
                }
              }
            }
          }
          for (const f of frames) {
            diamond(frameX(f), cy, sel({ part: r.id, prop: null, f }), false, '#6fb7ff');
          }
        } else if (r.kind === 'prop') {
          const t = C.trackOf(clip, r.id, r.prop);
          if (t) {
            for (const k of t.keys) {
              diamond(frameX(k.f), cy, sel({ part: r.id, prop: r.prop, f: k.f }), false, C.CONT.includes(r.prop) ? '#6fb7ff' : '#8fe0a0');
            }
            if (clip.loop && C.CONT.includes(r.prop)) {
              diamond(frameX(len), cy, false, true, '#6fb7ff');
            }
          }
        }
      }
      // the playhead
      const px = frameX(s.frame);
      tctx.strokeStyle = '#ff5d5d';
      tctx.lineWidth = 1.5;
      tctx.beginPath();
      tctx.moveTo(px + 0.5, 0);
      tctx.lineTo(px + 0.5, Math.max(total, h));
      tctx.stroke();
      tctx.lineWidth = 1;
      tctx.fillStyle = '#ff5d5d';
      tctx.fillRect(px - 9, 0, 18, 12);
      tctx.fillStyle = '#fff';
      tctx.fillText(String(s.frame), px - 7, 6);
      tctx.restore();
    }

    function syncTime() {
      if (!s) {
        return;
      }
      const clip = curClip();
      F.frame.value = String(s.frame);
      F.play.textContent = s.playing ? '■' : '▶';
      F.timeInfo.textContent = clip ? `${s.frame}/${clip.length}프레임 · ${short(s.frame / s.model.fps)}초 (${s.model.fps} FPS, ${short(clip.length / s.model.fps)}초)` : '';
      drawTime();
    }

    // while playing: the frame number and the timeline only
    function syncTimeLight() {
      F.frame.value = String(s.frame);
      const clip = curClip();
      F.timeInfo.textContent = clip ? `${s.frame}/${clip.length}프레임 · ${short(s.frame / s.model.fps)}초` : '';
      drawTime();
      if (!s.playing) {
        syncPanel();
      }
    }

    function timeHit(x, y) {
      const clip = curClip();
      if (!clip || !s.trows) {
        return null;
      }
      const row = s.trows.find((r) => y >= r.y && y < r.y + r.h);
      if (!row) {
        return null;
      }
      if (row.kind === 'ruler') {
        return { row, ruler: true };
      }
      if (x < LABEL_W) {
        return { row, label: true };
      }
      const near = (f) => Math.abs(frameX(f) - x) <= PICK;
      if (row.kind === 'markers') {
        for (const mk of clip.markers || []) {
          if (near(mk.f)) {
            return { row, key: { marker: true, f: mk.f, name: mk.name } };
          }
        }
      } else if (row.kind === 'part') {
        const frames = new Set();
        for (const t of clip.tracks) {
          if (t.part === row.id) {
            t.keys.forEach((k) => frames.add(k.f));
          }
        }
        for (const f of frames) {
          if (near(f)) {
            return { row, key: { part: row.id, prop: null, f } };
          }
        }
      } else if (row.kind === 'prop') {
        const t = C.trackOf(clip, row.id, row.prop);
        for (const k of t ? t.keys : []) {
          if (near(k.f)) {
            return { row, key: { part: row.id, prop: row.prop, f: k.f } };
          }
        }
      }
      return { row, empty: true };
    }

    tcanvas.addEventListener('pointerdown', (e) => {
      if (!s) {
        return;
      }
      tcanvas.focus();
      const rc = tcanvas.getBoundingClientRect();
      const x = e.clientX - rc.left;
      const y = e.clientY - rc.top;
      const hit = timeHit(x, y);
      if (!hit) {
        return;
      }
      try {
        tcanvas.setPointerCapture(e.pointerId);
      } catch (err) {
        // (a synthetic event has no pointer to capture)
      }
      if (hit.ruler || (hit.empty && hit.row.kind !== 'markers')) {
        if (hit.empty && hit.row.kind === 'part') {
          s.sel = hit.row.id;
          renderTree();
        }
        if (hit.empty) {
          s.ksel = [];
        }
        gotoFrame(xFrame(x));
        s.drag = { kind: 'scrub' };
        return;
      }
      if (hit.label) {
        if (hit.row.id) {
          select(hit.row.id);
        }
        return;
      }
      if (hit.empty) {                       // the markers row, empty
        s.ksel = [];
        gotoFrame(xFrame(x));
        return;
      }
      // a key: select it (Shift adds) and start moving
      const k = hit.key;
      const has = s.ksel.some((q) => q.f === k.f && q.part === k.part && q.prop === k.prop && q.marker === k.marker && q.name === k.name);
      if (e.shiftKey) {
        s.ksel = has ? s.ksel.filter((q) => !(q.f === k.f && q.part === k.part && q.prop === k.prop && q.marker === k.marker && q.name === k.name)) : [...s.ksel, k];
      } else if (!has) {
        s.ksel = [k];
      }
      if (k.part && s.sel !== k.part) {
        s.sel = k.part;
        renderTree();
      }
      stopPlay();
      s.frame = clamp(k.f, 0, maxFrame());
      s.drag = { kind: 'keys', x0: x, df: 0, base: JSON.stringify(curClip()), items: s.ksel.map((q) => Object.assign({}, q)) };
      afterNav();
    });

    tcanvas.addEventListener('pointermove', (e) => {
      if (!s || !s.drag) {
        return;
      }
      const rc = tcanvas.getBoundingClientRect();
      const x = e.clientX - rc.left;
      if (s.drag.kind === 'scrub') {
        gotoFrame(xFrame(x));
        return;
      }
      if (s.drag.kind === 'keys') {
        const df = Math.round((x - s.drag.x0) / ppf());
        if (df !== s.drag.df) {
          if (applyKeyMove(s.drag, df)) {
            s.drag.df = df;
            syncTime();
            invalidate();
          }
        }
      }
    });

    tcanvas.addEventListener('pointerup', () => {
      if (!s || !s.drag) {
        return;
      }
      const d = s.drag;
      s.drag = null;
      if (d.kind === 'keys' && d.df !== 0) {
        s.ksel = d.items.map((q) => Object.assign({}, q, { f: q.f + d.df }));
        afterEdit();
      }
    });

    // moves the dragged keys by df frames from the state at the start of the drag; false when it cannot be (a key would
    // meet another or leave the clip)
    function applyKeyMove(d, df) {
      const clip = curClip();
      const before = JSON.stringify(clip);
      const base = JSON.parse(d.base);
      clip.tracks = base.tracks;
      clip.markers = base.markers || [];
      const items = d.items.slice().sort((a, b) => (df > 0 ? b.f - a.f : a.f - b.f));
      const top = clip.loop ? clip.length - 1 : clip.length;
      for (const it of items) {
        const to = it.f + df;
        if (to < 0 || to > top) {
          return fail(clip, before);
        }
        if (it.marker) {
          const mk = clip.markers.find((m) => m.f === it.f && m.name === it.name);
          if (!mk || (to > clip.length - 1) || clip.markers.some((m) => m.f === to && m.name === it.name && m !== mk)) {
            return fail(clip, before);
          }
          mk.f = to;
        } else if (it.prop) {
          if (!C.moveKey(clip, it.part, it.prop, it.f, to)) {
            return fail(clip, before);
          }
        } else {
          for (const t of clip.tracks.filter((q) => q.part === it.part && q.keys.some((k) => k.f === it.f))) {
            if (!C.moveKey(clip, t.part, t.prop, it.f, to)) {
              return fail(clip, before);
            }
          }
        }
      }
      clip.markers.sort((a, b) => a.f - b.f);
      return true;
    }

    function fail(clip, before) {
      const old = JSON.parse(before);
      clip.tracks = old.tracks;
      clip.markers = old.markers || [];
      return false;
    }

    tcanvas.addEventListener('dblclick', (e) => {
      if (!s) {
        return;
      }
      const rc = tcanvas.getBoundingClientRect();
      const hit = timeHit(e.clientX - rc.left, e.clientY - rc.top);
      if (hit && hit.empty && hit.row.kind === 'markers') {
        s.frame = clamp(xFrame(e.clientX - rc.left), 0, maxFrame());
        addMarkerHere();
      } else if (hit && hit.empty && hit.row.kind === 'prop') {
        s.frame = clamp(xFrame(e.clientX - rc.left), 0, maxFrame());
        s.sel = hit.row.id;
        toggleKey(hit.row.prop);
      }
    });

    tcanvas.addEventListener('wheel', (e) => {
      if (!s) {
        return;
      }
      e.preventDefault();
      const clip = curClip();
      const max = clip ? Math.max(0, clip.length * ppf() + 40 - (tcanvas.clientWidth - LABEL_W)) : 0;
      s.tscroll = clamp(s.tscroll + (e.deltaX || e.deltaY), 0, max);
      drawTime();
    }, { passive: false });

    // ------------------------------------------------------------ the stage

    const cw = () => canvas.clientWidth;
    const ch = () => canvas.clientHeight;

    function resize() {
      const dpr = window.devicePixelRatio || 1;
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      tcanvas.style.width = `${tcWrap.clientWidth}px`;
      tcanvas.style.height = `${Math.max(40, tcWrap.clientHeight)}px`;
    }

    function fit() {
      if (!s) {
        return;
      }
      const w = cw() || 600;
      const h = ch() || 400;
      let x0 = -16;
      let y0 = -16;
      let x1 = 16;
      let y1 = 16;
      const pose = C.poseAt(s.model, null, 0);
      const mats = C.worldMatrices(s.model, pose);
      for (const p of s.model.parts) {
        if (p.type === 'group') {
          continue;
        }
        const sz = sizeOf(p);
        const m = mats[p.id];
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const q = C.apply(m, (u - p.anchor[0]) * sz.w, (v - p.anchor[1]) * sz.h);
          x0 = Math.min(x0, q[0]);
          y0 = Math.min(y0, q[1]);
          x1 = Math.max(x1, q[0]);
          y1 = Math.max(y1, q[1]);
        }
      }
      s.zoom = clamp(Math.floor(Math.min((w - 60) / (x1 - x0), (h - 60) / (y1 - y0)) * 4) / 4, 0.5, 16);
      s.ox = w / 2 - ((x0 + x1) / 2) * s.zoom;
      s.oy = h / 2 - ((y0 + y1) / 2) * s.zoom;
      s.fitted = true;
    }

    function invalidate() {
      if (!s || s.queued) {
        return;
      }
      const mine = s;
      mine.queued = true;
      requestAnimationFrame(() => {
        mine.queued = false;
        if (s === mine) {
          draw();
        }
      });
    }

    const toWorld = (sx, sy) => [(sx - s.ox) / s.zoom, (sy - s.oy) / s.zoom];
    const toScreen = (wx, wy) => [s.ox + wx * s.zoom, s.oy + wy * s.zoom];

    // the picture of a part with its transform m (to the composite's coordinates) and the alpha it has with its parents
    function paintPart(p, o, m, alpha, f) {
      const z = s.zoom;
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr * z * m[0], dpr * z * m[1], dpr * z * m[2], dpr * z * m[3], dpr * (s.ox + z * m[4]), dpr * (s.oy + z * m[5]));
      ctx.globalAlpha = alpha;
      const sz = sizeOf(p);
      const ox = -p.anchor[0] * sz.w;
      const oy = -p.anchor[1] * sz.h;
      if (p.type === 'shape') {
        ctx.fillStyle = p.color;
        ctx.beginPath();
        p.points.forEach((q, i) => {
          const x = q[0] - sz.x0 + ox;
          const y = q[1] - sz.y0 + oy;
          if (i === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }
        });
        ctx.closePath();
        ctx.fill();
      } else {
        const a = assetOf(p.file);
        if (!a || !a.canvas) {
          ctx.fillStyle = '#6a2a2a';
          ctx.fillRect(ox, oy, sz.w, sz.h);
          ctx.strokeStyle = '#ff7b7b';
          ctx.lineWidth = 1 / z;
          ctx.strokeRect(ox, oy, sz.w, sz.h);
        } else if (p.type === 'image') {
          ctx.drawImage(a.canvas, ox, oy);
        } else {
          const i = spriteFrame(p, o, f);
          const cols = p.cols || Math.max(1, Math.floor(a.w / p.fw));
          ctx.drawImage(a.canvas, (i % cols) * p.fw, Math.floor(i / cols) * p.fh, p.fw, p.fh, ox, oy, p.fw, p.fh);
        }
      }
      ctx.globalAlpha = 1;
    }

    // the frame of a sprite's sheet to show at frame f (the formula of Sprite.play: frames[floor(t · n / time) % n])
    function spriteFrame(p, o, f) {
      if (o.seq === null || o.seq === undefined) {
        return 0;
      }
      const a = p.anims.find((x) => x.name === o.seq);
      if (!a) {
        return 0;
      }
      const n = a.frames.length;
      const t = Math.max(0, (f - o.seqFrom) / fpsOf());
      const i = Math.floor((t * n) / a.time);
      const loops = o.seqLoops === null ? a.loops : o.seqLoops;
      if (loops > 0 && i >= n * loops) {
        return a.frames[n - 1];
      }
      return a.frames[i % n];
    }

    function draw() {
      if (!s) {
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      const w = cw();
      const h = ch();
      if (w === 0 || h === 0) {
        return;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#1b2030';
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = false;
      const z = s.zoom;
      // grid
      if (z >= 3) {
        const [wx0, wy0] = toWorld(0, 0);
        const [wx1, wy1] = toWorld(w, h);
        ctx.lineWidth = 1;
        for (let x = Math.floor(wx0); x <= wx1; x++) {
          ctx.strokeStyle = x % 8 === 0 ? GRID8_COLOR : GRID_COLOR;
          const sx = Math.round(s.ox + x * z) + 0.5;
          ctx.beginPath();
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, h);
          ctx.stroke();
        }
        for (let y = Math.floor(wy0); y <= wy1; y++) {
          ctx.strokeStyle = y % 8 === 0 ? GRID8_COLOR : GRID_COLOR;
          const sy = Math.round(s.oy + y * z) + 0.5;
          ctx.beginPath();
          ctx.moveTo(0, sy);
          ctx.lineTo(w, sy);
          ctx.stroke();
        }
      }
      ctx.strokeStyle = AXIS_COLOR;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(s.oy) + 0.5);
      ctx.lineTo(w, Math.round(s.oy) + 0.5);
      ctx.moveTo(Math.round(s.ox) + 0.5, 0);
      ctx.lineTo(Math.round(s.ox) + 0.5, h);
      ctx.stroke();
      // the parts
      const clip = s.mode === 'anim' ? curClip() : null;
      const f = clip ? s.frame : 0;
      const pose = C.poseAt(s.model, clip, f);
      const mats = C.worldMatrices(s.model, pose);
      const eff = {};
      const vis = {};
      for (const { part: p } of C.flatTree(s.model)) {
        const par = p.parent === null ? null : p.parent;
        eff[p.id] = (par ? eff[par] : 1) * pose[p.id].alpha;
        vis[p.id] = (par ? vis[par] : true) && pose[p.id].visible;
        if (p.type !== 'group' && vis[p.id] && eff[p.id] > 0) {
          paintPart(p, pose[p.id], mats[p.id], eff[p.id], f);
        }
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // the path of the selected part (in 움직임)
      const sp = selPart();
      if (sp && clip) {
        drawPath(sp, clip);
      }
      // the selection: its box and its pivot
      if (sp) {
        drawSelection(sp, mats[sp.id], pose[sp.id]);
      }
      s.hitMats = mats;
      s.hitVis = vis;
      s.hitEff = eff;
    }

    function drawPath(sp, clip) {
      const props = ['x', 'y'].map((k) => C.trackOf(clip, sp.id, k));
      if (!props[0] && !props[1] && !(sp.parent && C.trackOf(clip, sp.parent, 'x'))) {
        return;
      }
      const step = Math.max(1, Math.ceil(clip.length / 200));
      ctx.strokeStyle = '#ffd27a';
      ctx.fillStyle = '#ffd27a';
      ctx.lineWidth = 1;
      ctx.beginPath();
      let first = true;
      for (let f = 0; f <= clip.length; f += step) {
        const m = C.worldMatrices(s.model, C.poseAt(s.model, clip, f))[sp.id];
        const [sx, sy] = toScreen(m[4], m[5]);
        if (first) {
          ctx.moveTo(sx, sy);
          first = false;
        } else {
          ctx.lineTo(sx, sy);
        }
      }
      ctx.stroke();
      const keyFrames = new Set();
      for (const t of clip.tracks) {
        if (t.part === sp.id && (t.prop === 'x' || t.prop === 'y')) {
          t.keys.forEach((k) => keyFrames.add(k.f));
        }
      }
      for (const kf of keyFrames) {
        const m = C.worldMatrices(s.model, C.poseAt(s.model, clip, kf))[sp.id];
        const [sx, sy] = toScreen(m[4], m[5]);
        ctx.fillRect(sx - 3, sy - 3, 6, 6);
      }
    }

    // the corners of a part's box in screen points
    function boxOf(p, m) {
      const sz = sizeOf(p);
      const pts = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
        const q = C.apply(m, (u - p.anchor[0]) * sz.w, (v - p.anchor[1]) * sz.h);
        return toScreen(q[0], q[1]);
      });
      return pts;
    }

    function drawSelection(sp, m, o) {
      ctx.strokeStyle = SEL_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      if (sp.type !== 'group') {
        const b = boxOf(sp, m);
        ctx.beginPath();
        b.forEach((q, i) => (i === 0 ? ctx.moveTo(q[0], q[1]) : ctx.lineTo(q[0], q[1])));
        ctx.closePath();
        ctx.stroke();
      } else {
        // a group: the boxes of what is in it
        for (const q of s.model.parts) {
          if (q.type !== 'group' && C.isInside(s.model, q.id, sp.id)) {
            const b = boxOf(q, s.hitMats ? s.hitMats[q.id] || m : m);
            ctx.beginPath();
            b.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt[0], pt[1]) : ctx.lineTo(pt[0], pt[1])));
            ctx.closePath();
            ctx.stroke();
          }
        }
      }
      ctx.setLineDash([]);
      // the pivot: the part's own origin, and the handles of the tool
      const [px, py] = toScreen(m[4], m[5]);
      ctx.strokeStyle = '#ff6b6b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px - 7, py);
      ctx.lineTo(px + 7, py);
      ctx.moveTo(px, py - 7);
      ctx.lineTo(px, py + 7);
      ctx.stroke();
      if (s.tool === 'rotate' || s.tool === 'scale') {
        const r = 36;
        ctx.strokeStyle = SEL_COLOR;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.stroke();
        const ang = Math.atan2(m[1], m[0]);
        ctx.fillStyle = SEL_COLOR;
        ctx.beginPath();
        ctx.arc(px + Math.cos(ang) * r, py + Math.sin(ang) * r, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      void o;
    }

    // the part under a screen point: the topmost picture whose box holds it (hidden ones are not picked); the part
    // `prefer` (the selected one) wins when its own box holds the point, so a part under another one can be dragged
    function pick(sx, sy, prefer) {
      if (!s.hitMats) {
        return null;
      }
      const [wx, wy] = toWorld(sx, sy);
      const holds = (p) => {
        if (p.type === 'group' || !s.hitVis[p.id] || s.hitEff[p.id] <= 0) {
          return false;
        }
        const inv = C.invert(s.hitMats[p.id]);
        if (!inv) {
          return false;
        }
        const q = C.apply(inv, wx, wy);
        const sz = sizeOf(p);
        const x0 = -p.anchor[0] * sz.w;
        const y0 = -p.anchor[1] * sz.h;
        return q[0] >= x0 && q[0] <= x0 + sz.w && q[1] >= y0 && q[1] <= y0 + sz.h;
      };
      const pref = prefer ? C.partOf(s.model, prefer) : null;
      if (pref && holds(pref)) {
        return pref.id;
      }
      const flat = C.flatTree(s.model);
      for (let i = flat.length - 1; i >= 0; i--) {
        if (holds(flat[i].part)) {
          return flat[i].part.id;
        }
      }
      return null;
    }
    // ---- pointer
    const pointer = (e) => {
      const rc = canvas.getBoundingClientRect();
      return [e.clientX - rc.left, e.clientY - rc.top];
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (!s) {
        return;
      }
      canvas.focus();
      const [sx, sy] = pointer(e);
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        // (a synthetic event has no pointer to capture)
      }
      if (e.button === 1 || s.space || (e.button === 0 && !selPart() && pick(sx, sy) === null)) {
        s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy, moved: false, blank: e.button === 0 && !s.space };
        return;
      }
      if (e.button !== 0) {
        return;
      }
      stopPlay();
      const cur = selPart();
      const hit = pick(sx, sy, cur ? cur.id : null);
      let p = cur;
      // a click on another picture selects it (the tool then works on it at once); a click on the selected part's own box drags it
      if (hit !== null && (!cur || hit !== cur.id) && !(cur && cur.type === 'group' && C.isInside(s.model, hit, cur.id))) {
        select(hit);
        p = selPart();
      } else if (hit === null && cur) {
        s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy, moved: false, blank: true };
        return;
      }
      if (!p) {
        return;
      }
      beginEdit(p, sx, sy);
    });

    // starts the drag of the tool on part p
    function beginEdit(p, sx, sy) {
      const pose = curPose();
      const mats = C.worldMatrices(s.model, pose);
      const parentM = p.parent === null ? C.IDENTITY : mats[p.parent];
      const inv = C.invert(parentM);
      const [wx, wy] = toWorld(sx, sy);
      const o = pose[p.id];
      if (s.tool === 'pivot') {
        if (s.mode !== 'setup' || p.type === 'group') {
          notice(p.type === 'group' ? '묶음에는 기준점이 없습니다(묶음의 (0, 0)이 기준점입니다).' : '기준점은 배치에서만 바꿉니다.', true);
          return;
        }
        const invSelf = C.invert(mats[p.id]);
        const q = invSelf ? C.apply(invSelf, wx, wy) : [0, 0];
        const sz = sizeOf(p);
        if (sz.w > 0 && sz.h > 0) {
          const ax = round(p.anchor[0] + q[0] / sz.w, 0.05);
          const ay = round(p.anchor[1] + q[1] / sz.h, 0.05);
          setAnchorKeep(p, clamp(ax, -4, 5), clamp(ay, -4, 5));
          afterEdit();
        }
        return;
      }
      const pivot = [mats[p.id][4], mats[p.id][5]];
      s.drag = {
        kind: 'edit', tool: s.tool, id: p.id, inv, o: { x: o.x, y: o.y, rot: o.rot, scaleX: o.scaleX, scaleY: o.scaleY },
        w0: [wx, wy], pivot, a0: Math.atan2(wy - pivot[1], wx - pivot[0]), d0: Math.max(4, Math.hypot(wx - pivot[0], wy - pivot[1])),
        flip: Math.sign(parentM[0] * parentM[3] - parentM[1] * parentM[2]) || 1, changed: false,
      };
    }

    canvas.addEventListener('pointermove', (e) => {
      if (!s) {
        return;
      }
      const [sx, sy] = pointer(e);
      const [wx, wy] = toWorld(sx, sy);
      F.pos.textContent = `x ${Math.round(wx * 10) / 10}  y ${Math.round(wy * 10) / 10}  · ${Math.round(s.zoom * 100)}%`;
      const d = s.drag;
      if (!d) {
        return;
      }
      if (d.kind === 'pan') {
        if (Math.abs(sx - d.sx) + Math.abs(sy - d.sy) > 3) {
          d.moved = true;
        }
        s.ox = d.ox + (sx - d.sx);
        s.oy = d.oy + (sy - d.sy);
        invalidate();
        return;
      }
      if (d.kind !== 'edit') {
        return;
      }
      const p = C.partOf(s.model, d.id);
      const snap = s.snap;
      if (d.tool === 'move') {
        if (!d.inv) {
          return;
        }
        const a = C.apply(d.inv, d.w0[0], d.w0[1]);
        const b = C.apply(d.inv, wx, wy);
        let nx = d.o.x + (b[0] - a[0]);
        let ny = d.o.y + (b[1] - a[1]);
        if (snap) {
          nx = Math.round(nx);
          ny = Math.round(ny);
        } else {
          nx = Math.round(nx * 100) / 100;
          ny = Math.round(ny * 100) / 100;
        }
        const ok = setProp(p.id, 'x', nx) && setProp(p.id, 'y', ny);
        d.changed = d.changed || ok;
      } else if (d.tool === 'rotate') {
        let delta = ((Math.atan2(wy - d.pivot[1], wx - d.pivot[0]) - d.a0) * 180) / Math.PI;
        delta = ((delta + 540) % 360) - 180;          // the short way from where the drag started
        let r = d.o.rot + d.flip * delta;
        if (e.shiftKey) {
          r = round(r, 15);
        } else if (snap) {
          r = Math.round(r);
        } else {
          r = Math.round(r * 10) / 10;
        }
        d.changed = setProp(p.id, 'rot', r) || d.changed;
      } else if (d.tool === 'scale') {
        const k = Math.hypot(wx - d.pivot[0], wy - d.pivot[1]) / d.d0;
        const fx = (v) => Math.round(v * 20) / 20;
        let ok = true;
        if (!e.altKey) {
          ok = setProp(p.id, 'scaleX', fx(d.o.scaleX * k)) && ok;
        }
        if (!e.shiftKey) {
          ok = setProp(p.id, 'scaleY', fx(d.o.scaleY * k)) && ok;
        }
        d.changed = d.changed || ok;
      }
      syncPanel();
      syncTime();
      invalidate();
    });

    canvas.addEventListener('pointerup', () => {
      if (!s || !s.drag) {
        return;
      }
      const d = s.drag;
      s.drag = null;
      if (d.kind === 'pan' && d.blank && !d.moved && s.sel) {
        s.sel = null;
        renderTree();
        syncPanel();
        syncTime();
        invalidate();
      } else if (d.kind === 'edit' && d.changed) {
        afterEdit();
      }
    });

    canvas.addEventListener('wheel', (e) => {
      if (!s) {
        return;
      }
      e.preventDefault();
      const [sx, sy] = pointer(e);
      const [wx, wy] = toWorld(sx, sy);
      const z = clamp(s.zoom * (e.deltaY < 0 ? 1.25 : 0.8), 0.5, 32);
      s.zoom = z;
      s.ox = sx - wx * z;
      s.oy = sy - wy * z;
      invalidate();
    }, { passive: false });

    // ---- keyboard (the canvas and the timeline)
    function onKey(e) {
      if (!s || e.isComposing) {
        return;
      }
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
        return;
      }
      if (ctrl && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        redo();
        return;
      }
      if (ctrl || e.altKey) {
        return;
      }
      const k = e.key;
      if (k === ' ') {
        e.preventDefault();
        if (e.target === canvas && s.drag === null) {
          s.space = true;
        }
        togglePlay();
      } else if (k === 'ArrowLeft') {
        e.preventDefault();
        gotoFrame(s.frame - 1);
      } else if (k === 'ArrowRight') {
        e.preventDefault();
        gotoFrame(s.frame + 1);
      } else if (k === 'Home') {
        e.preventDefault();
        gotoFrame(0);
      } else if (k === 'End') {
        e.preventDefault();
        gotoFrame(maxFrame());
      } else if (k === 'Delete' || k === 'Backspace') {
        e.preventDefault();
        if (e.target === tcanvas) {
          deleteKeys();                // (the timeline: the selected keys)
        } else {
          deleteSel();                 // (the stage: the selected part)
        }
      } else if (k === 'v' || k === 'V') {
        setTool('move');
      } else if (k === 'r' || k === 'R') {
        setTool('rotate');
      } else if (k === 's' || k === 'S') {
        setTool('scale');
      } else if (k === 'p' || k === 'P') {
        setTool('pivot');
      } else if (k === 'k' || k === 'K') {
        keyAll(e.shiftKey);
      } else if (k === 'f' || k === 'F') {
        fit();
        invalidate();
      } else if (k === 'Escape') {
        s.sel = null;
        s.ksel = [];
        renderTree();
        afterNav();
      }
    }
    canvas.addEventListener('keydown', onKey);
    tcanvas.addEventListener('keydown', onKey);
    canvas.addEventListener('keyup', (e) => {
      if (e.key === ' ' && s) {
        s.space = false;
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (s && !box.hidden) {
          resize();
          invalidate();
          drawTime();
        }
      }).observe(box);
    }

    // ------------------------------------------------------------ export and preview

    async function doExport() {
      if (!s) {
        return;
      }
      await flush();
      if (!s.name) {
        notice('이 파일 이름(ani-<이름>.json)에서 모듈 이름을 알 수 없습니다.', true);
        return;
      }
      const ok = await writeSf(s, true);
      if (ok) {
        notice(`내보냈습니다: ${s.name}.sf`);
        host.notify(`복합개체 편집기: ${joinPath(s.dir, `${s.name}.sf`)} 를 썼습니다. 게임에서는 import ani.${s.name}.${s.name}\n`, 'info');
      }
    }

    async function copyCode() {
      if (!s) {
        return;
      }
      const ex = C.exportSf(s.model, s.name || 'ani');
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
      if (!s.name) {
        notice('이 파일 이름에서 모듈 이름을 알 수 없습니다.', true);
        return;
      }
      const files = C.previewFiles(s.model, s.name);
      if (files.error) {
        notice(files.error, true);
        return;
      }
      const r = await host.preview(s.dir, files, s.name);
      if (r && r.error) {
        notice(r.error, true);
        host.notify(`${r.error}\n`, 'stderr');
      } else {
        notice('pixel 창에서 돌립니다. 클릭: 다음 클립, Esc: 끝');
      }
    }

    // ------------------------------------------------------------ for the page and for the checks

    function state() {
      if (!s) {
        return null;
      }
      return {
        path: s.path, dir: s.dir, name: s.name, model: JSON.parse(JSON.stringify(s.model)), mode: s.mode, tool: s.tool, clip: s.clip, frame: s.frame,
        sel: s.sel, ksel: s.ksel.slice(), undo: s.undo.length, redo: s.redo.length, zoom: s.zoom, dirty: s.dirty, saved: s.saved, problem: s.problem,
        playing: s.playing, exported: s.exported, canvas: { w: cw(), h: ch() },
        screen: (wx, wy) => toScreen(wx, wy),
        timeX: (f) => frameX(f),
        rows: (s.trows || []).map((r) => Object.assign({}, r)),
        msg: F.msg.textContent,
      };
    }

    // the page calls this to put files (a dropped PNG...) in; and the checks call these to drive the editor
    const api = {
      session, reload, show, flush, discard, setMoving, repath, saveSession: saveNow, state, doExport, preview, undo, redo, fit: () => { fit(); invalidate(); }, invalidate,
      addAssetFiles, syncAssets: (sess) => syncAssets(sess || s, true), setMode, select, gotoFrame, togglePlay, keyAll,
      canvas: () => canvas, timeCanvas: () => tcanvas, drawTime,
      setProp: (id, prop, v) => {
        const ok = setProp(id, prop, v);
        if (ok) {
          afterEdit();
        }
        return ok;
      },
      addGroup, addClip: async (name) => {
        const r = C.addClip(s.model, name, s.model.fps, true);
        if (r.error) {
          return r;
        }
        s.clip = name;
        s.frame = 0;
        setMode('anim', true);
        afterEdit();
        return r;
      },
      deleteSel, deleteKeys,
    };
    return api;
  }

  root.SofiaCompEditor = { create };
})(window);
