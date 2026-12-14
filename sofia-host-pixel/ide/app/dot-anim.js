// The animation dialog of the dot editor (dot-editor.js), and the little helper that paints a frame into a canvas.
// The dialog edits the name, the order of the frames and how long each
// stays, the interval, the loops. px.Sprite takes no different time for each frame, so a cell held n times is saved as
// n equal frame numbers (frames [0, 0, 1], time = interval × 3) and, when opened again, the same numbers that follow each
// other are one cell × n again. The dialog's preview runs the sprite's rule: the frame shown is
// frames[floor(t × n / (time × 60)) mod n], t the number of 60ths of a second since it started.
'use strict';

(function (root) {
  const D = root.SofiaDotCore;
  const PRESETS = ['idle', 'walk', 'run', 'jump', 'attack', 'hit'];
  const FRAME_TIME = 0.1;                         // seconds a frame stays when there are no animations (▶ plays them all)
  const CHECK1 = '#2b2f40';
  const CHECK2 = '#363b50';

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

  const u32Cache = new Map();
  const isLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

  function colorU32(c) {
    let v = u32Cache.get(c);
    if (v === undefined) {
      if (u32Cache.size > 2048) {
        u32Cache.clear();
      }
      const r = parseInt(c.slice(1, 3), 16);
      const g = parseInt(c.slice(3, 5), 16);
      const b = parseInt(c.slice(5, 7), 16);
      v = isLE ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
      u32Cache.set(c, v);
    }
    return v;
  }

  // paints the points of a frame (a flat list of colours/null) into a canvas of w × h points (one canvas point each; the
  // page scales it with image-rendering: pixelated)
  function paint(canvas, pix, w, h) {
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      canvas._img = null;
    }
    const g = canvas.getContext('2d');
    let img = canvas._img;
    if (!img || img.width !== w || img.height !== h) {
      img = g.createImageData(w, h);
      canvas._img = img;
    }
    const out = new Uint32Array(img.data.buffer);
    const len = w * h;
    for (let i = 0; i < len; i++) {
      const c = pix[i];
      out[i] = c === null ? 0 : colorU32(c);
    }
    g.putImageData(img, 0, 0);
  }

  // a frame canvas scaled to fit a box: whole steps of 1 and up, a fraction when it is bigger than the box
  function fitScale(w, h, box) {
    const s = box / Math.max(w, h);
    return s >= 1 ? Math.floor(s) : s;
  }

  // the frame numbers → cells: [0, 0, 1] → [{f: 0, n: 2}, {f: 1, n: 1}]
  function stepsOf(frames) {
    const out = [];
    for (const f of frames) {
      if (out.length > 0 && out[out.length - 1].f === f) {
        out[out.length - 1].n += 1;
      } else {
        out.push({ f, n: 1 });
      }
    }
    return out;
  }

  // the interval of an animation: one round divided by the number of frame numbers
  const intervalOf = (a) => Math.round((a.time / a.frames.length) * 1000) / 1000;

  // opens the dialog. ctx: { pic, index (null: a new one), dialog(spec), say(text), done(anims, name) }
  function open(ctx) {
    const { pic } = ctx;
    const old = ctx.index === null ? null : pic.anims[ctx.index];
    let name = '';
    let steps = [];
    let sel = 0;
    let iv = FRAME_TIME;
    let loops = 0;
    if (!old) {
      name = PRESETS.find((n) => pic.animIndex(n) < 0) || `anim${pic.anims.length + 1}`;
      for (let k = 0; k < pic.count(); k++) {
        steps.push({ f: k, n: 1 });
      }
    } else {
      name = old.name;
      steps = stepsOf(old.frames);
      iv = intervalOf(old);
      loops = old.loops;
    }
    sel = steps.length - 1;
    const total = () => steps.reduce((t, s) => t + s.n, 0);

    const body = el('div', { class: 'dot-anim' });
    const nameInput = el('input', { type: 'text', maxLength: 24, value: name, class: 'dot-anim-name', spellcheck: false });
    const presets = el('div', { class: 'dot-anim-presets' });
    for (const n of PRESETS) {
      const b = el('button', { type: 'button', class: 'tb-btn', text: n });
      b.addEventListener('click', () => {
        nameInput.value = n;
        name = n;
        refresh();
      });
      presets.append(b);
    }
    const pbox = el('div', { class: 'dot-anim-box' });
    const pcanvas = el('canvas', { class: 'dot-pix' });
    pbox.append(pcanvas);
    const top = el('div', { class: 'dot-anim-top' },
      el('div', { class: 'dot-anim-fields' }, el('label', { text: '이름' }), nameInput, presets), pbox);
    const chips = el('div', { class: 'dot-anim-chips' });
    const ctl = el('div', { class: 'dot-anim-ctl' });
    const cells = el('div', { class: 'dot-anim-cells' });
    const ivRow = el('div', { class: 'dot-anim-iv' });
    const note = el('div', { class: 'dot-anim-note' });
    body.append(top, el('div', { class: 'dot-anim-hint', text: '차례: 칸을 누르면 고른다. 아래 프레임을 누르면 고른 칸 뒤에 더한다' }), chips, ctl, cells, ivRow, note);

    const button = (text, title, f, cls = '') => {
      const b = el('button', { type: 'button', class: `tb-btn ${cls}`.trim(), text, title });
      b.addEventListener('click', f);
      return b;
    };
    const addAt = (k) => {
      if (total() >= D.MAX_SEQ) {
        return;
      }
      if (steps.length > 0 && steps[sel].f === k && steps[sel].n < 16) {
        steps[sel].n += 1;                                  // the same frame again: the cell gets longer (up to 16)
      } else {
        steps.splice(steps.length === 0 ? 0 : sel + 1, 0, { f: k, n: 1 });
        sel = steps.length === 1 ? 0 : sel + 1;
      }
      refresh();
    };
    const hold = (d) => {
      if (steps.length === 0) {
        return;
      }
      const s = steps[sel];
      if (d > 0 && (s.n >= 16 || total() >= D.MAX_SEQ)) {
        return;
      }
      s.n = Math.min(16, Math.max(1, s.n + d));
      refresh();
    };
    const pick = (d) => {
      if (steps.length > 0) {
        sel = Math.min(steps.length - 1, Math.max(0, sel + d));
        refresh();
      }
    };
    ctl.append(
      button('◀', '앞 칸 고르기', () => pick(-1)), button('▶', '뒤 칸 고르기', () => pick(1)),
      button('길게 +', '고른 칸을 한 간격 더 길게(16간격까지)', () => hold(1)), button('짧게 −', '고른 칸을 한 간격 짧게', () => hold(-1)),
      button('빼기', '고른 칸을 뺀다', () => {
        if (steps.length > 0) {
          steps.splice(sel, 1);
          sel = Math.min(Math.max(0, steps.length - 1), sel);
          refresh();
        }
      }, 'tb-danger'),
      button('비우기', '차례를 모두 비운다', () => {
        steps = [];
        sel = 0;
        refresh();
      }, 'tb-danger'),
      button('모두', '모든 프레임을 차례대로', () => {
        steps = [];
        for (let k = 0; k < pic.count(); k++) {
          steps.push({ f: k, n: 1 });
        }
        sel = steps.length - 1;
        refresh();
      }),
    );
    // the frames to choose from
    const csc = fitScale(pic.w, pic.h, 24);
    for (let k = 0; k < pic.count(); k++) {
      const c = el('canvas', { class: 'dot-pix' });
      paint(c, pic.frames[k], pic.w, pic.h);
      c.style.width = `${pic.w * csc}px`;
      c.style.height = `${pic.h * csc}px`;
      const cell = el('button', { type: 'button', class: 'dot-anim-cell', title: `프레임 ${k}` }, c, el('span', { text: String(k) }));
      cell.addEventListener('click', () => addAt(k));
      cells.append(cell);
    }
    // the interval and the loops
    const ivText = el('span', { class: 'dot-anim-ivtext' });
    const setIv = (v) => {
      iv = Math.min(D.MAX_TIME, Math.max(0.01, Math.round(v * 100) / 100));
      while (iv > 0.01 && iv * Math.max(1, total()) > D.MAX_TIME) {
        iv = Math.round((iv - 0.01) * 100) / 100;
      }
      refresh();
    };
    const loopsButton = button('', '되풀이: ∞ → 1번 → 2번 → 3번', () => {
      loops = (loops + 1) % 4;
      refresh();
    });
    const totalText = el('span', { class: 'dot-anim-total' });
    ivRow.append(ivText, button('−0.05', '', () => setIv(iv - 0.05)), button('−0.01', '', () => setIv(iv - 0.01)),
      button('+0.01', '', () => setIv(iv + 0.01)), button('+0.05', '', () => setIv(iv + 0.05)), loopsButton, totalText);

    const loopsText = (n) => (n === 0 ? '∞' : `${n}번`);
    const problem = () => {
      if (!/^[a-z][a-z0-9]*$/.test(name) || name.length > 24) {
        return '이름은 영문 소문자로 시작하고 a~z, 0~9만 쓴다';
      }
      const at = pic.animIndex(name);
      if (at >= 0 && at !== ctx.index) {
        return `${name}은(는) 이미 있습니다`;
      }
      if (steps.length === 0) {
        return '차례에 프레임을 하나 이상 넣어 주세요';
      }
      if (Math.round(iv * total() * 1000000) / 1000000 > D.MAX_TIME) {
        return `한 바퀴 시간은 ${D.MAX_TIME}초까지입니다`;
      }
      return null;
    };
    let drawnChips = '';
    function refresh() {
      name = nameInput.value;
      const key = JSON.stringify([steps, sel]);
      if (key !== drawnChips) {
        drawnChips = key;
        chips.textContent = '';
        if (steps.length === 0) {
          chips.append(el('span', { class: 'dot-anim-empty', text: '(비었음)' }));
        }
        steps.forEach((s, k) => {
          const c = el('button', { type: 'button', class: `dot-anim-chip${k === sel ? ' on' : ''}`, text: s.n === 1 ? String(s.f) : `${s.f}×${s.n}` });
          c.addEventListener('click', () => {
            sel = k;
            refresh();
          });
          chips.append(c);
        });
        const on = chips.querySelector('.on');
        if (on) {
          on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
      const n = total();
      ivText.textContent = `프레임 간격 ${iv}초 (60FPS에서 ${Math.round(iv * 60)}프레임)`;
      loopsButton.textContent = `되풀이 ${loopsText(loops)}`;
      totalText.textContent = `한 바퀴 ${Math.round(iv * n * 1000) / 1000}초 · 칸 ${steps.length}개, 간격 ${n}개`;
      const why = problem();
      note.textContent = why || '칸의 ×n은 간격의 n배 동안 보인다';
      note.classList.toggle('bad', !!why);
      okButton.disabled = !!why;
    }

    // the preview: the sprite's rule, endless
    const psc = fitScale(pic.w, pic.h, 76);
    pcanvas.style.width = `${pic.w * psc}px`;
    pcanvas.style.height = `${pic.h * psc}px`;
    let shown = -1;
    let t0 = performance.now();
    let raf = 0;
    const tick = () => {
      const n = total();
      if (n > 0) {
        const ticks = Math.floor(((performance.now() - t0) * 60) / 1000);
        const span = Math.max(1, iv * n * 60);
        let at = Math.floor((ticks * n) / span) % n;
        let k = 0;
        for (const s of steps) {
          if (at < s.n) {
            k = s.f;
            break;
          }
          at -= s.n;
        }
        if (k !== shown) {
          shown = k;
          paint(pcanvas, pic.frames[k], pic.w, pic.h);
        }
      } else if (shown !== -1) {
        shown = -1;
        pcanvas.getContext('2d').clearRect(0, 0, pcanvas.width, pcanvas.height);
      }
      raf = requestAnimationFrame(tick);
    };

    const ok = () => {
      if (problem()) {
        return;
      }
      const list = D.copyAnims(pic.anims);
      const fs = [];
      for (const s of steps) {
        for (let i = 0; i < s.n; i++) {
          fs.push(s.f);
        }
      }
      const a = { name, frames: fs, time: Math.round(iv * fs.length * 1000000) / 1000000, loops };
      let at;
      if (ctx.index === null) {
        list.push(a);
        at = list.length - 1;
      } else {
        list[ctx.index] = a;
        at = ctx.index;
      }
      dlg.close();
      ctx.done(list, at, `애니메이션 ${name}: 칸 ${steps.length}개, 간격 ${iv}초, 한 바퀴 ${a.time}초. ▶로 미리 본다`);
    };
    let okButton = null;
    const dlg = ctx.dialog({
      title: old ? '애니메이션 고치기' : '새 애니메이션',
      body,
      width: 580,
      actions: [{ label: '취소', onClick: () => dlg.close() }, { label: '확인', primary: true, onClick: ok }],
      onClose: () => cancelAnimationFrame(raf),
    });
    okButton = dlg.buttons[1];
    nameInput.addEventListener('input', refresh);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        ok();
      }
    });
    refresh();
    raf = requestAnimationFrame(tick);
    nameInput.focus();
    nameInput.select();
    return dlg;
  }

  root.SofiaDotAnim = { el, open, paint, fitScale, stepsOf, intervalOf, PRESETS, FRAME_TIME, CHECK1, CHECK2 };
})(window);
