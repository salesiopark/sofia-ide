// The dot editor of the IDE: what a click on a `name.png` opens (a tab, like the sound and the shape tabs). The picture is
// drawn point by point on a canvas (pencil, eraser, fill, colour picker, line, rectangle, ellipse, mirror, grid, onion
// skin), the frames of a sprite sheet are in a strip under it, the animations and their preview in the side panel. The PNG
// is the file: the frame size, the number of frames and the animations are kept in its own tEXt chunk (key "sofia-dot"), so
// a sheet that was saved here opens the same way next time. Ctrl+S writes the PNG (nothing is written before); a draft is
// kept aside (outside the project) a moment after each change, for the case the IDE ends before saving. Export writes the
// Sofia module `name.sf` beside the PNG. The rules are in dot-core.js (SofiaDotCore), the design in
// 도트편집기-IDE이식-계획.md, the animation dialog is dot-anim.js.
//
// The page makes one editor (SofiaDotEditor.create(host)) and gives it a session per tab: the picture of the file with its
// undo history and its view. The tool, the colours and the other settings are the editor's, the same in every tab.
//
// host: { container, save(file, w, h, rgba, meta), draftSave(file, w, h, rgba, meta), draftOpen(file), draftClear(file),
//         writeText(file, text), readText(file), copy(text), refreshTree(), confirm(text), notify(text, kind),
//         dialog({title, body, width, actions, onClose}), changed(), showImage(file) }
'use strict';

