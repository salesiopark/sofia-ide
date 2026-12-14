// The pixel part of the page: what only the pixel IDE has, as a plugin of the page (ide-api.js, renderer.js).
// Its main-process side is pixel-plugin.js. It gives the picture and sound tabs, the Shape, dot and composite-object
// editors, the 도구 and Lib menus, the Game project kind, the notice of a running game, and the pixel module for completion.
// renderer.js calls setup(ide) once, before the page starts; `ide` is what the page lends (renderer.js, "the plugins").
// (In the split into sofia-ide and ide-pixel this file is the page start of ide-pixel.)
/* global window, document, navigator, SofiaShapeEditor, SofiaDotEditor, SofiaCompEditor, URL, Image, Audio */
'use strict';

function setupPixel(ide) {
  const { $, state, activate, appendOutput, closeModal, dialogOf, isDirty, openFile, openModal, openPanelTab, refreshTree, rel,
    renderTabs, save, showPanel, updateStatus } = ide;

  // the parts of the page that are only for these tabs, in the places they had in index.html
  // the channels of this plugin, asked through the core's preload (sofia.plugin.invoke: the main process opens them for the
  // window, pixel-plugin.js lists them); the rest of S is the core's
  const ask = (channel) => (...args) => ide.S.plugin.invoke(channel, ...args);
  const S = Object.assign({}, ide.S, {
    pixelApi: ask('editor:pixelApi'),
    readAudio: ask('fs:readAudio'),
    dotOpen: ask('dot:open'),
    dotOpenDraft: ask('dot:openDraft'),
    dotSave: ask('dot:save'),
    dotDraftSave: ask('dot:draftSave'),
    dotDraftClear: ask('dot:draftClear'),
    dotStat: ask('dot:stat'),
    shapePreview: ask('shape:preview'),
    compPick: ask('comp:pick'),
    compImport: ask('comp:import'),
    compPreview: ask('comp:preview'),
  });

  $('btn-ai').insertAdjacentHTML('beforebegin', `    <button id="btn-new-ani" class="tb-btn tb-tool" title="새 복합개체: ani/이름/ 폴더에 그림·도형·스프라이트를 묶은 움직이는 개체를 만든다">🧩 새 복합개체</button>
    <button id="btn-new-dot" class="tb-btn tb-tool" title="새 도트 그림 (Ctrl+Shift+D): PNG를 만들어 도트 편집기 탭에서 연다">🎨 새 도트 그림</button>
`);
  $('welcome').insertAdjacentHTML('beforebegin', `    <div id="image-view" hidden>
      <div id="image-bar">
        <span id="image-info"></span>
        <span class="image-gap"></span>
        <button id="btn-image-out" class="tb-btn" title="축소 (휠)">−</button>
        <span id="image-zoom"></span>
        <button id="btn-image-in" class="tb-btn" title="확대 (휠)">+</button>
        <button id="btn-image-fit" class="tb-btn" title="창에 맞추기">맞춤</button>
        <button id="btn-image-edit" class="tb-btn tb-tool" title="이 PNG를 도트 편집기에서 연다 (프레임 크기를 묻는다)">✎ 편집</button>
      </div>
      <div id="image-box"><img id="image-img" alt=""></div>
    </div>
    <div id="audio-view" hidden>
      <div id="audio-card">
        <div id="audio-info"></div>
        <div id="audio-row">
          <button id="btn-audio-play" class="tb-btn" title="재생 / 멈춤 (Space)" aria-label="재생">▶</button>
          <input id="audio-seek" type="range" min="0" max="1000" value="0" step="1" aria-label="재생 위치">
          <span id="audio-time">0:00 / 0:00</span>
        </div>
        <div id="audio-row2">
          <button id="btn-audio-loop" class="tb-btn tb-toggle" title="반복">🔁 반복</button>
          <span class="image-gap"></span>
          <span aria-hidden="true">🔊</span>
          <input id="audio-vol" type="range" min="0" max="100" value="80" step="1" aria-label="소리 크기">
        </div>
        <audio id="audio-el" preload="auto"></audio>
      </div>
    </div>
    <div id="shape-view" hidden></div>
    <div id="dot-view" hidden></div>
    <div id="comp-view" hidden></div>
`);
  state.pixelApi = null;                // the pixel module for completion (main.js editor:pixelApi), null until read
  state.pixelApiError = null;

  // A tab holds a text file (t.model, Monaco) or an image (t.image: a preview, no model, never dirty).
  let dotEd = null;                              // the dot editor (made with the first PNG that opens in it)
  let dotShown = false;

  const sepOf = (p) => (String(p).includes('/') && !String(p).includes('\\') ? '/' : '\\');
  const joinPath = (dir, sub) => `${String(dir).replace(/[\\/]+$/, '')}${sepOf(dir)}${sub.replace(/[\\/]/g, sepOf(dir))}`;
  const baseName = (p) => String(p).slice(Math.max(String(p).lastIndexOf('/'), String(p).lastIndexOf('\\')) + 1);

  const IMAGE_RE = /\.(png|jpe?g|gif|bmp|webp)$/i;
  const AUDIO_RE = /\.(wav|mp3|ogg)$/i;          // a sound tab (t.audio): the small player, no model, never dirty
  const SHAPE_RE = /\.shape\.json$/i;            // a shape tab (t.shape): the shape editor (shape-editor.js), saved by itself, never dirty

  // The shape editor is made when the first shape is opened (one for all the tabs; each tab holds its session).
  let shapeEd = null;
  let shapeShown = false;
  function shapes() {
    if (!shapeEd) {
      shapeEd = SofiaShapeEditor.create({
        container: $('shape-view'),
        write: (file, text) => S.write(file, text, false),
        read: (file) => S.read(file),
        preview: (files) => S.shapePreview(files),
        copy: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
          } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            if (!ok) {
              throw e;
            }
          }
        },
        refreshTree,
        confirm: (text) => window.confirm(text),
        notify: (text, kind) => {
          appendOutput(text.endsWith('\n') ? text : `${text}\n`, kind);
          if (kind === 'stderr') {
            showPanel('output');
          }
        },
      });
    }
    return shapeEd;
  }

  // The composite-object editor (comp-editor.js) of an `ani/<name>/ani-<name>.json` (t.ani): one for all the tabs, each tab
  // holds its session. The file (and the class module beside it) is written by the editor itself, a moment after each change.
  const ANI_RE = /(^|[\\/])ani-[a-z][a-z0-9_]{0,23}\.json$/;
  let compEd = null;
  let compShown = false;

  // the FPS of the project (config.sf in the opened folder; the host's 60 when it says none), null when there is no config.sf
  async function projectFps() {
    if (!state.folder) {
      return null;
    }
    const r = await S.read(joinPath(state.folder, 'config.sf'));
    if (r.error) {
      return null;
    }
    const m = /^\s*const\s+FPS\s*=\s*(\d+)/m.exec(r.text);
    return m ? Number(m[1]) : 60;
  }

  function comps() {
    if (!compEd) {
      compEd = SofiaCompEditor.create({
        container: $('comp-view'),
        write: (file, text) => S.write(file, text, false),
        read: (file) => S.read(file),
        readPng: (file) => S.dotOpen(file),
        pick: (dir) => S.compPick(dir),
        importFiles: (dir, paths, name) => S.compImport(dir, paths, name),
        preview: (dir, files, name) => S.compPreview(dir, files, name),
        projectFps: () => projectFps(),
        copy: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
          } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            if (!ok) {
              throw e;
            }
          }
        },
        refreshTree,
        confirm: (text) => window.confirm(text),
        notify: (text, kind) => {
          appendOutput(text.endsWith('\n') ? text : `${text}\n`, kind);
          if (kind === 'stderr') {
            showPanel('output');
          }
        },
        dialog: (spec) => dialogOf(spec),
        openAsset: (file) => openFile(file),
      });
    }
    return compEd;
  }

  // The dot editor (dot-editor.js): one for all the tabs, each tab holds its session (t.dot).
  function dots() {
    if (!dotEd) {
      dotEd = SofiaDotEditor.create({
        container: $('dot-view'),
        save: (...args) => S.dotSave(...args),
        draftSave: (file, w, h, rgba, meta) => S.dotDraftSave(file, w, h, rgba, meta),
        draftOpen: (file) => S.dotOpenDraft(file),
        draftClear: (file) => S.dotDraftClear(file),
        writeText: (file, text) => S.write(file, text, false),
        readText: (file) => S.read(file),
        copy: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
          } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            if (!ok) {
              throw e;
            }
          }
        },
        refreshTree,
        confirm: (text) => window.confirm(text),
        notify: (text, kind) => {
          appendOutput(text.endsWith('\n') ? text : `${text}\n`, kind);
          if (kind === 'stderr') {
            showPanel('output');
          }
        },
        dialog: (spec) => dialogOf(spec),
        hasTab: (p, exceptSess) => state.tabs.some((x) => x.dot !== exceptSess && x.path.toLowerCase() === p.toLowerCase()),
        repathTab: (sess, nextPath) => {
          const tab = state.tabs.find((x) => x.dot === sess);
          if (tab) tab.path = nextPath;
          dots().repath(sess, nextPath);
          renderTabs();
          updateStatus();
        },
        changed: () => {
          renderTabs();
          updateStatus();
        },
        showImage: (file) => showAsImage(file),
      });
    }
    return dotEd;
  }

  // ---------------------------------------------------------------- image tabs (a click on a picture in the tree)

  const ZOOMS = [0.125, 0.25, 0.5, 0.75, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32];

  // Opens a picture file in a preview tab (or shows its tab and reads the file again). Returns the tab or null.
  async function openImage(file) {
    let t = state.tabs.find((x) => x.path === file);
    if (t && t.dot) {
      return null;                           // (a dot tab of the file: showAsImage turns it into a picture tab first)
    }
    if (!t) {
      t = { path: file, image: null, zoom: null, view: null };
      if (!(await loadImage(t))) {
        return null;
      }
      state.tabs.push(t);
    } else {
      await loadImage(t);
    }
    activate(t);
    return t;
  }

  // Reads the tab's file again (after the dot editor wrote it, or on a new click). True when it could be read.
  async function loadImage(t) {
    const r = await S.readImage(t.path);
    if (!r || r.error) {
      appendOutput(`${rel(t.path)}: ${r ? r.error : '그림을 읽지 못했습니다'}\n`, 'stderr');
      showPanel('output');
      return false;
    }
    const img = new Image();
    img.src = r.dataUrl;
    try {
      await img.decode();
    } catch (e) {
      appendOutput(`${rel(t.path)}: 그림을 풀지 못했습니다\n`, 'stderr');
      showPanel('output');
      return false;
    }
    t.image = { dataUrl: r.dataUrl, bytes: r.bytes, w: img.naturalWidth, h: img.naturalHeight };
    if (state.active === t) {
      showImage(t);
      updateStatus();
    }
    return true;
  }

  // The zoom that fits the picture in the view: whole steps up to 32 when it is small, a fraction when it is big.
  function fitZoom(t) {
    const box = $('image-box');
    const bw = Math.max(1, box.clientWidth - 24);
    const bh = Math.max(1, box.clientHeight - 24);
    const z = Math.min(bw / t.image.w, bh / t.image.h);
    return z >= 1 ? Math.min(32, Math.floor(z)) : z;
  }

  // Shows tab t's picture in place of the editor, or (t null) hides the picture view.
  function showImage(t) {
    const view = $('image-view');
    if (!t || !t.image) {
      view.hidden = true;
      $('editor').hidden = false;
      return;
    }
    $('editor').hidden = true;
    view.hidden = false;
    const im = t.image;
    const zoom = t.zoom || fitZoom(t);
    const img = $('image-img');
    if (img.getAttribute('src') !== im.dataUrl) {
      img.src = im.dataUrl;
    }
    img.style.width = `${Math.max(1, Math.round(im.w * zoom))}px`;
    img.style.height = `${Math.max(1, Math.round(im.h * zoom))}px`;
    const kb = im.bytes < 1024 ? `${im.bytes} B` : `${(im.bytes / 1024).toFixed(1)} KB`;
    $('image-info').textContent = `${baseName(t.path)} ·${im.w} × ${im.h} · ${kb}`;
    $('image-zoom').textContent = `${Math.round(zoom * 100)}%`;
    $('btn-image-edit').hidden = !/\.png$/i.test(t.path);
  }

  // dir > 0: the next bigger zoom step, < 0: the next smaller one, 0: fit to the view again
  function zoomImage(dir) {
    const t = state.active;
    if (!t || !t.image) {
      return;
    }
    if (dir === 0) {
      t.zoom = null;
    } else {
      const now = t.zoom || fitZoom(t);
      const steps = dir > 0 ? ZOOMS.filter((z) => z > now + 1e-9) : ZOOMS.filter((z) => z < now - 1e-9).reverse();
      if (steps.length) {
        t.zoom = steps[0];
      }
    }
    showImage(t);
  }

  // ---------------------------------------------------------------- shape tabs (a click on a name.shape.json in the tree)

  // A shape tab holds the editor's session of the file (t.shape): the model, its history and its view. The file is
  // written by the editor a moment after each change, so a shape tab is never dirty. Clicking a tab that is open
  // reads the file again when it was changed on the disk (and has no edit waiting to be written).
  async function openShape(file) {
    const have = state.tabs.find((x) => x.path === file);
    const r = await S.read(file);
    if (r.error) {
      appendOutput(`${file}: ${r.error}\n`, 'stderr');
      return have && have.shape ? (activate(have), have) : null;
    }
    const C = SofiaShapeCore;
    const blank = r.text.trim() === '';
    const parsed = blank ? { model: C.defaultModel() } : C.parseModel(r.text);
    if (have && have.shape) {
      if (!parsed.error && r.text !== have.shape.saved && !have.shape.dirty) {
        shapes().reload(have.shape, parsed.model, r.text);
      }
      activate(have);
      return have;
    }
    if (parsed.error) {
      appendOutput(`${rel(file)}: Shape 파일이 아니라서 글로 엽니다 (${parsed.error})\n`, 'stderr');
      showPanel('output');
      return openFile(file, { asText: true });
    }
    const t = { path: file, shape: shapes().session(file, parsed.model, r.text), view: null };
    state.tabs.push(t);
    activate(t);
    return t;
  }

  // Shows tab t's shape editor in place of the editor, or (t not a shape tab) hides it; leaving a shape writes it.
  function showShape(t) {
    const view = $('shape-view');
    if (!t || !t.shape) {
      if (shapeShown) {
        shapeShown = false;
        shapes().show(null);
      }
      view.hidden = true;
      return;
    }
    $('editor').hidden = true;
    view.hidden = false;
    shapeShown = true;
    shapes().show(t.shape);
  }

  // The new-shape dialog (도구 → 새 Shape 모양...): a name and a starting shape, then the file is made and opened.
  function openNewShapeModal() {
    if (!state.folder) {
      appendOutput('새 Shape 파일을 만들려면 먼저 폴더를 열어 주세요.\n', 'info');
      openPanelTab('output');
      return;
    }
    const C = SofiaShapeCore;
    const wrap = document.createElement('div');
    const note = document.createElement('div');
    note.textContent = `만들 위치: ${state.folder}`;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = '예: rock (rock.shape.json이 만들어지고, 내보내면 rock.sf)';
    inp.value = 'rock';
    const sel = document.createElement('select');
    for (const p of C.PRESETS) {
      sel.append(new Option(`시작 모양: ${p.label}`, p.id));
    }
    const err = document.createElement('div');
    err.className = 'modal-error';
    wrap.append(note, inp, sel, err);
    const submit = async () => {
      const raw = inp.value.trim().replace(/\.shape\.json$/i, '').replace(/\.json$/i, '');
      const tail = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
      if (!C.moduleNameOf(`${tail}.shape.json`)) {
        err.textContent = '이름은 영문 소문자로 시작하고 소문자·숫자·_ 로 24자까지여야 합니다(예: rock, big_star). 예약어도 안 됩니다.';
        inp.focus();
        return;
      }
      const r = await S.createFile(state.folder, `${raw}.shape.json`);
      if (r.error) {
        err.textContent = r.error;
        inp.focus();
        return;
      }
      const model = C.defaultModel();
      const preset = C.PRESETS.find((p) => p.id === sel.value);
      if (preset) {
        model.points = C.copyPoints(preset.points);
      }
      const w = await S.write(r.path, C.serialize(model), false);
      if (w && w.error) {
        err.textContent = w.error;
        return;
      }
      closeModal();
      await refreshTree();
      await openFile(r.path);
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    openModal({
      title: '새 Shape 모양',
      bodyEl: wrap,
      actions: [
        { label: '취소', onClick: closeModal },
        { label: '만들기', primary: true, onClick: submit },
      ],
    });
    inp.focus();
    inp.select();
  }

  // ---------------------------------------------------------------- ani tabs (a click on an ani-<name>.json in the tree)

  // An ani tab holds the editor's session of the file (t.ani): the model, its history, the playhead. The file and the class
  // module beside it are written by the editor a moment after each change, so an ani tab is never dirty. A tab that is
  // clicked again reads the file when it was changed on the disk (and has no edit waiting to be written).
  async function openAni(file) {
    const have = state.tabs.find((x) => x.path === file);
    const r = await S.read(file);
    if (r.error) {
      appendOutput(`${file}: ${r.error}\n`, 'stderr');
      return have && have.ani ? (activate(have), have) : null;
    }
    const C = SofiaCompCore;
    const name = C.moduleNameOf(file);
    const blank = r.text.trim() === '';
    const parsed = blank ? { model: C.defaultModel(name || 'ani', (await projectFps()) || 60) } : C.parseModel(r.text);
    if (parsed.model && name) {
      parsed.model.name = name;                // (the file's name is the module's name)
    }
    if (have && have.ani) {
      if (!parsed.error && r.text !== have.ani.saved && !have.ani.dirty) {
        comps().reload(have.ani, parsed.model, r.text);
      }
      activate(have);
      return have;
    }
    if (parsed.error) {
      appendOutput(`${rel(file)}: 복합개체 파일이 아니라서 글로 엽니다 (${parsed.error})\n`, 'stderr');
      showPanel('output');
      return openFile(file, { asText: true });
    }
    const t = { path: file, ani: comps().session(file, parsed.model, r.text), view: null };
    state.tabs.push(t);
    activate(t);
    return t;
  }

  // Shows tab t's ani editor in place of the editor, or (t not an ani tab) hides it; leaving an ani tab writes it.
  function showAni(t) {
    const view = $('comp-view');
    if (!t || !t.ani) {
      if (compShown) {
        compShown = false;
        comps().show(null);
      }
      view.hidden = true;
      return;
    }
    $('editor').hidden = true;
    view.hidden = false;
    compShown = true;
    comps().show(t.ani);
  }

  // The new-ani dialog (도구 → 새 복합개체...): a name; the folder ani/<name>/ with ani-<name>.json is made and opened.
  function openNewAniModal() {
    if (!state.folder) {
      appendOutput('새 복합개체를 만들려면 먼저 폴더를 열어 주세요.\n', 'info');
      openPanelTab('output');
      return;
    }
    const C = SofiaCompCore;
    const wrap = document.createElement('div');
    const note = document.createElement('div');
    note.textContent = `만들 위치: ${joinPath(state.folder, 'ani/<이름>/')} (ani-<이름>.json, <이름>.sf, 그림·도형 부속 파일)`;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = '예: hero';
    inp.value = 'hero';
    const err = document.createElement('div');
    err.className = 'modal-error';
    wrap.append(note, inp, err);
    const submit = async () => {
      const name = inp.value.trim();
      const bad = C.nameProblem(name, '이름');
      if (bad) {
        err.textContent = bad;
        inp.focus();
        return;
      }
      const r = await S.createFile(state.folder, `ani/${name}/ani-${name}.json`);
      if (r.error) {
        err.textContent = r.error;
        inp.focus();
        return;
      }
      const w = await S.write(r.path, C.serialize(C.defaultModel(name, (await projectFps()) || 60)), false);
      if (w && w.error) {
        err.textContent = w.error;
        return;
      }
      if (!state.project) {
        appendOutput(`참고: 열린 폴더에 main.sf가 없습니다. 복합개체는 main.sf가 있는 폴더 아래 ani/${name}/에 둡니다.\n`, 'info');
      }
      closeModal();
      await refreshTree();
      await openFile(r.path);
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    openModal({
      title: '새 복합개체',
      bodyEl: wrap,
      actions: [
        { label: '취소', onClick: closeModal },
        { label: '만들기', primary: true, onClick: submit },
      ],
    });
    inp.focus();
    inp.select();
  }

  // ---------------------------------------------------------------- dot tabs (a click on a name.png in the tree)

  const openingPng = new Map();

  // A dot tab holds the dot editor's session of the PNG (t.dot): the picture, its frames and animations, its history and
  // its view. The file is written by Ctrl+S (the tab shows ● until then); a draft of unsaved work is kept aside.
  // opts.force: open a PNG that would be shown as a picture (the ✎ 편집 button of the picture tab).
  async function openPng(file, opts = {}) {
    const key = file.toLowerCase();
    const force = !!opts.force;
    const inflight = openingPng.get(key);
    if (inflight) {
      if (inflight.force || !force) {
        return inflight.promise;
      }
      await inflight.promise.catch(() => null);
      return openPng(file, opts);
    }
    const work = (async () => {
      const have = state.tabs.find((x) => x.path === file) || null;
      if (have && have.dot) {
        await checkDotExternal(have);
        if (!state.tabs.includes(have) || (have.dot && have.dot.closed)) {
          return null;
        }
        activate(have);
        return have;
      }
      if (have && have.image && !force) {
        return openImage(file);              // (it is shown as a picture, a click goes on showing it)
      }
      const replacingImage = !!(have && have.image && force);
      const r = await S.dotOpen(file);
      // BUG-12: re-validate tab existence and current index after await (prevent clobbering another tab or reviving closed tab)
      if (replacingImage && !state.tabs.includes(have)) {
        return null;
      }
      if (!r || r.error) {
        appendOutput(`${r ? r.error : file}\n`, 'stderr');
        if (have) {
          return state.tabs.includes(have) ? have : null;
        }
        return openImage(file);
      }
      if (!force && !SofiaDotEditor.canOpen(r)) {
        if (r.interlace === 1 || r.w > 2048 || r.h > 2048) {
          const why = r.interlace === 1 ? '인터레이스 PNG' : `${r.w} × ${r.h} 크기(2048점 초과)`;
          appendOutput(`${rel(file)}: ${why}이라 게임(pixel.Image)에서 직접 읽을 수 없습니다. ✎ 편집으로 열어 저장하면 일반 형식으로 변환됩니다.\n`, 'info');
        } else {
          appendOutput(`${rel(file)}: ${r.w} × ${r.h}의 큰 그림이라 편집기 대신 그림으로 엽니다. 편집하려면 위쪽의 ✎ 편집을 누르세요.\n`, 'info');
        }
        return openImage(file);
      }
      const curTab = replacingImage ? have : (state.tabs.find((x) => x.path === file) || null);
      if (curTab && curTab.dot) {
        activate(curTab);
        return curTab;
      }
      const t = { path: file, dot: dots().session(file, r, { mtime: r.mtime, draftAt: r.draft ? r.draft.savedAt : 0 }), view: null };
      if (curTab) {
        const curIdx = state.tabs.indexOf(curTab);
        if (curIdx >= 0) {
          state.tabs[curIdx] = t;            // the picture tab becomes a dot tab, in its current place
          if (state.active === curTab) {
            state.active = null;
          }
        } else if (replacingImage) {
          dots().discard(t.dot);
          return null;
        } else {
          state.tabs.push(t);
        }
      } else {
        state.tabs.push(t);
      }
      activate(t);
      return t;
    })();
    const entry = { force, promise: work };
    openingPng.set(key, entry);
    try {
      return await work;
    } finally {
      if (openingPng.get(key) === entry) {
        openingPng.delete(key);
      }
    }
  }

  // The file changed on the disk since the tab read it (the dot editor of another program, the AI, git): a tab without
  // changes reads it again, one with changes says so and keeps its own. (BUG-05 & N1: re-checks after every await)
  async function checkDotExternal(t) {
    const sess = t && t.dot;
    if (!sess || sess.createOnly || sess.checking || sess.writing || sess.writePromise || sess.closed || sess.moving) {
      return;
    }
    sess.checking = true;
    const reqSeq = (sess.extSeq = (sess.extSeq || 0) + 1);
    const changesAtStart = sess.pic.changes;
    try {
      const st = await S.dotStat(t.path);
      if (sess.closed || sess.moving || t.dot !== sess || sess.writing || sess.writePromise || sess.extSeq !== reqSeq) {
        return;
      }
      if (st.missing || st.mtime === sess.mtime) {
        return;
      }
      if (dots().isDirty(sess) || sess.pic.changes !== changesAtStart) {
        if (!sess.noted) {
          sess.noted = true;
          appendOutput(`${rel(t.path)}: 디스크의 파일이 바뀌었지만 이 탭에 저장하지 않은 고침이 있어 그대로 둡니다. 저장하면 디스크의 내용을 덮어씁니다.\n`, 'info');
        }
        return;
      }
      const r = await S.dotOpen(t.path);
      if (!r || r.error || !state.tabs.includes(t) || t.dot !== sess || sess.closed || sess.moving) {
        return;
      }
      if (sess.writing || sess.writePromise || sess.extSeq !== reqSeq) {
        return;
      }
      if (dots().isDirty(sess) || sess.pic.changes !== changesAtStart || r.mtime === sess.mtime) {
        if (dots().isDirty(sess) && r.mtime !== sess.mtime && !sess.noted) {
          sess.noted = true;
          appendOutput(`${rel(t.path)}: 디스크의 파일이 바뀌었지만 이 탭에 저장하지 않은 고침이 있어 그대로 둡니다. 저장하면 디스크의 내용을 덮어씁니다.\n`, 'info');
        }
        return;
      }
      sess.noted = false;
      dots().reload(sess, r, r.mtime);
      appendOutput(`${rel(t.path)}: 디스크에서 바뀐 파일을 다시 읽었습니다.\n`, 'info');
    } finally {
      sess.checking = false;
    }
  }

  // Shows tab t's dot editor in place of the editor, or (t not a dot tab) hides it.
  function showDot(t) {
    const view = $('dot-view');
    if (!t || !t.dot) {
      if (dotShown) {
        dotShown = false;
        dots().show(null);
      }
      view.hidden = true;
      return;
    }
    $('editor').hidden = true;
    view.hidden = false;
    dotShown = true;
    dots().show(t.dot);
  }

  // The picture tab of a PNG the dot editor has open (its 이미지로 보기): the dot tab goes (asking when it has changes)
  async function showAsImage(file) {
    const i = state.tabs.findIndex((x) => x.path === file && x.dot);
    if (i < 0) {
      return openImage(file);
    }
    const t = state.tabs[i];
    if (isDirty(t) && !window.confirm(`${t.path}\n\n저장하지 않은 변경이 있습니다. 저장하지 않고 그림으로 볼까요?`)) {
      return null;
    }
    dots().discard(t.dot);
    state.tabs.splice(i, 1);
    if (state.active === t) {
      state.active = null;
      showDot(null);
    }
    const img = { path: file, image: null, zoom: null, view: null };
    if (!(await loadImage(img))) {
      renderTabs();
      return null;
    }
    state.tabs.splice(Math.min(i, state.tabs.length), 0, img);
    activate(img);
    return img;
  }

  // Snapshot a Picture's current frame into a PNG data URL for the AI when editing: scaled up,
  // transparent points as a gray checkerboard and a grid (every point, stronger every 8) to count by.
  function pictureDataUrl(pic) {
    const scale = Math.max(1, Math.min(16, Math.floor(512 / Math.max(pic.w, pic.h))));
    const cv = document.createElement('canvas');
    cv.width = pic.w * scale;
    cv.height = pic.h * scale;
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    const half = scale >> 1;
    for (let y = 0; y < pic.h; y++) {
      for (let x = 0; x < pic.w; x++) {
        const c = pic.get(x, y);
        const px = x * scale, py = y * scale;
        g.fillStyle = c || '#c8c8c8';
        g.fillRect(px, py, scale, scale);
        if (!c && half) {
          g.fillStyle = '#eeeeee';
          g.fillRect(px, py, half, half);
          g.fillRect(px + half, py + half, scale - half, scale - half);
        }
      }
    }
    if (scale >= 6) {
      for (let x = 1; x < pic.w; x++) {
        g.fillStyle = x % 8 ? 'rgba(0, 0, 0, 0.16)' : 'rgba(0, 0, 0, 0.5)';
        g.fillRect(x * scale, 0, 1, cv.height);
      }
      for (let y = 1; y < pic.h; y++) {
        g.fillStyle = y % 8 ? 'rgba(0, 0, 0, 0.16)' : 'rgba(0, 0, 0, 0.5)';
        g.fillRect(0, y * scale, cv.width, 1);
      }
    }
    return cv.toDataURL('image/png');
  }

  // Each request has its own unsaved tab (or edits the active dot tab when `/dotmap edit ...`).
  // Nothing on disk is replaced or even created during playback. The first save uses exclusive creation.
  async function startDotDrawing({ argument, folder, signal, stop, provider }) {
    const activeDotTab = state.active && state.active.dot && !state.active.dot.pending && !state.active.dot.drawing
      ? state.active : null;
    const req = window.SofiaDotAI.request(argument, { editPic: activeDotTab ? activeDotTab.dot.pic : null });
    const { w, h, prompt, edit: isEdit, expected, notice } = req;
    let name, file, sess, tab, extraImages = [];
    if (isEdit && activeDotTab) {
      tab = activeDotTab;
      sess = tab.dot;
      file = tab.path;
      name = baseName(file).replace(/\.png$/i, '');
      extraImages = [pictureDataUrl(sess.pic)];
    } else {
      const entries = await S.list(folder);
      if (entries.error) throw new Error(entries.error);
      signal.throwIfAborted();
      const taken = new Set(entries.map(e => e.name.toLowerCase()));
      for (let i = 1; ; i++) {
        name = `dotmap${i}`;
        file = joinPath(folder, name + '.png');
        if (taken.has(name + '.png') || taken.has(name + '.sf')) continue;
        const stat = await S.dotStat(file);
        signal.throwIfAborted();
        if (stat.error) throw new Error(stat.error);
        if (stat.missing && !stat.draft && !state.tabs.some(t => t.path.toLowerCase() === file.toLowerCase())) break;
      }
      const meta = JSON.stringify({ v: 1, fw: w, fh: h, n: 1, cols: 1 });
      sess = dots().session(file, { w, h, meta, rgba: new Uint8Array(w * h * 4) });
      tab = { path: file, dot: sess, view: null };
      sess.createOnly = true;
    }
    const pic = sess.pic;
    const mark = pic.mark();                    // the whole drawing becomes one undo step after it
    const drawing = new window.SofiaDotAI.Drawing(pic, {
      onFrameChange: () => dots().syncFrames(sess),
      guardFill: !isEdit,
    });
    const afterEnd = provider === 'codex';      // Codex sends its answer only when it is finished
    const bar = document.createElement('div');
    bar.id = 'dot-ai';
    const info = document.createElement('span');
    const progWrap = document.createElement('div');
    progWrap.className = 'dot-ai-progress';
    const progFill = document.createElement('div');
    progFill.className = 'dot-ai-progress-fill';
    progWrap.append(progFill);
    const stagesEl = document.createElement('div');
    stagesEl.className = 'dot-ai-stages';
    const started = performance.now();
    bar.append(info, progWrap, stagesEl);
    function button(label, click) {
      const b = document.createElement('button');
      b.className = 'tb-btn';
      b.textContent = label;
      b.onclick = click;
      bar.append(b);
      return b;
    }
    let paused = false, speed = 1, fast = false, kept = false, incompleteEnd = false;
    let frame = 0, last = 0, credit = 0, holdUntil = 0, catchUp = 0, shownPct = 0, stagesKey = '', armTimer = 0;
    let complete, reject, partialMsg = '';
    let keepBtn;
    const waitText = (isEdit ? 'AI가 수정안을 구상하는 중…' : 'AI가 그림을 구상하는 중…') +
      (afterEnd ? ' (Codex는 답을 다 쓴 뒤 한 번에 그립니다)' : '');
    const drawingState = { bar, stop, waitingFirst: true, waitText };

    // the chips are made again only when a stage is added or reached
    function renderStages() {
      const stages = drawing.stages;
      const finished = !!complete && drawing.waiting;
      const key = `${stages.join('\u0001')}|${drawing.stageIndex}|${finished}`;
      if (key === stagesKey) return;
      stagesKey = key;
      stagesEl.hidden = !stages.length;
      stagesEl.textContent = '';
      stages.forEach((stName, idx) => {
        const chip = document.createElement('span');
        const done = idx < drawing.stageIndex || finished;
        const cur = idx === drawing.stageIndex && !finished;
        chip.className = 'dot-ai-chip' + (done ? ' done' : cur ? ' cur' : '');
        chip.textContent = (done ? '✓ ' : cur ? '▷ ' : '') + stName;
        stagesEl.append(chip);
      });
    }

    function progress() {
      const elapsed = Math.floor((performance.now() - started) / 1000);
      const status = paused ? '일시정지' : complete ? '재생 중' : drawing.total ? '수신 중'
        : afterEnd ? 'Codex 응답 대기(끝난 뒤 재생)' : '첫 명령 대기';
      const frameInfo = pic.count() > 1 ? ` · 프레임 ${pic.cur + 1}/${pic.count()}` : '';
      const skipInfo = drawing.skipped ? ` · ⚠ ${drawing.skipped}개 건너뜀` : '';
      const detail = drawing.commands.length
        ? `${drawing.stage} · ${drawing.count}점${frameInfo} · 명령 ${Math.min(drawing.next, drawing.commands.length)}/${drawing.commands.length}${skipInfo}`
        : `${w}×${h} · ${elapsed}초`;
      info.textContent = `${detail} · ${status}`;
      info.title = drawing.warnings.join('\n');
      drawingState.waitingFirst = drawing.count === 0 && !drawing.commands.length;
      // Until the answer is over its length is unknown: count on the expected number of commands,
      // and never let the bar go back.
      const total = complete || drawing.ended ? drawing.commands.length : Math.max(drawing.commands.length, expected);
      const pct = complete && drawing.waiting ? 100 : total ? Math.round((drawing.next / total) * 100) : 0;
      shownPct = Math.max(shownPct, Math.min(100, pct));
      progFill.style.width = `${shownPct}%`;
      progWrap.classList.toggle('indeterminate', !drawing.commands.length && !paused);
      if (keepBtn) keepBtn.disabled = drawing.count === 0;
      renderStages();
    }

    // what was skipped, for the closing message
    function skippedNote() {
      if (!drawing.skipped) return '';
      return ` · ⚠ 명령 ${drawing.skipped}개 건너뜀(${drawing.warnings[0] || ''})`;
    }

    // stops the playback and makes everything drawn one undo step
    function commitAndFinish(msg) {
      clearInterval(clock);
      clearTimeout(armTimer);
      cancelAnimationFrame(frame);
      frame = 0;
      if (pic.isRecording()) pic.commit();
      pic.groupSince(mark);
      dots().finishDrawing(sess);
      return msg;
    }

    // Something went wrong mid-drawing: keep what is drawn (the user decides) rather than
    // throwing it away; with nothing drawn yet it is an ordinary failure.
    function fail(err) {
      if (kept || signal.aborted) return;
      if (drawing.count === 0 && drawing.frameOps === 0) {
        stop(err);
        return;
      }
      kept = true;
      partialMsg = commitAndFinish({
        text: `⚠ ${name}.png · ${err.message} · ${drawing.count}점까지 남겼습니다${skippedNote()} · Ctrl+S로 저장하세요.`,
        level: 'warn',
      });
      if (complete) complete(partialMsg);
      else stop(undefined, { keepPartial: true });
    }

    const pause = button('일시정지', () => {
      paused = !paused;
      pause.textContent = paused ? '계속' : '일시정지';
      last = 0;
      progress();
      schedule();
    });
    const rate = button('1×', () => {
      speed = speed === 1 ? 2 : speed === 2 ? 4 : 1;
      rate.textContent = speed + '×';
    });
    button('즉시 완성', () => {
      fast = true;
      paused = false;
      pause.disabled = rate.disabled = true;
      schedule();
    });
    keepBtn = button('여기까지 적용', () => {
      if (drawing.count === 0) return;
      kept = true;
      partialMsg = commitAndFinish(`✓ ${name}.png · ${drawing.count}점까지 유지했습니다${skippedNote()} · Ctrl+S로 저장하세요.`);
      if (complete) complete(partialMsg);
      else stop(undefined, { keepPartial: true });
    });
    keepBtn.title = '지금까지 그려진 점만 남기고 종료합니다';
    keepBtn.disabled = true;
    // (kept last: a new picture with points asks once more before it is thrown away)
    const cancelBtn = button('취소', () => {
      if (!isEdit && drawing.count > 0 && !cancelBtn.dataset.armed) {
        cancelBtn.dataset.armed = '1';
        cancelBtn.textContent = '정말 버릴까요?';
        cancelBtn.classList.add('dot-ai-danger');
        armTimer = setTimeout(() => {
          delete cancelBtn.dataset.armed;
          cancelBtn.textContent = '취소';
          cancelBtn.classList.remove('dot-ai-danger');
        }, 3000);
        return;
      }
      clearTimeout(armTimer);
      stop();
    });
    cancelBtn.title = isEdit ? 'AI가 바꾼 점을 모두 되돌립니다' : '그리던 새 그림을 버리고 탭을 닫습니다';
    progress();
    const clock = setInterval(() => {
      progress();
      if (drawingState.waitingFirst && state.active === tab) dots().invalidate();
    }, 1000);

    function schedule() {
      if (!frame && !paused && !kept && !signal.aborted && (!drawing.waiting || complete)) {
        frame = requestAnimationFrame(tick);
      }
    }
    function tick(now) {
      frame = 0;
      if (signal.aborted || paused || kept) return;
      if (sess.closed || sess.path !== file || state.folder !== folder || !state.tabs.includes(tab)) {
        stop();
        return;
      }
      if (!fast && now < holdUntil) {
        last = now;
        schedule();
        return;
      }
      try {
        const dt = last ? Math.min(now - last, 50) : 16;
        last = now;
        // Once the whole answer is here, the rest is drawn within a few seconds whatever its size.
        credit += dt * Math.max(Math.max(45, w * h / 6) * speed, catchUp) / 1000;
        const budget = fast ? 8192 : Math.floor(credit);
        const beforeCount = drawing.count;
        const hitStage = drawing.step(budget, !fast);
        const used = drawing.count - beforeCount;
        credit = fast ? 0 : Math.max(0, credit - used);
        if (hitStage) holdUntil = now + 240 / speed;
        sess.hover = drawing.cursor || null;
        if (state.active === tab) dots().invalidate();
        progress();
        if (drawing.waiting && complete) {
          const changed = pic.isRecording() ? pic.commit() : 0;
          if (!changed && drawing.count === 0 && drawing.frameOps === 0) {
            throw new Error('그림에 표시할 점이 없습니다.');
          }
          const suffix = incompleteEnd ? ' (종료 표시 없이 마무리됨 · Ctrl+S로 저장하세요.)' : ' · Ctrl+S로 저장하세요.';
          const frameNote = pic.count() > 1 ? ` · ${pic.count()}프레임` : '';
          const text = commitAndFinish(`✓ ${name}.png · ${w}×${h}${frameNote}${skippedNote()}${suffix}`);
          complete(drawing.skipped ? { text, level: 'warn' } : text);
          return;
        }
        schedule();
      } catch (err) {
        fail(err);
      }
    }

    sess.drawing = drawingState;
    pic.begin();
    signal.addEventListener('abort', () => {
      if (kept) return;
      clearInterval(clock);
      clearTimeout(armTimer);
      cancelAnimationFrame(frame);
      frame = 0;
      if (isEdit) {
        if (pic.isRecording()) pic.commit();
        pic.undoTo(mark);
        dots().finishDrawing(sess);
      } else {
        dots().finishDrawing(sess);
        if (!tab._closing) ide.closeTab(tab, { force: true });
      }
      if (reject) reject(new Error('그리기를 취소했습니다.'));
    }, { once: true });
    if (!isEdit) {
      state.tabs.push(tab);
      activate(tab);
    } else {
      dots().show(sess);
      dots().invalidate();
    }
    return {
      prompt,
      fast: true,
      images: extraImages,
      notice,
      write(text, whole, id) {
        if (kept) return;
        try {
          drawing.write(text, whole, id);
        } catch (err) {
          fail(err);                         // (an answer too long: what is drawn stays)
          return;
        }
        progress();
        schedule();
      },
      finish() {
        if (kept && partialMsg) return partialMsg;
        let res;
        try {
          res = drawing.seal({ allowIncomplete: true });
        } catch (err) {
          if (drawing.count === 0) throw err;
          // nothing more can be drawn, but what is on the canvas stays
          res = { incomplete: true };
        }
        incompleteEnd = !!res.incomplete;
        catchUp = drawing.estimateRemaining() / 2.5;
        return new Promise((resolve, rejectDrawing) => {
          complete = resolve;
          reject = rejectDrawing;
          schedule();
        });
      },
      keepPartial() {
        return partialMsg || `✓ ${name}.png · ${drawing.count}점까지 유지했습니다 · Ctrl+S로 저장하세요.`;
      },
    };
  }

  // The new-picture dialog (도구 → 새 도트 그림...): a name and a size, then the PNG is made and opened.
  function openNewDotModal() {
    if (!state.folder) {
      appendOutput('새 도트 그림을 만들려면 먼저 폴더를 열어 주세요.\n', 'info');
      openPanelTab('output');
      return;
    }
    const D = SofiaDotCore;
    const wrap = document.createElement('div');
    const note = document.createElement('div');
    note.textContent = `만들 위치: ${state.folder}`;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = '예: hero (hero.png가 만들어지고, 내보내면 hero.sf)';
    inp.value = 'hero';
    const sizes = document.createElement('div');
    sizes.className = 'modal-path-row';
    const mkNum = (v) => {
      const n = document.createElement('input');
      n.type = 'number';
      n.min = '1';
      n.max = String(D.MAX_SIZE);
      n.value = String(v);
      n.style.width = '70px';
      return n;
    };
    const nw = mkNum(16);
    const nh = mkNum(16);
    sizes.append('가로', nw, '세로', nh, '점');
    const err = document.createElement('div');
    err.className = 'modal-error';
    wrap.append(note, inp, sizes, err);
    const submit = async () => {
      const raw = inp.value.trim().replace(/\.png$/i, '');
      const tail = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
      const why = D.nameProblem(tail);
      if (why) {
        err.textContent = `이름: ${why}`;
        inp.focus();
        return;
      }
      const w = Number(nw.value);
      const h = Number(nh.value);
      if (!(Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 && w <= D.MAX_SIZE && h <= D.MAX_SIZE)) {
        err.textContent = `크기는 가로·세로 1~${D.MAX_SIZE}의 정수입니다`;
        return;
      }
      const r = await S.createFile(state.folder, `${raw}.png`);
      if (r.error) {
        err.textContent = r.error;
        inp.focus();
        return;
      }
      const rgba = new Uint8Array(w * h * 4);
      const meta = JSON.stringify({ v: 1, fw: w, fh: h, n: 1, cols: 1 });
      const sv = await S.dotSave(r.path, w, h, rgba, meta);
      if (sv && sv.error) {
        err.textContent = sv.error;
        return;
      }
      closeModal();
      await refreshTree();
      await openFile(r.path, { force: true });
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    openModal({
      title: '새 도트 그림',
      bodyEl: wrap,
      actions: [
        { label: '취소', onClick: closeModal },
        { label: '만들기', primary: true, onClick: submit },
      ],
    });
    inp.focus();
    inp.select();
  }

  // ---------------------------------------------------------------- sound tabs (a click on a .wav / .mp3 / .ogg in the tree)

  // A sound tab shows a small player in place of the editor: one <audio> element (#audio-el) plays the tab shown, from a
  // blob: URL of the file's bytes (t.audio.url, freed with freeAudio when the tab closes or the file is read again).
  const audioState = { loop: false, volume: 0.8, dragging: false };

  function fmtTime(s) {
    if (!isFinite(s) || s < 0) {
      return '-:--';
    }
    const n = Math.floor(s);
    return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
  }

  // Opens a sound file in a player tab (or shows its tab and reads the file again). Returns the tab or null.
  async function openAudio(file) {
    let t = state.tabs.find((x) => x.path === file);
    if (!t) {
      t = { path: file, audio: null, view: null };
      if (!(await loadAudio(t))) {
        return null;
      }
      state.tabs.push(t);
    } else {
      await loadAudio(t);
    }
    activate(t);
    return t;
  }

  // Reads the tab's file (again, when it changed on the disk). True when it could be read and decoded.
  async function loadAudio(t) {
    const r = await S.readAudio(t.path);
    if (!r || r.error) {
      appendOutput(`${rel(t.path)}: ${r ? r.error : '소리를 읽지 못했습니다'}\n`, 'stderr');
      showPanel('output');
      return false;
    }
    if (t.audio && t.audio.mtime === r.mtime && t.audio.bytes === r.size) {
      return true;                      // the same file: keep playing
    }
    const url = URL.createObjectURL(new Blob([r.bytes], { type: r.type }));
    const probe = new Audio();
    probe.preload = 'metadata';
    const ok = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      probe.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve(true);
      };
      probe.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      probe.src = url;
    });
    const dur = probe.duration;
    probe.onloadedmetadata = probe.onerror = null;
    probe.removeAttribute('src');
    probe.load();
    if (!ok) {
      URL.revokeObjectURL(url);
      appendOutput(`${rel(t.path)}: 소리를 풀지 못했습니다(지원하지 않거나 깨진 파일)\n`, 'stderr');
      showPanel('output');
      return false;
    }
    freeAudio(t);
    t.audio = { url, type: r.type, bytes: r.size, mtime: r.mtime, dur };
    if (state.active === t) {
      showAudio(t);
      updateStatus();
    }
    return true;
  }

  // Lets go of tab t's sound: stops the player when it holds it, frees the blob: URL.
  function freeAudio(t) {
    if (!t.audio) {
      return;
    }
    const el = $('audio-el');
    if (el.dataset.url === t.audio.url) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      delete el.dataset.url;
      audioSync();
    }
    URL.revokeObjectURL(t.audio.url);
    t.audio = null;
  }

  // The button, the position and the time of the player, from the <audio> element.
  function audioSync() {
    const el = $('audio-el');
    const t = state.active;
    const dur = isFinite(el.duration) ? el.duration : (t && t.audio ? t.audio.dur : NaN);
    const btn = $('btn-audio-play');
    btn.textContent = el.paused ? '▶' : '⏸';
    btn.setAttribute('aria-label', el.paused ? '재생' : '멈춤');
    if (!audioState.dragging) {
      $('audio-seek').value = dur > 0 && isFinite(dur) ? Math.round(el.currentTime / dur * 1000) : 0;
    }
    $('audio-time').textContent = `${fmtTime(el.currentTime)} / ${fmtTime(dur)}`;
  }

  // Shows tab t's player in place of the editor, or (t not a sound tab) hides the player and stops the sound.
  function showAudio(t) {
    const view = $('audio-view');
    const el = $('audio-el');
    if (!t || !t.audio) {
      el.pause();
      view.hidden = true;
      return;
    }
    $('editor').hidden = true;
    view.hidden = false;
    if (el.dataset.url !== t.audio.url) {
      el.pause();
      el.dataset.url = t.audio.url;
      el.src = t.audio.url;
      el.loop = audioState.loop;
      el.volume = audioState.volume;
    }
    const a = t.audio;
    const kb = a.bytes < 1024 ? `${a.bytes} B` : a.bytes < 1048576 ? `${(a.bytes / 1024).toFixed(1)} KB` : `${(a.bytes / 1048576).toFixed(1)} MB`;
    const name = baseName(t.path);
    $('audio-info').textContent = `${name} · ${t.path.slice(t.path.lastIndexOf('.') + 1).toUpperCase()} · ${fmtTime(a.dur)} · ${kb}`;
    $('audio-info').title = t.path;
    audioSync();
  }

  function wireAudio() {
    const el = $('audio-el');
    const seek = $('audio-seek');
    for (const ev of ['play', 'pause', 'ended', 'timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'emptied']) {
      el.addEventListener(ev, audioSync);
    }
    el.addEventListener('error', () => {
      if (el.getAttribute('src')) {
        appendOutput(`${state.active ? rel(state.active.path) : '소리'}: 재생하지 못했습니다\n`, 'stderr');
        showPanel('output');
      }
    });
    el.volume = audioState.volume;
    $('audio-vol').value = String(Math.round(audioState.volume * 100));
    $('btn-audio-play').addEventListener('click', () => {
      if (!el.getAttribute('src')) {
        return;
      }
      if (el.paused) {
        el.play().catch((e) => {
          appendOutput(`재생하지 못했습니다: ${e.message}\n`, 'stderr');
          showPanel('output');
        });
      } else {
        el.pause();
      }
    });
    seek.addEventListener('pointerdown', () => { audioState.dragging = true; });
    seek.addEventListener('input', () => {
      if (isFinite(el.duration) && el.duration > 0) {
        el.currentTime = (seek.value / 1000) * el.duration;
      }
      audioSync();
    });
    const endDrag = () => {
      audioState.dragging = false;
      audioSync();
    };
    seek.addEventListener('change', endDrag);
    window.addEventListener('pointerup', () => audioState.dragging && endDrag());
    window.addEventListener('pointercancel', () => audioState.dragging && endDrag());
    $('audio-vol').addEventListener('input', (e) => {
      audioState.volume = e.target.value / 100;
      el.volume = audioState.volume;
    });
    $('btn-audio-loop').addEventListener('click', () => {
      audioState.loop = !audioState.loop;
      el.loop = audioState.loop;
      $('btn-audio-loop').classList.toggle('on', audioState.loop);
    });
  }

  // ---------------------------------------------------------------- what this plugin gives the page

  // The tab kinds: what a tab holds besides a text (t.image, t.audio, t.shape, t.dot, t.ani), in the order the page asks them.
  //   show(t)       shows the view for the active tab t, or hides it (t is null, or a tab of another kind)
  //   isDirty(t), save(t), saveAlways, onClose(t), afterClose(t), beforeUnload(t), onFocus(t), refocus(t), status(t), reload(t): see renderer.js
  ide.registerTabKind({
    id: 'image',
    field: 'image',
    show: showImage,
    status: (t) => `그림 ${t.image.w} × ${t.image.h}`,
    reload: (t) => loadImage(t),
  });
  ide.registerTabKind({
    id: 'audio',
    field: 'audio',
    show: showAudio,
    status: (t) => `소리 ${fmtTime(t.audio.dur)}`,
    reload: (t) => loadAudio(t),
    afterClose: (t) => freeAudio(t),
  });
  const hasSaveBeforeClose = !!(ide.caps && ide.caps.saveBeforeClose);
  ide.registerTabKind({
    id: 'shape',
    field: 'shape',
    show: showShape,
    status: () => 'Shape 편집기 (자동 저장)',
    saveAlways: true,
    isDirty: (t) => !!(t.shape && (t.shape.dirty || (hasSaveBeforeClose && (t.shape.timer || t.shape.writing)))),
    editSeq: (t) => (t.shape ? `${t.shape.cur}|${t.shape.dirty}` : ''),
    setMoving: (t, on) => { if (shapeEd) shapeEd.setMoving(t.shape, on); else if (t.shape) t.shape.moving = !!on; },
    repath: (t, p) => { shapes().repath(t.shape, p); },
    save: (t) => shapes().saveSession(t.shape),
    onClose: (t) => {
      // BUG-13: new IDE already ran save() before confirm; never re-save when user chose "close without saving"
      if (hasSaveBeforeClose) {
        if (shapeEd) {
          shapeEd.discard(t.shape);
        } else if (t.shape) {
          clearTimeout(t.shape.timer);
          t.shape.timer = 0;
          t.shape.closed = true;
        }
        return;
      }
      return shapes().saveSession(t.shape);
    },
    beforeUnload: (t) => {
      if (shapeEd) {
        shapeEd.saveSession(t.shape);
      }
    },
  });
  ide.registerTabKind({
    id: 'dot',
    field: 'dot',
    show: showDot,
    status: () => '도트 편집기 (Ctrl+S 저장)',
    isDirty: (t) => !!dotEd && dotEd.isDirty(t.dot),
    editSeq: (t) => (t.dot ? t.dot.pic.changes : 0),
    setMoving: (t, on) => { if (dotEd) dotEd.setMoving(t.dot, on); else if (t.dot) t.dot.moving = !!on; },
    repath: (t, p) => { dots().repath(t.dot, p); },
    save: (t) => dots().saveSession(t.dot),  // the PNG (and its animations, in its own chunk)
    onClose: (t) => {
      if (t.dot.drawing) t.dot.drawing.stop();
      dots().discard(t.dot);                 // (changes the user chose to drop: the draft goes too)
    },
    beforeUnload: (t) => {
      if (dotEd) {
        dotEd.flush(t.dot);                  // (the draft of unsaved work is written before the window goes)
      }
    },
    onFocus: (t) => {
      checkDotExternal(t);                   // back in the window: the PNG is read again when another program changed it
    },
    refocus: () => {
      if (!dotEd) {
        return false;
      }
      const c = dotEd.canvas();
      if (c && !$('dot-view').hidden) {
        c.focus({ preventScroll: true });
      }
      return true;
    },
  });
  ide.registerTabKind({
    id: 'ani',
    field: 'ani',
    show: showAni,
    status: () => '복합개체 편집기 (자동 저장)',
    saveAlways: true,
    isDirty: (t) => !!(t.ani && (t.ani.dirty || t.ani.exportOk === false || (hasSaveBeforeClose && (t.ani.timer || t.ani.writing)))),
    editSeq: (t) => (t.ani ? `${t.ani.cur}|${t.ani.dirty}|${t.ani.exportOk}` : ''),
    setMoving: (t, on) => { if (compEd) compEd.setMoving(t.ani, on); else if (t.ani) t.ani.moving = !!on; },
    repath: (t, p) => { comps().repath(t.ani, p); },
    save: (t) => comps().saveSession(t.ani),
    onClose: (t) => {
      // BUG-13: new IDE already ran save() before confirm; never re-save when user chose "close without saving"
      if (hasSaveBeforeClose) {
        if (compEd) {
          compEd.discard(t.ani);
        } else if (t.ani) {
          clearTimeout(t.ani.timer);
          t.ani.timer = 0;
          t.ani.closed = true;
        }
        return;
      }
      return comps().saveSession(t.ani);
    },
    beforeUnload: (t) => {
      if (compEd) {
        compEd.saveSession(t.ani);           // (what waits is written before the window goes)
      }
    },
  });

  // The file handlers: which tab a file opens in (the first that claims it; the page opens a text tab when none does).
  // A shape or ani file that is open as a text tab stays so (opts.asText, or its text tab).
  const tabOf = (file) => state.tabs.find((t) => t.path === file);
  ide.registerFileHandler({
    id: 'png',
    test: (file, opts) => /\.png$/i.test(file) && !opts.asImage,
    title: '누르면 도트 편집기에서 열립니다',
    open: (file, opts) => openPng(file, opts),       // a PNG opens in the dot editor, unless it is not a picture to edit
  });
  ide.registerFileHandler({ id: 'image', test: (file) => IMAGE_RE.test(file), open: (file) => openImage(file) });
  ide.registerFileHandler({ id: 'audio', test: (file) => AUDIO_RE.test(file), open: (file) => openAudio(file) });
  ide.registerFileHandler({
    id: 'ani',
    test: (file, opts) => ANI_RE.test(file) && !opts.asText && (!tabOf(file) || !!tabOf(file).ani),
    open: (file) => openAni(file),
  });
  ide.registerFileHandler({
    id: 'shape',
    test: (file, opts) => SHAPE_RE.test(file) && !opts.asText && (!tabOf(file) || !!tabOf(file).shape),
    open: (file) => openShape(file),
  });

  // the 도구 and Lib menus, before 예제
  ide.addMenu({
    id: 'tools',
    label: '도구',
    items: () => [
      {
        id: 'tools.newDot',
        label: '새 도트 그림...',
        shortcut: 'Ctrl+Shift+D',
        title: '새 PNG를 만들어 도트 편집기 탭에서 연다 (파일 창의 PNG를 눌러도 열린다)',
        enabled: !!state.folder,
        action: openNewDotModal,
      },
      { sep: true },
      {
        id: 'tools.newShape',
        label: '새 Shape 모양...',
        enabled: !!state.folder,
        action: openNewShapeModal,
      },
      {
        id: 'tools.newAni',
        label: '새 복합개체...',
        enabled: !!state.folder,
        action: openNewAniModal,
      },
    ],
  }, 'examples');
  ide.addMenu({
    id: 'lib',
    label: 'Lib',
    items: () => [
      { id: 'lib.pixelUi', label: 'pixel.ui', detail: '→ lib/ui', title: '위젯 라이브러리(메뉴, 버튼, 막대, 대화 상자)를 프로젝트의 lib/ui에 복사', enabled: !!state.folder, action: () => ide.copyLib('pixel.ui') },
    ],
  }, 'examples');

  // the new-project dialog's kinds besides the console one, and the note of a game that runs in a window
  ide.addProjectTemplate({ id: 'pixel', label: 'Pixel 게임 (main.sf + config.sf)', example: 'my-game' });
  ide.addAiPromptExample('공이 벽돌에 맞으면 소리가 나게 해 줘');
  if (ide.registerAiCommand) {
    ide.registerAiCommand('dotmap', startDotDrawing, {
      usage: '물고기를 32x32로 그려줘  |  edit 눈에 하이라이트 추가  |  new …',
      description: 'AI가 도트 편집기에 실시간으로 그림을 그리거나 열린 그림을 수정합니다 (멀티프레임 지원)',
      example: '/dotmap 물고기를 32x32로 그려줘',
    });
    ide.addAiPromptExample('/dotmap 물고기를 32x32로 그려줘');
  }
  ide.addRunNote('pixel', '(게임 창에서 실행 중. Esc나 창 닫기, 또는 Shift+F5로 끝낸다)\n');

  // the pixel module for completion: read from the host when the editor is there, joined to the standard library's list
  const px = { module: 'pixel', prefix: 'px', api: null };
  ide.hostApis.push(px);
  ide.onEditorReady(() => {
    S.pixelApi().then((r) => {
      px.api = r && r.api ? r.api : null;
      state.pixelApi = px.api;
      state.pixelApiError = r && r.error ? r.error : null;
      ide.joinLang();
    });
  });

  // the buttons and keys of the parts inserted above
  ide.addShortcut('Ctrl+Shift+KeyD', () => openNewDotModal(), ['Ctrl+Shift+D', '도트 편집기 실행']);
  $('btn-new-dot').addEventListener('click', openNewDotModal);
  $('btn-new-ani').addEventListener('click', openNewAniModal);
  $('btn-image-in').addEventListener('click', () => zoomImage(1));
  $('btn-image-out').addEventListener('click', () => zoomImage(-1));
  $('btn-image-fit').addEventListener('click', () => zoomImage(0));
  wireAudio();
  $('btn-image-edit').addEventListener('click', () => state.active && state.active.image && openFile(state.active.path, { force: true }));
  $('image-box').addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomImage(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
  window.addEventListener('resize', () => state.active && state.active.image && !state.active.zoom && showImage(state.active));

  // what the self-test (selftest.js) asks of these parts: window.ideTest has them
  Object.assign(ide.testHooks, {
    zoomImage, openNewShapeModal, openShape,
    shapeEditor: () => shapeEd,
    openNewAniModal, openAni,
    aniEditor: () => compEd,
    aniView: () => ({ hidden: $('comp-view').hidden, editorHidden: $('editor').hidden, tab: !!(state.active && state.active.ani), state: compEd ? compEd.state() : null }),
    openNewDotModal, openPng, checkDotExternal, dotEditor: () => dotEd,
    dotView: () => ({ hidden: $('dot-view').hidden, editorHidden: $('editor').hidden, imageHidden: $('image-view').hidden,
      audioHidden: $('audio-view').hidden, tab: !!(state.active && state.active.dot), state: dotEd ? dotEd.state() : null,
      tabs: state.tabs.map((t) => ({ path: t.path, kind: t.dot ? 'dot' : t.image ? 'image' : t.model ? 'text' : 'other', dirty: isDirty(t) })) }),
    shapeView: () => ({ hidden: $('shape-view').hidden, editorHidden: $('editor').hidden, imageHidden: $('image-view').hidden,
      audioHidden: $('audio-view').hidden, tab: !!(state.active && state.active.shape), state: shapeEd ? shapeEd.state() : null }),
    imageView: () => ({ hidden: $('image-view').hidden, editorHidden: $('editor').hidden, info: $('image-info').textContent,
      zoom: $('image-zoom').textContent, width: $('image-img').getBoundingClientRect().width,
      image: state.active && state.active.image ? { w: state.active.image.w, h: state.active.image.h, bytes: state.active.image.bytes } : null }),
    audioView: () => {
      const el = $('audio-el');
      return { hidden: $('audio-view').hidden, editorHidden: $('editor').hidden, imageHidden: $('image-view').hidden,
        info: $('audio-info').textContent, time: $('audio-time').textContent, playLabel: $('btn-audio-play').textContent,
        src: el.getAttribute('src'), duration: el.duration, paused: el.paused, loop: el.loop,
        tab: state.active && state.active.audio ? { bytes: state.active.audio.bytes, dur: state.active.audio.dur } : null };
    },
  });
}

window.SofiaIde.register({ id: 'pixel', setup: setupPixel });