(function (root) {
  const D = root.SofiaDotCore;
  const A = root.SofiaDotAnim;
  const ZOOMS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48];
  const CHECK1 = A.CHECK1;
  const CHECK2 = A.CHECK2;
  const PREVIEW_BACKS = ['#0d0f18', '#808597', '#f2f2f2'];
  const GUIDE = '#ff5ad1';
  const ONION = 0.32;
  const DRAFT_DELAY = 2500;
  const MIRROR_NAMES = ['꺼짐', '좌우', '상하', '네 방향'];
  const TOOLS = [
    ['pencil', '✎', '연필 (B)', 'b'],
    ['eraser', '⌫', '지우개 (E)', 'e'],
    ['fill', '▧', '채우기 (F)', 'f'],
    ['picker', '💧', '색 집기 (I · Alt+클릭)', 'i'],
    ['line', '╱', '선 (L · Shift: 곧게)', 'l'],
    ['rect', '▭', '사각형 (R · Shift: 정사각형)', 'r'],
    ['ellipse', '◯', '타원 (O · Shift: 원)', 'o'],
  ];

  const el = A.el || ((tag, props, ...kids) => {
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
  });
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const baseName = (p) => p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1);
  const dirOf = (p) => p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')));
  const u8 = (a) => (a instanceof Uint8Array ? a : new Uint8Array(a));

  // The number of different colours of the opaque points (counting stops at `limit`): a photograph has thousands, the
  // pictures this editor is made for tens.
  function distinctColors(rgba, limit) {
    const seen = new Set();
    for (let o = 0; o + 3 < rgba.length; o += 4) {
      if (rgba[o + 3] >= 128) {
        seen.add((rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]);
        if (seen.size > limit) {
          break;
        }
      }
    }
    return seen.size;
  }

  // whether a click on a PNG should open it here: one the editor saved, a small picture, or a sheet that can be cut into
  // frames and has few colours. Others (backgrounds, photographs) stay a picture to look at (with a button to edit).
  function canOpen(img) {
    if (img.meta && D.parseMeta(img.meta, img.w, img.h)) {
      return true;
    }
    if (img.w <= D.MAX_SIZE && img.h <= D.MAX_SIZE) {
      return true;
    }
    const g = D.guessFrame(img.w, img.h);
    if (!g || D.sheetProblem(img.w, img.h, g.w, g.h) !== null) {
      return false;
    }
    return distinctColors(img.rgba, 512) <= 512;
  }

  function create(host) {
    const box = host.container;
    box.textContent = '';
    const F = {};                                   // the controls by name
    const O = {                                     // the editor's settings (the same in every tab)
      tool: 'pencil', color: '#ffffff', rcolor: null, edit: 'L', recent: [], mirror: 0, filled: false, all: false,
      grid: true, onion: false, bg: 0,
    };
    let s = null;                                   // the session shown
    let raf = 0;
    let playRaf = 0;
    let noticeTimer = 0;
    let checkerPattern = null;
    let checkerSize = 0;
    let lastShadeKey = null;
    let lastRecentKey = '';
    let lastZoomText = '';

    // ------------------------------------------------------------ the page

    const mk = (text, title, on, cls = '') => {
      const b = el('button', { class: `tb-btn ${cls}`.trim(), text, title, type: 'button' });
      b.addEventListener('click', () => on(b));
      return b;
    };

    const bar = el('div', { id: 'dot-bar' });
    F.tools = {};
    for (const [id, label, title] of TOOLS) {
      F.tools[id] = mk(label, title, () => setTool(id), 'dot-tool');
      bar.append(F.tools[id]);
    }
    bar.append(el('span', { class: 'tb-sep' }));
    F.undo = mk('↶', '실행 취소 (Ctrl+Z)', () => undo());
    F.redo = mk('↷', '다시 실행 (Ctrl+Y)', () => redo());
    bar.append(F.undo, F.redo, el('span', { class: 'tb-sep' }));
    F.mirror = mk('거울 꺼짐', '거울 (M): 꺼짐 → 좌우 → 상하 → 네 방향', () => cycleMirror());
    F.filled = mk('속 빈', '사각형·타원: 속 빈 / 속 찬 (T)', () => toggle('filled'));
    F.grid = mk('격자', '격자 보이기 (G)', () => toggle('grid'));
    F.onion = mk('양파', '앞뒤 프레임을 흐리게 겹쳐 보이기 (K)', () => toggle('onion'));
    bar.append(F.mirror, F.filled, F.grid, F.onion, el('span', { class: 'tb-sep' }));
    F.zoomOut = mk('−', '축소 (-)', () => zoomStep(-1));
    F.zoomIn = mk('+', '확대 (+)', () => zoomStep(1));
    F.fit = mk('맞춤', '창에 맞추기 (0)', () => { fit(); invalidate(); });
    F.zoomText = el('span', { class: 'dot-zoom' });
    bar.append(F.zoomOut, F.zoomIn, F.fit, F.zoomText, el('span', { class: 'tb-sep' }));
    F.flipX = mk('↔', '좌우로 뒤집기', () => edit((all) => s.pic.flipX(all)));
    F.flipY = mk('↕', '상하로 뒤집기', () => edit((all) => s.pic.flipY(all)));
    F.turn = mk('⟳', '90° 돌리기 (모든 프레임)', () => edit(() => s.pic.turn()));
    F.clear = mk('비우기', '그림을 지운다 (Delete)', () => edit((all) => s.pic.clearAll(all)));
    F.resize = mk('크기…', '그림 크기 바꾸기 (왼쪽 위를 기준으로 자르거나 늘린다)', () => resizeDialog());
    F.all = mk('모든 프레임', '뒤집기·밀기·비우기를 모든 프레임에 (A)', () => toggle('all'));
    bar.append(F.flipX, F.flipY, F.turn, F.clear, F.resize, F.all, el('span', { class: 'dot-gap' }));
    F.title = el('span', { id: 'dot-title' });
    F.save = mk('저장', '저장 (Ctrl+S): PNG 파일에 쓴다', () => saveSession(s), 'tb-tool');
    F.saveAs = mk('이름 저장', '원하는 이름으로 새 PNG 파일을 저장한다', () => saveAsDialog(s));
    F.saveAs.hidden = true;
    F.export = mk('.sf 내보내기', '.sf 모듈을 PNG 옆에 만든다 (Ctrl+E)', () => doExport());
    F.copyCode = mk('코드 복사', '.sf 모듈의 글을 클립보드에 복사', () => copyCode());
    bar.append(F.title, F.save, F.saveAs, F.export, F.copyCode);

    F.notice = el('div', { id: 'dot-notice', hidden: true });
    const stage = el('div', { id: 'dot-stage' });
    const canvas = el('canvas', { id: 'dot-canvas', tabIndex: 0 });
    stage.append(canvas);
    const ctx = canvas.getContext('2d');
    F.ask = el('div', { id: 'dot-ask', hidden: true });
    stage.append(F.ask);

    const side = el('div', { id: 'dot-side' });
    F.strip = el('div', { id: 'dot-strip' });
    const foot = el('div', { id: 'dot-foot' });
    F.pos = el('span', { id: 'dot-pos' });
    F.info = el('span', { id: 'dot-info' });
    F.msg = el('span', { id: 'dot-msg' });
    F.saved = el('span', { id: 'dot-saved' });
    foot.append(F.pos, F.info, F.msg, F.saved);
    box.append(bar, F.notice, el('div', { id: 'dot-main' }, stage, side), F.strip, foot);

    // Lock editing chrome while AI draws, but leave the stage active so zoom and pan stay usable.
    function syncDrawing() {
      F.drawing?.remove();
      F.drawing = s?.drawing?.bar;
      for (const part of [bar, side, F.strip]) part.inert = !!F.drawing;
      canvas.classList.toggle('ai-drawing', !!F.drawing);
      if (F.drawing) bar.after(F.drawing);
    }

    // ---- the side panel
    const section = (title) => {
      const d = el('div', { class: 'dot-sec' }, el('div', { class: 'dot-sec-title', text: title }));
      side.append(d);
      return d;
    };

    const secColor = section('색');
    const swatches = el('div', { class: 'dot-swatches' });
    F.swL = el('button', { class: 'dot-sw big', type: 'button', title: '왼쪽 단추 색 (고르면 아래에서 고친다)' });
    F.swR = el('button', { class: 'dot-sw big', type: 'button', title: '오른쪽 단추 색 (처음엔 투명 = 지우개)' });
    F.swL.addEventListener('click', () => { O.edit = 'L'; syncColors(); });
    F.swR.addEventListener('click', () => { O.edit = 'R'; syncColors(); });
    const swap = mk('⇄', '두 색 바꾸기', () => {
      [O.color, O.rcolor] = [O.rcolor, O.color];
      syncColors();
    });
    const transparent = mk('투명', '고르는 색을 투명으로', () => setColor(O.edit, null));
    F.hex = el('input', { type: 'text', class: 'dot-hex', maxLength: 7, title: '#rrggbb (비우면 투명)', spellcheck: false });
    F.hex.addEventListener('change', () => {
      const v = F.hex.value.trim();
      if (v === '' || v === '투명') {
        setColor(O.edit, null);
      } else if (D.isColor(v.startsWith('#') ? v : `#${v}`)) {
        setColor(O.edit, (v.startsWith('#') ? v : `#${v}`).toLowerCase());
      } else {
        syncColors();
      }
    });
    swatches.append(F.swL, F.swR, swap, transparent, F.hex);
    secColor.append(swatches);
    F.rgb = [];
    for (const [i, name] of ['R', 'G', 'B'].entries()) {
      const r = el('input', { type: 'range', min: '0', max: '255', step: '1', class: 'dot-range' });
      const n = el('span', { class: 'dot-rgbn' });
      r.addEventListener('input', () => {
        const cur = activeColor();
        const v = cur === null ? [0, 0, 0] : D.parseHex(cur);
        v[i] = Number(r.value);
        setColor(O.edit, D.hexOf(v[0], v[1], v[2]));
      });
      F.rgb.push({ r, n });
      secColor.append(el('div', { class: 'dot-rgbrow' }, el('label', { text: name }), r, n));
    }
    secColor.append(el('div', { class: 'dot-mini', text: '모아 둔 색' }));
    F.palette = el('div', { class: 'dot-pal' });
    for (const c of D.PALETTE) {
      F.palette.append(swatchOf(c));
    }
    secColor.append(F.palette);
    secColor.append(el('div', { class: 'dot-mini', text: '방금 쓴 색' }));
    F.recent = el('div', { class: 'dot-pal recent' });
    secColor.append(F.recent);
    secColor.append(el('div', { class: 'dot-mini', text: '밝고 어두운 정도' }));
    F.shades = el('div', { class: 'dot-pal shades' });
    secColor.append(F.shades);

    const secAnim = section('애니메이션');
    F.anims = el('div', { class: 'dot-anims' });
    F.newAnim = mk('＋ 새 애니메이션', '프레임의 차례와 시간을 정한다', () => animDialog(null));
    F.animHint = el('div', { class: 'dot-mini' });
    secAnim.append(F.anims, F.newAnim, F.animHint);

    const secPrev = section('미리 보기');
    F.pvBox = el('div', { class: 'dot-pv' });
    F.pv = el('canvas', { class: 'dot-pix' });
    F.pvBox.append(F.pv);
    F.play = mk('▶', '재생 / 멈춤 (P): 고른 애니메이션, 없으면 모든 프레임을 0.1초씩', () => togglePlay());
    F.bg = mk('배경', '미리 보기 배경 바꾸기', () => {
      O.bg = (O.bg + 1) % PREVIEW_BACKS.length;
      F.pvBox.style.background = PREVIEW_BACKS[O.bg];
    });
    F.pvBox.style.background = PREVIEW_BACKS[0];
    F.pvText = el('span', { class: 'dot-mini' });
    secPrev.append(F.pvBox, el('div', { class: 'dot-pvbar' }, F.play, F.bg, F.pvText));

    // ------------------------------------------------------------ colours

    function swatchOf(c) {
      const b = el('button', { class: 'dot-sw', type: 'button', title: c });
      b.style.background = c;
      b.dataset.color = c;
      return b;
    }

    const activeColor = () => (O.edit === 'L' ? O.color : O.rcolor);

    function paintSwatch(b, c) {
      b.style.background = c === null ? '' : c;
      b.classList.toggle('none', c === null);
      b.title = c === null ? '투명' : c;
    }

    function fillPalette(parent, colors) {
      parent.textContent = '';
      for (const c of colors) {
        parent.append(swatchOf(c));
      }
    }

    // the click on a colour in a palette: left button → the left colour, right button → the right one
    for (const p of [F.palette, F.recent, F.shades]) {
      p.addEventListener('click', (e) => {
        const b = e.target.closest('.dot-sw');
        if (b && b.dataset.color) {
          setColor('L', b.dataset.color);
        }
      });
      p.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const b = e.target.closest('.dot-sw');
        if (b && b.dataset.color) {
          setColor('R', b.dataset.color);
        }
      });
    }

    function setColor(which, c) {
      if (which === 'L') {
        O.color = c;
      } else {
        O.rcolor = c;
      }
      syncColors();
    }

    function syncColors() {
      paintSwatch(F.swL, O.color);
      paintSwatch(F.swR, O.rcolor);
      F.swL.classList.toggle('on', O.edit === 'L');
      F.swR.classList.toggle('on', O.edit === 'R');
      const c = activeColor();
      if (document.activeElement !== F.hex) {
        F.hex.value = c === null ? '' : c;
      }
      F.hex.placeholder = '투명';
      const v = c === null ? [0, 0, 0] : D.parseHex(c);
      F.rgb.forEach((x, i) => {
        x.r.value = String(v[i]);
        x.n.textContent = String(v[i]);
        x.r.disabled = false;
      });
      const recentKey = O.recent.join(',');
      if (recentKey !== lastRecentKey) {
        lastRecentKey = recentKey;
        fillPalette(F.recent, O.recent);
      }
      const shadeKey = c === null ? '' : c;
      if (shadeKey !== lastShadeKey) {
        lastShadeKey = shadeKey;
        fillPalette(F.shades, c === null ? [] : D.shadesOf(c));
      }
      for (const b of F.palette.children) {
        b.classList.toggle('on', b.dataset.color === O.color);
      }
    }

    function addRecent(c) {
      if (c === null) {
        return;
      }
      O.recent = [c, ...O.recent.filter((x) => x !== c)].slice(0, 7);
      lastRecentKey = O.recent.join(',');
      fillPalette(F.recent, O.recent);
    }

    // ------------------------------------------------------------ the session

    // a session for a tab. img: { w, h, rgba, meta (the text of the tEXt chunk or null) } of the file. opts.draftAt: when a
    // draft of unsaved work was left (a Date number)
    function session(file, img, opts = {}) {
      const sess = {
        path: file, name: D.moduleNameOf(baseName(file)), pic: new D.Picture(16, 16), zoom: 8, ox: 0, oy: 0, fitted: false,
        drag: null, hover: null, space: false, pending: null, lossy: 0, lossyAsked: false, notice: null,
        play: { on: false, anim: -1, t0: 0, hold: null }, selAnim: -1, wasDirty: false, draftTimer: 0, draftAt: 0,
        draftChanges: -1, writing: false, mtime: opts.mtime || 0, lw: 0, lh: 0, stale: new Set(), thumbs: [],
        needsConvert: false, moving: false,
      };
      sess.draftAt = opts.draftAt || 0;
      hook(sess);
      load(sess, img);
      if (opts.draftAt) {
        setNotice(sess, {
          text: `저장하지 않고 닫은 작업이 남아 있습니다(${new Date(opts.draftAt).toLocaleString()}).`, kind: 'warn',
          actions: [{ label: '복구', run: () => recoverDraft(sess) }, { label: '버리기', run: () => dropDraft(sess) }],
        });
      }
      return sess;
    }

    // the picture's callbacks → the page
    function hook(sess) {
      const pic = sess.pic;
      const live = () => s === sess;
      pic.onDot = () => {
        sess.stale.add(pic.cur);
        touched(sess);
      };
      pic.onFrame = (k) => {
        sess.stale.add(k);
        touched(sess);
      };
      pic.onSelect = () => {
        sess.play.hold = null;
        if (live()) {
          syncStrip();
          invalidate();
        }
        touched(sess);
      };
      pic.onReshape = () => {
        sess.play.hold = null;
        sess.stale.clear();
        if (sess.lw !== pic.w || sess.lh !== pic.h) {
          sess.fitted = false;
        }
        if (live()) {
          buildStrip();
          if (!sess.fitted) {
            resize();
            fit();
          }
          invalidate();
        }
        touched(sess);
      };
      pic.onAnims = () => {
        if (sess.selAnim >= pic.anims.length) {
          sess.selAnim = -1;
        }
        if (sess.play.anim >= pic.anims.length) {
          stopPlay(sess);
        }
        if (live()) {
          buildAnims();
        }
        touched(sess);
      };
    }

    // The file's points into the picture: one PNG of the editor (frames and animations from its chunk), a small one, or a
    // sheet whose frame size is asked first.
    function load(sess, img) {
      const meta = img.meta ? D.parseMeta(img.meta, img.w, img.h) : null;
      sess.pending = null;
      sess.needsConvert = false;
      if (meta) {
        applyFrames(sess, img, { fw: meta.fw, fh: meta.fh, n: meta.n }, meta.anims);
        return;
      }
      const g = D.guessFrame(img.w, img.h);
      if (img.w <= D.MAX_SIZE && img.h <= D.MAX_SIZE && !g) {
        applyFrames(sess, img, {}, []);
        return;
      }
      sess.pending = { img, fw: g ? g.w : Math.min(img.w, D.MAX_SIZE), fh: g ? g.h : Math.min(img.h, D.MAX_SIZE) };
      sess.pic.load(1, 1, [[null]], sess.name, [], 0);
      sess.pic.markSaved();
    }

    function applyFrames(sess, img, cut, anims) {
      const r = D.framesFromRgba(img, cut);
      sess.pending = null;
      sess.pic.load(r.w, r.h, r.frames, sess.name, anims, r.columns);
      sess.pic.markSaved();
      sess.lw = r.w;
      sess.lh = r.h;
      sess.lossy = r.partial;
      sess.lossyAsked = false;
      sess.selAnim = -1;
      sess.fitted = false;
      sess.wasDirty = false;
      // BUG-15: track interlaced / >2048px PNG conversion requirement independently of partial alpha
      const needsConvert = img.interlace === 1 || img.w > D.SHEET_MAX || img.h > D.SHEET_MAX;
      sess.needsConvert = needsConvert;
      const convWhy = img.interlace === 1 ? '인터레이스 PNG' : `${img.w} × ${img.h} 크기(${D.SHEET_MAX}점 초과)`;
      if (r.partial > 0 && needsConvert) {
        setNotice(sess, {
          text: `이 PNG는 ${convWhy}이고 반투명한 점이 ${r.partial}개 있습니다. Ctrl+S로 저장하면 일반 형식으로 변환되며, 알파 128 이상은 불투명, 그 아래는 투명이 됩니다.`,
          kind: 'warn',
        });
      } else if (r.partial > 0) {
        setNotice(sess, {
          text: `이 PNG에는 반투명한 점이 ${r.partial}개 있습니다. 이 편집기는 투명 / 불투명만 다루므로 저장하면 알파 128 이상은 불투명, 그 아래는 투명이 됩니다.`,
          kind: 'warn',
        });
      } else if (needsConvert) {
        setNotice(sess, {
          text: `이 PNG는 ${convWhy}이라 게임(pixel.Image)에서 직접 읽을 수 없습니다. Ctrl+S로 저장하면 일반 형식으로 변환됩니다.`,
          kind: 'warn',
        });
      } else if (sess.notice && sess.notice.kind !== 'warn') {
        setNotice(sess, null);
      }
      if (s === sess) {
        showSession();
      }
    }

    // the file changed on the disk (or a draft is taken): the picture is read again, the history goes
    function reload(sess, img, mtime) {
      if (mtime) {
        sess.mtime = mtime;
      }
      sess.notice = null;
      stopPlay(sess);
      load(sess, img);
      if (s === sess) {
        showSession();
      }
      touched(sess);
    }

    async function recoverDraft(sess) {
      const img = await host.draftOpen(sess.path);
      if (!img || img.error) {
        say(`되살릴 작업을 읽지 못했습니다${img && img.error ? `: ${img.error}` : ''}`, true);
        setNotice(sess, null);
        return;
      }
      setNotice(sess, null);
      sess.draftAt = 0;
      load(sess, img);
      sess.pic.markDirty();
      if (s === sess) {
        showSession();
      }
      touched(sess);
      say('저장하지 않은 작업을 되살렸습니다. Ctrl+S로 저장합니다.');
    }

    function dropDraft(sess) {
      sess.draftAt = 0;
      host.draftClear(sess.path);
      setNotice(sess, null);
    }

    function show(sess) {
      if (s && s !== sess) {
        s.space = false;
        if (s.drag && s.drag.kind === 'stroke' && s.pic.isRecording()) {
          s.pic.commit();
        }
        s.drag = null;
        stopPlay(s);
      }
      s = sess;
      syncDrawing();
      if (!s) {
        cancelAnimationFrame(playRaf);
        playRaf = 0;
        return;
      }
      s.space = false;
      showSession();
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
        if (!s.pending) {
          canvas.focus({ preventScroll: true });
        }
      });
    }

    function showSession() {
      F.title.textContent = baseName(s.path);
      syncTools();
      syncColors();
      buildStrip();
      buildAnims();
      showNotice();
      buildAsk();
      syncSaved();
      invalidate();
    }

    // ------------------------------------------------------------ tabs' state

    const isDirty = (sess) => !!sess && !sess.pending && sess.pic.isDirty();

    // every change: the tab's mark, the draft. (Looked at after the operation is done: the undo record of a stroke comes
    // with its commit, after the callbacks of its points.)
    function touched(sess) {
      if (!sess.settling) {
        sess.settling = true;
        queueMicrotask(() => {
          sess.settling = false;
          settle(sess);
        });
      }
    }

    function settle(sess) {
      if (sess.closed) {
        return;
      }
      const d = isDirty(sess);
      if (d !== sess.wasDirty) {
        sess.wasDirty = d;
        host.changed();
      }
      if (s === sess) {
        syncSaved();
      }
      if (d) {
        if (!sess.moving && !sess.draftTimer) {
          sess.draftTimer = setTimeout(() => writeDraft(sess), DRAFT_DELAY);
        }
      } else if (sess.draftChanges !== -1) {
        sess.draftChanges = -1;
        clearTimeout(sess.draftTimer);
        sess.draftTimer = 0;
        if (!sess.moving) {
          host.draftClear(sess.path);
        }
      }
    }

    function writeDraft(sess) {
      sess.draftTimer = 0;
      if (sess.closed || sess.moving) {
        return;
      }
      if (!isDirty(sess) || sess.pic.isRecording()) {
        if (isDirty(sess)) {
          sess.draftTimer = setTimeout(() => writeDraft(sess), DRAFT_DELAY);
        }
        return;
      }
      if (sess.draftChanges === sess.pic.changes) {
        return;
      }
      sess.draftChanges = sess.pic.changes;
      const sh = D.sheetRgba(sess.pic);
      host.draftSave(sess.path, sh.w, sh.h, sh.rgba, D.metaOf(sess.pic));
    }

    function syncSaved() {
      if (!s) {
        return;
      }
      if (s.drawing) {
        F.saved.textContent = 'AI 그리는 중';
        F.saved.className = '';
      } else if (s.pending) {
        F.saved.textContent = '';
        F.saved.className = '';
      } else if (isDirty(s)) {
        F.saved.textContent = '● 저장 안 됨 (Ctrl+S)';
        F.saved.className = 'warn';
      } else if (s.createOnly) {
        F.saved.textContent = '새 그림 (저장 전 · Ctrl+S)';
        F.saved.className = '';
      } else if (s.needsConvert) {
        F.saved.textContent = '● 형식 변환 필요 (Ctrl+S)';
        F.saved.className = 'warn';
      } else {
        F.saved.textContent = '저장됨';
        F.saved.className = '';
      }
      F.saveAs.hidden = !(s.createOnly && !s.drawing && !s.pending);
      F.save.disabled = F.saveAs.disabled = F.export.disabled = F.copyCode.disabled = !!(s.pending || s.drawing);
    }

    // the PNG is written (Ctrl+S). Returns true when it is saved or nothing was to be saved.
    // force: write even when nothing changed (to put the frame size into a PNG that did not have it)
    async function saveSession(sess, force = false) {
      if (sess?.drawing) return false;
      if (!sess || sess.pending) {
        return true;
      }
      if (sess.moving) {
        return false;
      }
      if (sess.writePromise) {
        const prevOk = await sess.writePromise;
        if (!prevOk || (!sess.pic.isDirty() && !sess.needsConvert && !force)) {
          return prevOk;
        }
      }
      const pic = sess.pic;
      const converting = !!sess.needsConvert;
      if (!pic.isDirty() && !converting && !force && !sess.createOnly) {
        say('바뀐 것이 없습니다');
        return true;
      }
      if (sess.lossy > 0 && !sess.lossyAsked) {
        if (!host.confirm(`${baseName(sess.path)}\n\n이 PNG에는 반투명한 점이 ${sess.lossy}개 있었습니다. 저장하면 알파 128 이상은 불투명, 그 아래는 투명이 됩니다(되돌릴 수 없습니다). 저장할까요?`)) {
          return false;
        }
        sess.lossyAsked = true;
      }
      const prevCols = pic.columns;
      const sh = D.sheetRgba(pic);
      const colChanged = prevCols > 0 && sh.cols !== prevCols;
      if (colChanged) {
        pic.columns = sh.cols;
      }
      const savingTok = pic.stateToken();
      sess.writing = true;
      const job = (async () => {
        let r;
        try {
          r = await host.save(sess.path, sh.w, sh.h, sh.rgba, D.metaOf(pic), !!sess.createOnly);
        } finally {
          sess.writing = false;
          sess.writePromise = null;
        }
        if (!r || r.error) {
          if (colChanged) {
            pic.columns = prevCols;
          }
          if (sess.createOnly && r && /EEXIST/i.test(String(r.error)) && typeof host.dialog === 'function' && typeof host.repathTab === 'function') {
            say('같은 이름의 파일이 이미 있습니다. 다른 이름을 지정해 주세요.', true);
            return saveAsDialog(sess, `${baseName(sess.path)} 파일이 이미 있습니다. 다른 이름으로 저장해 주세요.`);
          }
          say(`저장하지 못했습니다${r && r.error ? `: ${r.error}` : ''}`, true);
          host.notify(`저장하지 못했습니다: ${sess.path}: ${r ? r.error : '알 수 없는 오류'}`, 'stderr');
          return false;
        }
        if (sess.createOnly) {
          sess.createOnly = false;
          host.refreshTree();
        }
        if (r.mtime) {
          sess.mtime = r.mtime;
        }
        // BUG-04, N1 & BUG-15: mark the exact state token written to disk as saved, clear noted and conversion flags
        pic.markSavedAt(savingTok);
        sess.noted = false;
        sess.needsConvert = false;
        const clean = !pic.isDirty();
        if (clean) {
          sess.draftAt = 0;
          clearTimeout(sess.draftTimer);
          sess.draftTimer = 0;
          sess.draftChanges = -1;
          host.draftClear(sess.path);
        } else {
          // an edit or undo happened while the file was being written: keep unsaved and reschedule draft
          touched(sess);
        }
        sess.lossy = 0;
        if (clean && !sess.needsConvert && sess.notice && sess.notice.kind === 'warn') {
          setNotice(sess, null);
        }
        sess.wasDirty = isDirty(sess);
        host.changed();
        if (s === sess) {
          syncSaved();
        }
        if (colChanged) {
          host.notify(`${sess.path}: 시트 높이가 ${D.SHEET_MAX}점을 넘어 열 수를 ${prevCols} → ${sh.cols}열로 바꿔 저장했습니다.`, 'info');
        }
        say(`저장했습니다 (${sh.w} × ${sh.h}${pic.count() > 1 ? `, 프레임 ${pic.count()}장` : ''}${colChanged ? `, ${sh.cols}열로 조정` : ''}${converting ? ', 일반 형식으로 변환' : ''})`);
        return true;
      })();
      sess.writePromise = job;
      return job;
    }

    function saveAsDialog(sess, noteText) {
      if (!sess || sess.drawing || sess.pending || typeof host.dialog !== 'function' || typeof host.repathTab !== 'function') {
        return Promise.resolve(false);
      }
      const curBase = baseName(sess.path).replace(/\.png$/i, '');
      const dir = dirOf(sess.path);
      const sep = sess.path.includes('/') && !sess.path.includes('\\') ? '/' : '\\';
      return new Promise((resolve) => {
        const inp = el('input', { type: 'text', value: curBase, spellcheck: false });
        const err = el('div', { class: 'modal-error' });
        const body = el('div', {},
          el('div', { class: 'dot-mini', text: noteText || `저장할 파일 이름(.png는 자동 추가) · 위치: ${dir}` }),
          inp, err);
        let done = false;
        const finish = (ok) => {
          if (!done) {
            done = true;
            resolve(ok);
          }
        };
        const submit = async () => {
          const raw = inp.value.trim().replace(/\.png$/i, '');
          const why = D.nameProblem(raw);
          if (why) {
            err.textContent = `이름: ${why}`;
            inp.focus();
            return;
          }
          const nextPath = `${dir}${sep}${raw}.png`;
          if (host.hasTab && host.hasTab(nextPath, sess)) {
            err.textContent = `${raw}.png 탭이 이미 열려 있습니다.`;
            inp.focus();
            return;
          }
          const prevPath = sess.path;
          host.repathTab(sess, nextPath);
          const ok = await saveSession(sess, true);
          if (!ok) {
            host.repathTab(sess, prevPath);
            err.textContent = `${raw}.png 저장에 실패했습니다(이미 같은 파일이 있는지 확인하세요).`;
            inp.focus();
            return;
          }
          dlg.close();
          finish(true);
        };
        const dlg = host.dialog({
          title: '다른 이름으로 저장',
          body,
          width: 420,
          onClose: () => finish(false),
          actions: [{ label: '취소', onClick: () => dlg.close() }, { label: '저장', primary: true, onClick: submit }],
        });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            submit();
          }
        });
        inp.focus();
        inp.select();
      });
    }

    // what waits to be written to the draft is written now (the tab closes, the window ends)
    function flush(sess) {
      if (sess.draftTimer) {
        clearTimeout(sess.draftTimer);
        sess.draftTimer = 0;
        writeDraft(sess);
      }
    }

    // BUG-16: pause draft/save during moveInTree and rebind path if user edited during move
    function setMoving(sess, on) {
      if (!sess) {
        return;
      }
      sess.moving = !!on;
      if (sess.moving) {
        clearTimeout(sess.draftTimer);
        sess.draftTimer = 0;
      } else if (!sess.closed && isDirty(sess) && !sess.draftTimer) {
        touched(sess);
      }
    }

    function repath(sess, newPath) {
      if (!sess || !newPath) {
        return;
      }
      const oldPath = sess.path;
      clearTimeout(sess.draftTimer);
      sess.draftTimer = 0;
      if (oldPath !== newPath && sess.draftChanges !== -1) {
        host.draftClear(oldPath);
      }
      sess.path = newPath;
      sess.name = D.moduleNameOf(baseName(newPath));
      sess.pic.name = sess.name;
      sess.draftChanges = -1;
      sess.noted = false;
      if (s === sess) {
        F.title.textContent = baseName(newPath);
        syncSaved();
      }
    }

    // the tab is closed for good: the draft goes (the user chose to drop the changes, or there were none)
    function discard(sess) {
      sess.closed = true;
      for (const c of Object.values(cache)) {
        if (c?.pic === sess.pic) c.pic = null;
      }
      clearTimeout(sess.draftTimer);
      sess.draftTimer = 0;
      stopPlay(sess);
      if (sess.draftChanges !== -1 && !sess.draftAt) {
        host.draftClear(sess.path);                 // (a draft nobody chose to recover or drop stays for the next time)
      }
    }

    // ------------------------------------------------------------ notices and messages

    function setNotice(sess, n) {
      sess.notice = n;
      if (s === sess) {
        showNotice();
      }
    }

    function showNotice() {
      const n = s && s.notice;
      F.notice.hidden = !n;
      F.notice.textContent = '';
      if (!n) {
        return;
      }
      F.notice.className = n.kind || '';
      F.notice.append(el('span', { text: n.text }));
      for (const a of n.actions || []) {
        const b = el('button', { class: 'tb-btn', type: 'button', text: a.label });
        b.addEventListener('click', a.run);
        F.notice.append(b);
      }
      const x = el('button', { class: 'tb-btn dot-x', type: 'button', text: '✕', title: '닫기' });
      x.addEventListener('click', () => setNotice(s, null));
      F.notice.append(x);
    }

    function say(text, bad) {
      F.msg.textContent = text;
      F.msg.className = bad ? 'bad' : '';
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        F.msg.textContent = '';
        F.msg.className = '';
      }, 6000);
    }

    // ------------------------------------------------------------ the frame size of a PNG that is not the editor's

    function buildAsk() {
      const p = s && s.pending;
      F.ask.hidden = !p;
      F.ask.textContent = '';
      canvas.style.visibility = p ? 'hidden' : 'visible';
      if (!p) {
        return;
      }
      const { img } = p;
      const wrap = el('div', { class: 'dot-ask-box' });
      wrap.append(el('div', { class: 'dot-ask-title', text: `${baseName(s.path)} · ${img.w} × ${img.h}` }));
      wrap.append(el('div', { class: 'dot-mini', text: '이 PNG는 이 편집기가 만든 것이 아니라서 프레임 크기를 모릅니다. 한 장짜리 그림이면 그림 전체 크기를, 프레임이 나란히 있는 시트면 프레임 하나의 크기를 적어 주세요.' }));
      const pv = el('canvas', { class: 'dot-pix dot-ask-sheet' });
      const view = el('div', { class: 'dot-ask-view' }, pv);
      const fw = el('input', { type: 'number', min: '1', max: String(D.MAX_SIZE), class: 'dot-num', value: String(p.fw) });
      const fh = el('input', { type: 'number', min: '1', max: String(D.MAX_SIZE), class: 'dot-num', value: String(p.fh) });
      const why = el('div', { class: 'dot-ask-why' });
      const open = mk('프레임으로 열기', '', () => go(), 'tb-tool');
      const one = mk('한 장으로 열기', '그림 전체를 프레임 하나로', () => {
        fw.value = String(img.w);
        fh.value = String(img.h);
        refresh();
        go();
      });
      const look = mk('이미지로 보기', '편집하지 않고 그림으로 연다', () => host.showImage(s.path));
      const bytes = u8(img.rgba);
      const raw = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const sheetTmp = document.createElement('canvas');
      sheetTmp.width = img.w;
      sheetTmp.height = img.h;
      sheetTmp.getContext('2d').putImageData(new ImageData(raw, img.w, img.h), 0, 0);
      const rawScale = Math.min(520 / img.w, 240 / img.h);
      const scale = rawScale >= 1 ? Math.floor(rawScale) : rawScale;
      const refresh = () => {
        const a = Number(fw.value);
        const b = Number(fh.value);
        p.fw = a;
        p.fh = b;
        const problem = D.sheetProblem(img.w, img.h, a, b);
        why.textContent = problem || `프레임 ${(img.w / a) * (img.h / b)}장 (가로 ${img.w / a} × 세로 ${img.h / b})`;
        why.classList.toggle('bad', !!problem);
        open.disabled = !!problem;
        drawSheet(pv, img, sheetTmp, scale, problem ? 0 : a, problem ? 0 : b);
      };
      const go = () => {
        if (open.disabled) {
          return;
        }
        const sess = s;
        applyFrames(sess, img, { fw: p.fw, fh: p.fh }, []);
        touched(sess);
        canvas.focus({ preventScroll: true });
        // The frame size is written into the PNG at once, so the next opening needs no question. Only the chunk is new:
        // the points stay as they are. (With semi-transparent points the file waits for the user's Ctrl+S and its question.)
        if (sess.lossy === 0) {
          saveSession(sess, true).then((ok) => {
            if (ok) {
              say(`프레임 크기 ${sess.pic.w} × ${sess.pic.h}${sess.pic.count() > 1 ? `, ${sess.pic.count()}장` : ''}을 PNG에 적어 두었습니다. 다음부터는 묻지 않고 열립니다`);
            }
          });
        } else {
          sess.pic.markDirty();
          touched(sess);
          say('프레임 크기는 Ctrl+S로 저장할 때 PNG에 적힙니다');
        }
      };
      for (const i of [fw, fh]) {
        i.addEventListener('input', refresh);
        i.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            go();
          }
        });
      }
      wrap.append(view, el('div', { class: 'dot-ask-row' }, el('label', { text: '프레임 가로' }), fw, el('label', { text: '세로' }), fh), why,
        el('div', { class: 'dot-ask-row' }, open, one, look));
      F.ask.append(wrap);
      refresh();
    }

    // the whole sheet, with the lines between the frames of fw × fh
    function drawSheet(cv, img, srcCanvas, scale, fw, fh) {
      const g = cv.getContext('2d');
      if (cv.width !== img.w || cv.height !== img.h) {
        cv.width = img.w;
        cv.height = img.h;
      }
      cv.style.width = `${Math.round(img.w * scale)}px`;
      cv.style.height = `${Math.round(img.h * scale)}px`;
      g.fillStyle = CHECK1;
      g.fillRect(0, 0, img.w, img.h);
      g.drawImage(srcCanvas, 0, 0);
      if (fw > 0 && fh > 0) {
        const lw = Math.max(1 / scale, 0.5);
        g.fillStyle = 'rgba(255, 90, 209, 0.9)';
        for (let x = fw; x < img.w; x += fw) {
          g.fillRect(x - lw / 2, 0, lw, img.h);
        }
        for (let y = fh; y < img.h; y += fh) {
          g.fillRect(0, y - lw / 2, img.w, lw);
        }
      }
    }

    // ------------------------------------------------------------ the tools

    function setTool(id) {
      O.tool = id;
      syncTools();
    }

    function toggle(key) {
      O[key] = !O[key];
      syncTools();
      invalidate();
      const names = { filled: ['속 빈 모양', '속 찬 모양'], all: ['지금 프레임만', '모든 프레임'], grid: ['격자 숨김', '격자 보임'], onion: ['양파 껍질 꺼짐', '양파 껍질 켜짐'] };
      say(names[key][O[key] ? 1 : 0]);
    }

    function cycleMirror() {
      O.mirror = (O.mirror + 1) % 4;
      syncTools();
      invalidate();
      say(`거울: ${MIRROR_NAMES[O.mirror]}`);
    }

    function syncTools() {
      for (const [id] of TOOLS) {
        F.tools[id].classList.toggle('on', O.tool === id);
      }
      F.mirror.textContent = O.mirror === 0 ? '거울 꺼짐' : `거울 ${MIRROR_NAMES[O.mirror]}`;
      F.mirror.classList.toggle('on', O.mirror !== 0);
      F.filled.textContent = O.filled ? '속 찬' : '속 빈';
      F.filled.classList.toggle('on', O.filled);
      F.grid.classList.toggle('on', O.grid);
      F.onion.classList.toggle('on', O.onion);
      F.all.classList.toggle('on', O.all);
      F.undo.disabled = !s || s.pending || !s.pic.canUndo();
      F.redo.disabled = !s || s.pending || !s.pic.canRedo();
      canvas.style.cursor = O.tool === 'picker' ? 'copy' : 'crosshair';
    }

    function undo() {
      if (s && !s.pending && s.drag === null) {
        s.pic.undo();
        syncTools();
        invalidate();
      }
    }

    function redo() {
      if (s && !s.pending && s.drag === null) {
        s.pic.redo();
        syncTools();
        invalidate();
      }
    }

    // a change of the whole picture (flip, clear, turn, shift, resize): f(all)
    function edit(f) {
      if (!s || s.pending || s.drag) {
        return;
      }
      f(O.all);
      syncTools();
      invalidate();
    }

    function resizeDialog() {
      if (!s || s.pending) {
        return;
      }
      const pic = s.pic;
      const w = el('input', { type: 'number', min: '1', max: String(D.MAX_SIZE), class: 'dot-num', value: String(pic.w) });
      const h = el('input', { type: 'number', min: '1', max: String(D.MAX_SIZE), class: 'dot-num', value: String(pic.h) });
      const err = el('div', { class: 'modal-error' });
      const body = el('div', {}, el('div', { class: 'dot-mini', text: `지금 ${pic.w} × ${pic.h}. 왼쪽 위를 기준으로 자르거나 늘립니다(새 점은 투명). 모든 프레임이 바뀝니다. 실행 취소로 되돌릴 수 있습니다.` }),
        el('div', { class: 'dot-ask-row' }, el('label', { text: '가로' }), w, el('label', { text: '세로' }), h), err);
      const ok = () => {
        const nw = Number(w.value);
        const nh = Number(h.value);
        if (!(Number.isInteger(nw) && Number.isInteger(nh) && nw >= 1 && nh >= 1 && nw <= D.MAX_SIZE && nh <= D.MAX_SIZE)) {
          err.textContent = `가로와 세로는 1~${D.MAX_SIZE}의 정수입니다`;
          return;
        }
        dlg.close();
        if (nw !== pic.w || nh !== pic.h) {
          pic.resize(nw, nh);
          syncTools();
          invalidate();
          say(`크기를 ${nw} × ${nh}로 바꿨습니다`);
        }
      };
      const dlg = host.dialog({
        title: '그림 크기 바꾸기', body, width: 420,
        actions: [{ label: '취소', onClick: () => dlg.close() }, { label: '바꾸기', primary: true, onClick: ok }],
      });
      for (const i of [w, h]) {
        i.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            ok();
          }
        });
      }
      w.focus();
      w.select();
    }

    // ------------------------------------------------------------ frames

    function newFrame(copy) {
      if (!s || s.pending) {
        return;
      }
      if (!s.pic.addFrame(copy)) {
        say(`프레임은 ${D.MAX_FRAMES}장까지입니다`, true);
      } else {
        say(copy ? '프레임을 복사했습니다' : '새 프레임을 만들었습니다');
      }
      syncTools();
    }

    function buildStrip() {
      F.strip.textContent = '';
      if (!s || s.pending) {
        return;
      }
      const pic = s.pic;
      const tools = el('div', { class: 'dot-strip-tools' });
      tools.append(mk('＋', '새 빈 프레임 (N)', () => newFrame(false)), mk('⧉', '지금 프레임을 복사해 뒤에 넣기 (D)', () => newFrame(true)),
        mk('🗑', '지금 프레임 지우기', () => {
          if (!s.pic.deleteFrame()) {
            say('프레임이 하나뿐이라 지울 수 없습니다', true);
          } else {
            say('프레임을 지웠습니다 (실행 취소로 되돌립니다)');
          }
          syncTools();
        }),
        mk('◀', '앞으로 옮기기', () => { s.pic.moveFrame(-1); syncTools(); }), mk('▶', '뒤로 옮기기', () => { s.pic.moveFrame(1); syncTools(); }));
      const cells = el('div', { class: 'dot-strip-cells' });
      s.thumbs = [];
      for (let k = 0; k < pic.count(); k++) {
        const c = el('canvas', { class: 'dot-pix' });
        const sc = A.fitScale(pic.w, pic.h, 40);
        c.style.width = `${pic.w * sc}px`;
        c.style.height = `${pic.h * sc}px`;
        A.paint(c, pic.frames[k], pic.w, pic.h);
        const cell = el('button', { class: 'dot-cell', type: 'button', title: `프레임 ${k}` }, c, el('span', { text: String(k) }));
        cell.addEventListener('click', () => {
          pic.select(k);
          canvas.focus({ preventScroll: true });
        });
        s.thumbs.push({ cell, c });
        cells.append(cell);
      }
      F.strip.append(tools, cells);
      syncStrip();
    }

    function syncStrip() {
      if (!s || s.pending) {
        return;
      }
      s.thumbs.forEach((t, k) => t.cell.classList.toggle('on', k === s.pic.cur));
      const cur = s.thumbs[s.pic.cur];
      if (cur) {
        cur.cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      F.info.textContent = `${s.pic.w} × ${s.pic.h} · 프레임 ${s.pic.cur + 1}/${s.pic.count()}`;
    }

    // ------------------------------------------------------------ animations

    function buildAnims() {
      F.anims.textContent = '';
      if (!s || s.pending) {
        return;
      }
      const pic = s.pic;
      F.newAnim.disabled = pic.anims.length >= D.MAX_ANIMS;
      F.animHint.textContent = pic.anims.length === 0 ? '(없음) 만들면 .sf 내보내기가 스프라이트 모듈이 됩니다.' : '';
      pic.anims.forEach((a, i) => {
        const row = el('div', { class: `dot-anim-row${i === s.selAnim ? ' on' : ''}` });
        const name = el('button', { class: 'dot-anim-name-btn', type: 'button', text: a.name, title: '고르기' });
        name.addEventListener('click', () => {
          s.selAnim = s.selAnim === i ? -1 : i;
          buildAnims();
        });
        const info = el('span', { class: 'dot-mini', text: `${a.frames.length}칸 · ${a.time}초 · ${a.loops === 0 ? '∞' : `${a.loops}번`}` });
        const play = mk('▶', '이 애니메이션 재생', () => startPlay(i));
        const editB = mk('✎', '고치기', () => animDialog(i));
        const del = mk('✕', '지우기 (실행 취소로 되돌린다)', () => {
          const list = D.copyAnims(pic.anims);
          list.splice(i, 1);
          pic.setAnims(list);
          syncTools();
        }, 'tb-danger');
        row.append(name, info, play, editB, del);
        F.anims.append(row);
      });
    }

    function animDialog(index) {
      if (!s || s.pending) {
        return;
      }
      if (index === null && s.pic.anims.length >= D.MAX_ANIMS) {
        say(`애니메이션은 ${D.MAX_ANIMS}개까지입니다`, true);
        return;
      }
      const sess = s;
      A.open({
        pic: sess.pic, index, dialog: host.dialog,
        done: (list, at, msg) => {
          sess.pic.setAnims(list);
          sess.selAnim = at;
          if (s === sess) {
            buildAnims();
            syncTools();
            say(msg);
          }
        },
      });
    }

    function tickPlay() {
      playRaf = 0;
      if (!s || box.hidden || s.pending || !s.play.on) {
        return;
      }
      drawPreview();
      if (s.play.on) {
        playRaf = requestAnimationFrame(tickPlay);
      }
    }

    function startPlay(i) {
      if (!s || s.pending) {
        return;
      }
      s.play = { on: true, anim: i, t0: performance.now(), hold: null };
      F.play.textContent = '⏸';
      drawPreview();
      if (!playRaf) {
        playRaf = requestAnimationFrame(tickPlay);
      }
    }

    function stopPlay(sess) {
      sess.play.on = false;
      sess.play.hold = null;
      if (s === sess) {
        cancelAnimationFrame(playRaf);
        playRaf = 0;
        F.play.textContent = '▶';
        drawPreview();
      }
    }

    function togglePlay() {
      if (!s || s.pending) {
        return;
      }
      if (s.play.on) {
        stopPlay(s);
      } else {
        startPlay(s.selAnim >= 0 && s.selAnim < s.pic.anims.length ? s.selAnim : -1);
      }
    }

    // the frame the preview shows now, and whether it wants the next frame of the page
    function previewFrame() {
      const pic = s.pic;
      const p = s.play;
      if (!p.on) {
        return p.hold !== null ? p.hold : pic.cur;
      }
      const ticks = Math.floor(((performance.now() - p.t0) * 60) / 1000);
      const a = p.anim >= 0 ? pic.anims[p.anim] : null;
      if (!a) {
        return Math.floor(ticks / 6) % pic.count();
      }
      const n = a.frames.length;
      const span = Math.max(1, a.time * 60);
      if (a.loops > 0 && ticks >= span * a.loops) {
        p.on = false;
        p.hold = a.frames[n - 1];
        F.play.textContent = '▶';
        return p.hold;
      }
      return a.frames[Math.floor((ticks * n) / span) % n];
    }

    function drawPreview() {
      const pic = s.pic;
      const k = previewFrame();
      const sc = A.fitScale(pic.w, pic.h, 128);
      F.pv.style.width = `${pic.w * sc}px`;
      F.pv.style.height = `${pic.h * sc}px`;
      if (F.pv.dataset.k !== `${k}:${pic.changes}:${pic.w}x${pic.h}`) {
        F.pv.dataset.k = `${k}:${pic.changes}:${pic.w}x${pic.h}`;
        A.paint(F.pv, pic.frames[k] || pic.frames[0], pic.w, pic.h);
      }
      F.pvText.textContent = s.play.on ? `프레임 ${k}` : '';
    }

    // ------------------------------------------------------------ the view

    const cw = () => stage.clientWidth;
    const ch = () => stage.clientHeight;
    const toCell = (sx, sy) => [Math.floor((sx - s.ox) / s.zoom), Math.floor((sy - s.oy) / s.zoom)];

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

    function clampPan() {
      const { pic } = s;
      s.ox = clamp(s.ox, 48 - pic.w * s.zoom, Math.max(48 - pic.w * s.zoom, cw() - 48));
      s.oy = clamp(s.oy, 48 - pic.h * s.zoom, Math.max(48 - pic.h * s.zoom, ch() - 48));
    }

    // the biggest zoom that shows the whole picture with a margin, centred
    function fit() {
      if (!s || s.pending) {
        return;
      }
      const { pic } = s;
      let z = 1;
      for (const q of ZOOMS) {
        if (q * pic.w <= cw() - 32 && q * pic.h <= ch() - 32) {
          z = q;
        }
      }
      s.zoom = z;
      s.ox = Math.round((cw() - pic.w * z) / 2);
      s.oy = Math.round((ch() - pic.h * z) / 2);
      s.fitted = true;
      s.lw = pic.w;
      s.lh = pic.h;
    }

    // zoom to the next step (dir 1 / -1) keeping the point at (sx, sy) of the view where it is
    function zoomStep(dir, sx = cw() / 2, sy = ch() / 2) {
      if (!s || s.pending) {
        return;
      }
      const i = ZOOMS.reduce((best, z, k) => (Math.abs(z - s.zoom) < Math.abs(ZOOMS[best] - s.zoom) ? k : best), 0);
      const nz = ZOOMS[clamp(i + dir, 0, ZOOMS.length - 1)];
      const wx = (sx - s.ox) / s.zoom;
      const wy = (sy - s.oy) / s.zoom;
      s.zoom = nz;
      s.ox = sx - wx * nz;
      s.oy = sy - wy * nz;
      clampPan();
      invalidate();
    }

    function invalidate() {
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          draw();
        });
      }
    }

    function checkerFor(cell) {
      if (checkerPattern && checkerSize === cell) {
        return checkerPattern;
      }
      const c = document.createElement('canvas');
      c.width = cell * 2;
      c.height = cell * 2;
      const g = c.getContext('2d');
      g.fillStyle = CHECK1;
      g.fillRect(0, 0, cell * 2, cell * 2);
      g.fillStyle = CHECK2;
      g.fillRect(0, 0, cell, cell);
      g.fillRect(cell, cell, cell, cell);
      checkerPattern = ctx.createPattern(c, 'repeat');
      checkerSize = cell;
      return checkerPattern;
    }

    const cache = { cur: null, prev: null, next: null };

    // the canvas of frame k (kept while nothing changed)
    function frameCanvas(slot, k) {
      const pic = s.pic;
      const key = `${s.path}:${k}:${pic.changes}:${pic.w}x${pic.h}`;
      let c = cache[slot];
      if (!c) {
        c = { key: '', cv: document.createElement('canvas') };
        cache[slot] = c;
      }
      if (c.key !== key || c.pic !== pic) {
        c.pic = pic;
        A.paint(c.cv, pic.frames[k], pic.w, pic.h);
        c.key = key;
      }
      return c.cv;
    }

    function draw() {
      if (!s || box.hidden || s.pending) {
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      resize();
      const g = ctx;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, cw(), ch());
      g.fillStyle = '#16181f';
      g.fillRect(0, 0, cw(), ch());
      const { pic, zoom: z, ox, oy } = s;
      const pw = pic.w * z;
      const ph = pic.h * z;
      // the checker behind the points
      const cell = z >= 8 ? z : z >= 4 ? 2 * z : 4 * z;
      g.save();
      g.beginPath();
      g.rect(ox, oy, pw, ph);
      g.clip();
      g.translate(ox, oy);
      g.fillStyle = checkerFor(cell);
      g.fillRect(0, 0, pw, ph);
      g.restore();
      g.imageSmoothingEnabled = false;
      if (O.onion && pic.count() > 1) {
        if (pic.cur > 0) {
          g.globalAlpha = ONION;
          g.drawImage(frameCanvas('prev', pic.cur - 1), ox, oy, pw, ph);
        }
        if (pic.cur < pic.count() - 1) {
          g.globalAlpha = ONION / 2;
          g.drawImage(frameCanvas('next', pic.cur + 1), ox, oy, pw, ph);
        }
        g.globalAlpha = 1;
      }
      g.drawImage(frameCanvas('cur', pic.cur), ox, oy, pw, ph);
      // a shape being dragged
      if (s.drag && s.drag.preview) {
        const col = s.drag.col;
        g.fillStyle = col === null ? 'rgba(255, 255, 255, 0.45)' : col;
        g.globalAlpha = 0.85;
        for (const [x, y] of s.drag.preview) {
          if (pic.inside(x, y)) {
            g.fillRect(ox + x * z, oy + y * z, z, z);
          }
        }
        g.globalAlpha = 1;
      }
      // the grid (batched into 2 draw calls instead of one per line)
      if (O.grid && z >= 4) {
        g.lineWidth = 1;
        g.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        g.beginPath();
        for (let x = 1; x < pic.w; x++) {
          if (x % 8 === 0) {
            continue;
          }
          const sx = Math.round(ox + x * z) + 0.5;
          g.moveTo(sx, oy);
          g.lineTo(sx, oy + ph);
        }
        for (let y = 1; y < pic.h; y++) {
          if (y % 8 === 0) {
            continue;
          }
          const sy = Math.round(oy + y * z) + 0.5;
          g.moveTo(ox, sy);
          g.lineTo(ox + pw, sy);
        }
        g.stroke();

        g.strokeStyle = 'rgba(255, 255, 255, 0.32)';
        g.beginPath();
        for (let x = 8; x < pic.w; x += 8) {
          const sx = Math.round(ox + x * z) + 0.5;
          g.moveTo(sx, oy);
          g.lineTo(sx, oy + ph);
        }
        for (let y = 8; y < pic.h; y += 8) {
          const sy = Math.round(oy + y * z) + 0.5;
          g.moveTo(ox, sy);
          g.lineTo(ox + pw, sy);
        }
        g.stroke();
      }
      // the mirror lines
      if (O.mirror !== 0) {
        g.strokeStyle = GUIDE;
        g.lineWidth = 1;
        g.beginPath();
        if (O.mirror === 1 || O.mirror === 3) {
          g.moveTo(Math.round(ox + pw / 2) + 0.5, oy - 6);
          g.lineTo(Math.round(ox + pw / 2) + 0.5, oy + ph + 6);
        }
        if (O.mirror === 2 || O.mirror === 3) {
          g.moveTo(ox - 6, Math.round(oy + ph / 2) + 0.5);
          g.lineTo(ox + pw + 6, Math.round(oy + ph / 2) + 0.5);
        }
        g.stroke();
      }
      // the border and the point under the pointer
      g.strokeStyle = '#6a7090';
      g.lineWidth = 1;
      g.strokeRect(ox - 0.5, oy - 0.5, pw + 1, ph + 1);
      if (s.hover && pic.inside(s.hover[0], s.hover[1]) && !s.space) {
        const hx = ox + s.hover[0] * z;
        const hy = oy + s.hover[1] * z;
        if (s.drawing) {
          g.save();
          g.strokeStyle = '#4fc1ff';
          g.lineWidth = Math.max(1.5, Math.min(3, z / 6));
          g.strokeRect(hx + 0.5, hy + 0.5, Math.max(1, z - 1), Math.max(1, z - 1));
          g.fillStyle = 'rgba(79, 193, 255, 0.32)';
          g.fillRect(hx, hy, z, z);
          g.restore();
        } else {
          g.strokeStyle = 'rgba(255, 255, 255, 0.9)';
          g.strokeRect(hx + 0.5, hy + 0.5, z - 1, z - 1);
        }
      }
      if (s.drawing && s.drawing.waitingFirst) {
        const msg = s.drawing.waitText || 'AI가 그림을 구상하는 중…';
        g.save();
        g.font = '600 13px "Segoe UI", "Malgun Gothic", sans-serif';
        const tw = g.measureText(msg).width;
        const bx = Math.round((cw() - tw - 28) / 2);
        const by = Math.round((ch() - 32) / 2);
        g.fillStyle = 'rgba(20, 32, 46, 0.86)';
        g.strokeStyle = '#3876a8';
        g.lineWidth = 1;
        g.fillRect(bx, by, tw + 28, 32);
        g.strokeRect(bx + 0.5, by + 0.5, tw + 27, 31);
        g.fillStyle = '#bfe8ff';
        g.textBaseline = 'middle';
        g.fillText(msg, bx + 14, by + 16);
        g.restore();
      }
      // the thumbnails that changed, the preview
      for (const k of s.stale) {
        const t = s.thumbs[k];
        if (t) {
          A.paint(t.c, pic.frames[k], pic.w, pic.h);
        }
      }
      s.stale.clear();
      drawPreview();
      const zt = `${s.zoom * 100}%`;
      if (zt !== lastZoomText) {
        lastZoomText = zt;
        F.zoomText.textContent = zt;
      }
      if (s.play.on && !playRaf) {
        playRaf = requestAnimationFrame(tickPlay);
      }
    }

    // ------------------------------------------------------------ the pointer

    function pointerAt(e) {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }

    function hoverInfo() {
      if (!s) {
        return;
      }
      if (!s.hover || !s.pic.inside(s.hover[0], s.hover[1])) {
        F.pos.textContent = '';
        return;
      }
      const c = s.pic.get(s.hover[0], s.hover[1]);
      F.pos.textContent = `(${s.hover[0]}, ${s.hover[1]}) ${c === null ? '투명' : c}`;
    }

    // the points of a line, rectangle or ellipse from (x0, y0) to the pointer cell (shift: straight / square)
    function shapePoints(tool, x0, y0, x1, y1, shift) {
      const { pic } = s;
      let ex = clamp(x1, -pic.w, 2 * pic.w);
      let ey = clamp(y1, -pic.h, 2 * pic.h);
      if (shift) {
        [ex, ey] = tool === 'line' ? D.straight(x0, y0, ex, ey) : D.square(x0, y0, ex, ey);
      }
      let pts;
      if (tool === 'line') {
        pts = D.line(x0, y0, ex, ey);
      } else if (tool === 'rect') {
        pts = D.rect(x0, y0, ex, ey, O.filled);
      } else {
        pts = D.ellipse(x0, y0, ex, ey, O.filled);
      }
      return D.mirror(pts, pic.w, pic.h, O.mirror);
    }

    function plot(x, y, c) {
      for (const p of D.mirror([[x, y]], s.pic.w, s.pic.h, O.mirror)) {
        s.pic.set(p[0], p[1], c);
      }
    }

    function pickAt(x, y, button) {
      if (!s.pic.inside(x, y)) {
        return;
      }
      setColor(button === 2 ? 'R' : 'L', s.pic.get(x, y));
    }

    function floodFill(x, y, c) {
      const { pic } = s;
      const seen = new Set();
      const pts = [];
      for (const [sx, sy] of D.mirror([[x, y]], pic.w, pic.h, O.mirror)) {
        for (const p of D.area(pic, sx, sy)) {
          const key = p[1] * pic.w + p[0];
          if (!seen.has(key)) {
            seen.add(key);
            pts.push(p);
          }
        }
      }
      pic.begin();
      for (const p of pts) {
        pic.set(p[0], p[1], c);
      }
      return pic.commit();
    }

    function onDown(e) {
      if (!s || s.pending) {
        return;
      }
      canvas.focus({ preventScroll: true });
      const [sx, sy] = pointerAt(e);
      if (s.drawing) {
        if (e.button === 0 || e.button === 1) {
          e.preventDefault();
          s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy };
          capture(e);
        }
        return;
      }
      if (e.button === 1 || (e.button === 0 && s.space)) {
        e.preventDefault();
        s.drag = { kind: 'pan', sx, sy, ox: s.ox, oy: s.oy };
        capture(e);
        return;
      }
      if (e.button !== 0 && e.button !== 2) {
        return;
      }
      e.preventDefault();
      const [cx, cy] = toCell(sx, sy);
      const tool = e.altKey ? 'picker' : O.tool;
      const col = tool === 'eraser' ? null : e.button === 2 ? O.rcolor : O.color;
      if (tool === 'picker') {
        pickAt(cx, cy, e.button);
        return;
      }
      if (tool === 'fill') {
        if (s.pic.inside(cx, cy)) {
          floodFill(cx, cy, col);
          addRecent(col);
          touched(s);
          syncTools();
          invalidate();
        }
        return;
      }
      capture(e);
      if (tool === 'pencil' || tool === 'eraser') {
        s.pic.begin();
        s.drag = { kind: 'stroke', tool, col, last: [cx, cy], button: e.button };
        plot(cx, cy, col);
      } else {
        s.drag = { kind: 'shape', tool, col, start: [cx, cy], last: [cx, cy], lastShift: e.shiftKey, preview: shapePoints(tool, cx, cy, cx, cy, e.shiftKey), button: e.button };
      }
      invalidate();
    }

    function capture(e) {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        // (a synthetic event has no pointer to capture)
      }
    }

    function onMove(e) {
      if (!s || s.pending) {
        return;
      }
      const [sx, sy] = pointerAt(e);
      if (s.drawing) {
        const d = s.drag;
        if (d && d.kind === 'pan') {
          s.ox = d.ox + (sx - d.sx);
          s.oy = d.oy + (sy - d.sy);
          clampPan();
          invalidate();
        }
        return;
      }
      const cell = toCell(sx, sy);
      const cellChanged = !s.hover || s.hover[0] !== cell[0] || s.hover[1] !== cell[1];
      if (cellChanged) {
        s.hover = cell;
        hoverInfo();
      }
      const d = s.drag;
      if (d && d.kind === 'pan') {
        s.ox = d.ox + (sx - d.sx);
        s.oy = d.oy + (sy - d.sy);
        clampPan();
        invalidate();
      } else if (d && d.kind === 'stroke') {
        if (!cellChanged) {
          return;
        }
        for (const [x, y] of D.line(d.last[0], d.last[1], cell[0], cell[1])) {
          plot(x, y, d.col);
        }
        d.last = cell;
        hoverInfo();
        invalidate();
      } else if (d && d.kind === 'shape') {
        if (!cellChanged && d.lastShift === e.shiftKey) {
          return;
        }
        d.last = cell;
        d.lastShift = e.shiftKey;
        d.preview = shapePoints(d.tool, d.start[0], d.start[1], cell[0], cell[1], e.shiftKey);
        invalidate();
      } else if (cellChanged) {
        invalidate();
      }
    }

    function onUp(e) {
      if (!s || !s.drag) {
        return;
      }
      const d = s.drag;
      s.drag = null;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (err) {
        // (not captured)
      }
      if (d.kind === 'stroke') {
        s.pic.commit();
        addRecent(d.col);
      } else if (d.kind === 'shape') {
        s.pic.begin();
        for (const [x, y] of d.preview) {
          s.pic.set(x, y, d.col);
        }
        s.pic.commit();
        addRecent(d.col);
      }
      touched(s);
      syncTools();
      invalidate();
    }

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('pointerleave', () => {
      if (s && !s.drag && !s.drawing) {
        s.hover = null;
        hoverInfo();
        invalidate();
      }
    });
    canvas.addEventListener('wheel', (e) => {
      if (!s || s.pending) {
        return;
      }
      e.preventDefault();
      const [sx, sy] = pointerAt(e);
      zoomStep(e.deltaY < 0 ? 1 : -1, sx, sy);
    }, { passive: false });
    canvas.addEventListener('blur', () => {
      if (s) {
        s.space = false;
      }
    });
    canvas.addEventListener('keyup', (e) => {
      if (!s) {
        return;
      }
      if (e.code === 'Space') {
        s.space = false;
      } else if (e.key === 'Shift' && s.drag && s.drag.kind === 'shape' && s.drag.lastShift) {
        s.drag.lastShift = false;
        s.drag.preview = shapePoints(s.drag.tool, s.drag.start[0], s.drag.start[1], s.drag.last[0], s.drag.last[1], false);
        invalidate();
      }
    });

    canvas.addEventListener('keydown', (e) => {
      if (!s || s.pending) {
        return;
      }
      if (s.drawing) {
        const k = e.key.toLowerCase();
        if (e.code === 'Space') {
          e.preventDefault();
          s.space = true;
        } else if (k === '0') {
          fit();
          invalidate();
        } else if (k === '+' || k === '=') {
          zoomStep(1);
        } else if (k === '-') {
          zoomStep(-1);
        }
        return;
      }
      if (e.key === 'Shift' && s.drag && s.drag.kind === 'shape' && !s.drag.lastShift) {
        s.drag.lastShift = true;
        s.drag.preview = shapePoints(s.drag.tool, s.drag.start[0], s.drag.start[1], s.drag.last[0], s.drag.last[1], true);
        invalidate();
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
      } else if (ctl) {
        return;                                  // (Ctrl+S, Ctrl+E and the others are the page's)
      } else if (e.code === 'Space') {
        e.preventDefault();
        s.space = true;
      } else if (e.altKey) {
        return;
      } else if (TOOLS.some((t) => t[3] === k)) {
        setTool(TOOLS.find((t) => t[3] === k)[0]);
      } else if (k === 'x') {
        [O.color, O.rcolor] = [O.rcolor, O.color];
        syncColors();
      } else if (k === 't') {
        toggle('filled');
      } else if (k === 'm') {
        cycleMirror();
      } else if (k === 'g') {
        toggle('grid');
      } else if (k === 'a') {
        toggle('all');
      } else if (k === 'k') {
        toggle('onion');
      } else if (k === 'p') {
        togglePlay();
      } else if (k === 'n') {
        newFrame(false);
      } else if (k === 'd') {
        newFrame(true);
      } else if (k === '0') {
        fit();
        invalidate();
      } else if (k === '+' || k === '=') {
        zoomStep(1);
      } else if (k === '-') {
        zoomStep(-1);
      } else if (k === 'delete' || k === 'backspace') {
        e.preventDefault();
        edit((all) => s.pic.clearAll(all));
      } else if (k === 'pageup') {
        e.preventDefault();
        if (e.shiftKey) {
          s.pic.moveFrame(-1);
          syncTools();
        } else {
          s.pic.select(s.pic.cur - 1);
        }
      } else if (k === 'pagedown') {
        e.preventDefault();
        if (e.shiftKey) {
          s.pic.moveFrame(1);
          syncTools();
        } else {
          s.pic.select(s.pic.cur + 1);
        }
      } else if (k.startsWith('arrow')) {
        e.preventDefault();
        const dx = k === 'arrowleft' ? -1 : k === 'arrowright' ? 1 : 0;
        const dy = k === 'arrowup' ? -1 : k === 'arrowdown' ? 1 : 0;
        edit((all) => s.pic.shift(dx, dy, all));
      }
    });

    // Ctrl+E from anywhere in the editor (the other Ctrl keys are the page's)
    box.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        doExport();
      }
    });

    new ResizeObserver(() => {
      if (s && !box.hidden) {
        resize();
        if (!s.fitted) {
          fit();
        } else {
          clampPan();
        }
        invalidate();
      }
    }).observe(stage);

    // ------------------------------------------------------------ the Sofia module

    // the module's name: from the PNG's file name; a sprite module needs the PNG to carry that name, a DotMap module only
    // needs a name for the file
    async function moduleName(pic) {
      if (s.name) {
        return s.name;
      }
      if (D.isSprite(pic)) {
        say(`스프라이트 모듈은 PNG 이름이 모듈 이름이 됩니다. ${baseName(s.path)}의 이름을 영문 소문자로 시작하고 소문자·숫자·_ 로 24자까지(예: hero.png)로 바꿔 주세요.`, true);
        return null;
      }
      return new Promise((resolve) => {
        const inp = el('input', { type: 'text', value: D.suggestName(baseName(s.path)), spellcheck: false });
        const err = el('div', { class: 'modal-error' });
        const body = el('div', {}, el('div', { class: 'dot-mini', text: `${baseName(s.path)}는 모듈 이름으로 쓸 수 없습니다. 모듈 이름(.sf 파일 이름)을 정해 주세요.` }), inp, err);
        let done = false;
        const finish = (v) => {
          if (!done) {
            done = true;
            resolve(v);
          }
        };
        const ok = () => {
          const why = D.nameProblem(inp.value.trim());
          if (why) {
            err.textContent = why;
            return;
          }
          const v = inp.value.trim();
          dlg.close();
          finish(v);
        };
        const dlg = host.dialog({
          title: '모듈 이름', body, width: 440, onClose: () => finish(null),
          actions: [{ label: '취소', onClick: () => dlg.close() }, { label: '내보내기', primary: true, onClick: ok }],
        });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            ok();
          }
        });
        inp.focus();
        inp.select();
      });
    }

    async function doExport() {
      if (!s || s.pending || s.drawing) {
        return;
      }
      const sess = s;
      const name = await moduleName(sess.pic);
      if (!name) {
        return;
      }
      const code = D.moduleCode(sess.pic, name);
      const sep = sess.path.includes('\\') ? '\\' : '/';
      const file = `${dirOf(sess.path)}${sep}${name}.sf`;
      const old = await host.readText(file);
      if (old && !old.error && !old.text.startsWith(D.HEADER) && old.text.trim() !== '') {
        if (!host.confirm(`${file}\n\n이미 있는 파일이고 도트 편집기가 만든 것이 아닙니다. 덮어쓸까요?`)) {
          return;
        }
      }
      const r = await host.writeText(file, code);
      if (r && r.error) {
        say(`내보내지 못했습니다: ${r.error}`, true);
        return;
      }
      await host.refreshTree();
      const kind = D.isSprite(sess.pic) ? '스프라이트 모듈' : '점 그림 모듈';
      say(`${name}.sf를 만들었습니다 (${kind}). import ${name}`);
      host.notify(`🎨 ${name}.sf를 만들었습니다 (${kind}): ${file}`, 'info');
      if (D.isSprite(sess.pic) && isDirty(sess)) {
        host.notify('   PNG는 아직 저장하지 않았습니다. 스프라이트 모듈은 저장된 PNG를 읽으므로 Ctrl+S로 저장해 주세요.', 'info');
      }
    }

    async function copyCode() {
      if (!s || s.pending) {
        return;
      }
      const name = await moduleName(s.pic);
      if (!name) {
        return;
      }
      try {
        await host.copy(D.moduleCode(s.pic, name));
        say('코드를 복사했습니다');
      } catch (e) {
        say(`복사하지 못했습니다: ${e.message}`, true);
      }
    }

    // ------------------------------------------------------------ for the page and the tests

    function state() {
      if (!s) {
        return null;
      }
      const pic = s.pic;
      return {
        path: s.path, w: pic.w, h: pic.h, frames: pic.count(), cur: pic.cur, dirty: isDirty(s), pending: !!s.pending,
        anims: pic.anims.map((a) => a.name), lossy: s.lossy, tool: O.tool, color: O.color, rcolor: O.rcolor, mirror: O.mirror,
        zoom: s.zoom, ox: s.ox, oy: s.oy, name: s.name, notice: s.notice ? s.notice.text : null, canUndo: pic.canUndo(), canRedo: pic.canRedo(),
        ask: s.pending ? { fw: s.pending.fw, fh: s.pending.fh } : null, columns: pic.columns,
        animList: pic.anims.map((a) => ({ name: a.name, frames: a.frames.slice(), time: a.time, loops: a.loops })),
        pix: pic.rows(), canvas: { w: canvas.clientWidth, h: canvas.clientHeight },
        draft: { timer: !!s.draftTimer, written: s.draftChanges, changes: pic.changes, recording: pic.isRecording() },
        screen: (x, y) => [s.ox + (x + 0.5) * s.zoom, s.oy + (y + 0.5) * s.zoom],
      };
    }

    return {
      session, reload, show, flush, discard, setMoving, repath, isDirty, saveSession, state, fit: () => { fit(); invalidate(); }, invalidate,
      doExport, undo, redo, setColor, setTool, options: O, picture: (sess) => sess.pic,
      canvas: () => canvas, say, newFrame, edit,
      finishDrawing(sess) {
        sess.drawing = null;
        sess.hover = null;
        // The last point and the commit can be many frames apart.
        if (sess.pic.isDirty()) touched(sess);
        if (s === sess) {
          syncDrawing();
          buildStrip();
          syncTools();
          syncSaved();
          invalidate();
        }
      },
      syncFrames(sess) {
        if (s === sess) {
          buildStrip();
          syncTools();
          invalidate();
        }
      },
      saveAs: saveAsDialog,
    };
  }

  root.SofiaDotEditor = { create, canOpen, distinctColors };
})(window);
