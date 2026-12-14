// Regression tests for Pixel IDE / Editor / PNG fixes (BUG-02~06, BUG-09, N1, N2, N5, N6, OPT-01, OPT-06)
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const D = require('../../app/dot-core.js');
const { decodePng, decodePngAsync, encodePng, encodePngAsync, crc32 } = require('../../app/png.js');
const { createPixelPlugin } = require('../../app/pixel-plugin.js');
const { fromCore } = require('./_sofia.js');

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function makeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------------- BUG-02 & N6: sheet layout invariants, round-trip, and legacy PNG recovery

test('BUG-02 & N6: sheetColumns / sheetProblem / parseMeta / framesFromRgba invariant across valid sizes', () => {
  const sizes = [1, 8, 16, 32, 64, 100, 128];
  const counts = [1, 2, 16, 17, 63, 64];
  let checked = 0;
  for (const fw of sizes) {
    for (const fh of sizes) {
      for (const n of counts) {
        const pic = new D.Picture(fw, fh);
        for (let k = 1; k < n; k++) pic.addFrame();
        for (const reqCols of [0, 1, 3, n]) {
          pic.columns = reqCols;
          const cols = D.sheetColumns(pic);
          const rows = Math.ceil(n / cols);
          const w = cols * fw;
          const h = rows * fh;
          assert.ok(w <= D.SHEET_MAX && h <= D.SHEET_MAX,
            `sheet exceeds 2048 for ${fw}x${fh} n=${n} reqCols=${reqCols}: ${w}x${h}`);
          assert.strictEqual(D.sheetProblem(w, h, fw, fh, n), null,
            `sheetProblem rejected valid sheet ${w}x${h} (${fw}x${fh} n=${n})`);
          const meta = D.parseMeta(D.metaOf(pic), w, h);
          assert.ok(meta && meta.fw === fw && meta.fh === fh && meta.n === n && meta.cols === cols,
            `parseMeta failed for ${fw}x${fh} n=${n} cols=${cols}`);
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked > 1000);
});

test('BUG-02 & N6: pixel round-trip and legacy broken PNG recovery (100x8x64, 16x16x64 3col, 16x128x17 1col, 128x128x64, 1x1x64)', () => {
  const cases = [
    { fw: 100, fh: 8, n: 64, cols: 0 },
    { fw: 16, fh: 16, n: 64, cols: 3 },
    { fw: 16, fh: 128, n: 17, cols: 1 },
    { fw: 128, fh: 128, n: 64, cols: 0 },
    { fw: 1, fh: 1, n: 64, cols: 0 },
  ];
  for (const c of cases) {
    const pic = new D.Picture(c.fw, c.fh);
    for (let k = 1; k < c.n; k++) pic.addFrame();
    pic.columns = c.cols;
    // Stamp unique pixel in frame 0 and last frame
    pic.select(0);
    pic.begin();
    pic.set(0, 0, '#123456');
    pic.commit();
    pic.select(c.n - 1);
    pic.begin();
    pic.set(c.fw - 1, c.fh - 1, '#abcdef');
    pic.commit();

    const sh = D.sheetRgba(pic);
    assert.ok(sh.w <= D.SHEET_MAX && sh.h <= D.SHEET_MAX, `${c.fw}x${c.fh}x${c.n} exceeded 2048: ${sh.w}x${sh.h}`);
    const pngBytes = encodePng(sh.w, sh.h, Buffer.from(sh.rgba), { [D.META_KEY]: D.metaOf(pic) });
    const dec = decodePng(pngBytes);
    const meta = D.parseMeta(dec.text[D.META_KEY], dec.w, dec.h);
    assert.ok(meta, `parseMeta returned null for ${c.fw}x${c.fh}x${c.n}`);
    const res = D.framesFromRgba(dec, { fw: meta.fw, fh: meta.fh, n: meta.n });
    assert.strictEqual(res.frames.length, c.n);
    assert.strictEqual(res.frames[0][0], '#123456');
    assert.strictEqual(res.frames[c.n - 1][c.fw * c.fh - 1], '#abcdef');
  }

  // Legacy broken PNGs that v0.1.1 saved and refused to reopen:
  // 1) 100x8x64 in 20x4 (2000x32, 80 cells, meta n=64)
  // 2) 16x16x64 in 3x22 (48x352, 66 cells, meta n=64)
  // 3) 16x128x17 in 1x17 (16x2176, height > 2048, meta n=17) -> must open and re-save within 2048!
  const legacy = [
    { w: 2000, h: 32, fw: 100, fh: 8, n: 64, cols: 20 },
    { w: 48, h: 352, fw: 16, fh: 16, n: 64, cols: 3 },
    { w: 16, h: 2176, fw: 16, fh: 128, n: 17, cols: 1 },
  ];
  for (const lg of legacy) {
    const rgba = Buffer.alloc(lg.w * lg.h * 4);
    const metaStr = JSON.stringify({ v: 1, fw: lg.fw, fh: lg.fh, n: lg.n, cols: lg.cols });
    const bytes = encodePng(lg.w, lg.h, rgba, { [D.META_KEY]: metaStr }, { level: 1 });
    const dec = decodePng(bytes);
    const meta = D.parseMeta(dec.text[D.META_KEY], dec.w, dec.h);
    assert.ok(meta, `legacy ${lg.w}x${lg.h} parseMeta failed`);
    const res = D.framesFromRgba(dec, { fw: meta.fw, fh: meta.fh, n: meta.n });
    assert.strictEqual(res.frames.length, lg.n);
    const pic = new D.Picture(res.w, res.h);
    pic.load(res.w, res.h, res.frames, 'legacy', meta.anims, res.columns);
    const fixed = D.sheetRgba(pic);
    assert.ok(fixed.w <= D.SHEET_MAX && fixed.h <= D.SHEET_MAX,
      `re-saving legacy ${lg.w}x${lg.h} still exceeded 2048: ${fixed.w}x${fixed.h}`);
  }
});

// ---------------- BUG-03 & N5: Undo eviction (MAX_UNDO=200 and MAX_CELLS=2,000,000)

test('BUG-03 & N5: dirty state stays true after MAX_UNDO and MAX_CELLS eviction + full undo', () => {
  // (a) 201 edits -> 200 undos -> dirty must remain true
  const pic = new D.Picture(4, 4);
  pic.markSaved();
  assert.strictEqual(pic.isDirty(), false);
  for (let i = 0; i < 201; i++) {
    const c = `#${((i * 17 + 1) & 255).toString(16).padStart(2, '0')}0000`;
    pic.begin();
    pic.set(0, 0, c);
    pic.commit();
  }
  let undos = 0;
  while (pic.undo()) undos += 1;
  assert.strictEqual(undos, 200);
  assert.strictEqual(pic.canUndo(), false);
  assert.strictEqual(pic.get(0, 0), '#010000');
  assert.strictEqual(pic.isDirty(), true, 'BUG-03(a): pic differs from saved empty canvas yet isDirty() was false');

  // (b) Dynamic MAX_CELLS eviction path (128x128 frame = 16,384 cells per fill)
  const big = new D.Picture(128, 128);
  big.markSaved();
  const perEdit = 128 * 128;
  const editsToEvict = Math.floor(2000000 / perEdit) + 2; // dynamically computed from MAX_CELLS
  for (let k = 0; k < editsToEvict; k++) {
    const c = `#${((k * 19 + 5) & 255).toString(16).padStart(2, '0')}2233`;
    big.begin();
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) big.set(x, y, c);
    big.commit();
  }
  assert.ok(big._undo.length < editsToEvict, 'Expected MAX_CELLS eviction to drop oldest records');
  while (big.undo()) {}
  assert.strictEqual(big.isDirty(), true, 'BUG-03(b): MAX_CELLS eviction lost dirty state after full undo');

  // (c) Saving mid-history and redoing back matches saved state accurately
  big.redo();
  big.redo();
  const tok = big.stateToken();
  big.markSavedAt(tok);
  assert.strictEqual(big.isDirty(), false);
  big.undo();
  assert.strictEqual(big.isDirty(), true);
  big.redo();
  assert.strictEqual(big.isDirty(), false);
});

// ---------------- BUG-04: Undo or markDirty during async saveSession

test('BUG-04: stateToken / markSavedAt handles Undo, Redo, and markDirty during async save', () => {
  const pic = new D.Picture(8, 8);
  pic.markSaved();
  // User draws red pixel
  pic.begin();
  pic.set(1, 1, '#ff0000');
  pic.commit();
  assert.strictEqual(pic.isDirty(), true);

  // Save starts: capture state token of red pixel
  const savingTok = pic.stateToken();
  // Before save completes, user presses Undo (back to transparent)
  pic.undo();
  assert.strictEqual(pic.get(1, 1), null);
  // Save finishes writing RED to disk -> markSavedAt(savingTok)
  pic.markSavedAt(savingTok);
  // Disk has RED, editor has TRANSPARENT -> MUST be dirty!
  assert.strictEqual(pic.isDirty(), true, 'BUG-04: editor (transparent) differs from disk (red) but was marked clean');
  // Redo back to RED -> now matches disk -> clean!
  pic.redo();
  assert.strictEqual(pic.isDirty(), false, 'BUG-04: redoing back to saved state must be clean');

  // Now test markDirty() during save (non-undo mutation like draft recovery)
  const tok2 = pic.stateToken();
  pic.markDirty();
  pic.markSavedAt(tok2);
  assert.strictEqual(pic.isDirty(), true, 'BUG-04: markDirty() during save must prevent stale token from clearing dirty');
});

// ---------------- Minimal DOM + VM Harness to execute REAL editor/renderer code

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFakeEl(tag) {
  const listeners = new Map();
  const children = [];
  const classSet = new Set();
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children,
    childNodes: children,
    dataset: {},
    style: {},
    attributes: {},
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    width: 300,
    height: 150,
    offsetWidth: 300,
    offsetHeight: 150,
    scrollTop: 0,
    scrollLeft: 0,
    parentNode: null,
    classList: {
      add: (...cs) => cs.forEach((c) => classSet.add(c)),
      remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
      toggle: (c, f) => {
        const on = f === undefined ? !classSet.has(c) : !!f;
        if (on) classSet.add(c); else classSet.delete(c);
        return on;
      },
      contains: (c) => classSet.has(c),
    },
    set className(v) {
      classSet.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
    },
    get className() { return [...classSet].join(' '); },
    append: (...nodes) => {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          n.parentNode = el;
          children.push(n);
        }
      }
    },
    appendChild: (n) => {
      if (n && typeof n === 'object') {
        n.parentNode = el;
        children.push(n);
      }
      return n;
    },
    insertBefore: (n, ref) => {
      if (n && typeof n === 'object') {
        n.parentNode = el;
        const i = children.indexOf(ref);
        if (i >= 0) children.splice(i, 0, n);
        else children.push(n);
      }
      return n;
    },
    remove: () => {
      if (el.parentNode) {
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
      }
    },
    insertAdjacentHTML: () => {},
    get firstChild() { return children[0] || null; },
    get lastChild() { return children[children.length - 1] || null; },
    setAttribute: (k, v) => { el.attributes[k] = String(v); },
    getAttribute: (k) => el.attributes[k],
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const a = listeners.get(ev);
      if (a) {
        const i = a.indexOf(fn);
        if (i >= 0) a.splice(i, 1);
      }
    },
    dispatchEvent: () => true,
    focus: () => {},
    select: () => {},
    blur: () => {},
    pause: () => {},
    play: async () => {},
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 150, right: 300, bottom: 150 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    getContext: () => ({
      imageSmoothingEnabled: false,
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      font: '12px sans-serif',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      save() {}, restore() {}, clearRect() {}, fillRect() {}, strokeRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() {}, stroke() {},
      translate() {}, scale() {}, rotate() {}, setTransform() {}, setLineDash() {},
      drawImage() {}, putImageData() {}, fillText() {}, strokeText() {},
      measureText: () => ({ width: 20 }),
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    }),
    toDataURL: () => 'data:image/png;base64,',
  };
  return el;
}

function createPixelVmContext(overrides = {}) {
  const byId = new Map();
  const getEl = (id) => {
    if (!byId.has(id)) {
      const e = makeFakeEl(id.includes('canvas') ? 'canvas' : 'div');
      e.id = id;
      byId.set(id, e);
    }
    return byId.get(id);
  };
  const win = {
    SofiaIde: { plugins: [], register(p) { this.plugins.push(p); } },
    addEventListener: () => {},
    removeEventListener: () => {},
    confirm: overrides.confirm || (() => true),
    alert: () => {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    devicePixelRatio: 1,
    Image: class FakeImage { set src(v) { this._src = v; } },
    ImageData: class FakeImageData { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } },
    Option: function FakeOption(text, value) { const e = makeFakeEl('option'); e.textContent = text; e.value = value; return e; },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    navigator: { clipboard: { writeText: async () => {} } },
    ResizeObserver: class { observe() {} disconnect() {} },
    Blob,
    Uint8Array, Uint8ClampedArray, Uint32Array, Int32Array, Float32Array, ArrayBuffer,
    Map, Set, Promise, Date, Math, JSON, RegExp, Error, TypeError, Number, String, Boolean, Array, Object,
    parseInt, parseFloat, isNaN, isFinite,
    console,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  win.document = {
    createElement: (t) => makeFakeEl(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: getEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    body: makeFakeEl('body'),
    head: makeFakeEl('head'),
  };
  const ctx = vm.createContext(win);
  const appDir = path.join(__dirname, '..', '..', 'app');
  for (const file of ['dot-core.js', 'dot-anim.js', 'dot-editor.js', 'dot-ai.js', 'shape-core.js', 'shape-editor.js', 'comp-core.js', 'comp-editor.js', 'pixel-renderer.js']) {
    const code = fs.readFileSync(path.join(appDir, file), 'utf8');
    vm.runInContext(code, ctx, { filename: file });
  }
  return { ctx, win, getEl };
}

function setupPixelHarness(opts = {}) {
  const { ctx, win, getEl } = createPixelVmContext({ confirm: opts.confirm });
  const tabKinds = [];
  const fileHandlers = [];
  const outputs = [];
  const testHooks = {};
  const state = {
    folder: 'C:\\proj',
    project: 'C:\\proj\\main.sf',
    tabs: [],
    active: null,
  };
  const pluginFn = (opts.S && typeof opts.S.plugin === 'function') ? opts.S.plugin : (async () => ({}));
  const S = Object.assign({
    read: async () => ({ error: 'not mocked' }),
    write: async () => ({ ok: true }),
    list: async () => [],
    createFile: async () => ({ ok: true }),
    movePath: async (folder, from, toDir) => ({ path: path.join(toDir, path.basename(from)) }),
  }, opts.S || {}, {
    plugin: { invoke: pluginFn },
  });

  const kindOf = (t) => tabKinds.find((k) => t && t[k.field]);
  const isDirty = (t) => {
    const k = kindOf(t);
    if (k) return k.isDirty ? !!k.isDirty(t) : false;
    return !!t.dirty;
  };
  const activate = (t) => {
    state.active = t;
    for (const k of tabKinds) {
      if (k.show) k.show(t && t[k.field] ? t : null);
    }
  };
  const ide = {
    S,
    $: getEl,
    state,
    activate,
    appendOutput: (msg, kind) => outputs.push({ msg, kind }),
    closeModal: () => {},
    dialogOf: () => ({}),
    isDirty,
    openFile: async (p) => {
      const t = { path: p, openedByMock: true };
      state.tabs.push(t);
      state.active = t;
      return t;
    },
    openModal: () => {},
    openPanelTab: () => {},
    refreshTree: async () => {},
    rel: (p) => path.basename(p),
    renderTabs: () => {},
    save: async (t) => {
      const k = kindOf(t);
      if (k && k.save) return k.save(t);
      return true;
    },
    showPanel: () => {},
    updateStatus: () => {},
    copyLib: async () => {},
    joinLang: () => {},
    caps: opts.oldIde ? undefined : { saveBeforeClose: true },
    hostApis: [],
    testHooks,
    registerTabKind: (k) => { tabKinds.push(k); },
    registerFileHandler: (h) => { fileHandlers.push(h); },
    addProjectTemplate: () => {},
    addRunNote: () => {},
    addAiPromptExample: () => {},
    onEditorReady: () => {},
    addShortcut: () => {},
    addMenu: () => {},
    toolbarGroup: () => makeFakeEl('div'),
  };
  assert.strictEqual(win.SofiaIde.plugins.length, 1);
  win.SofiaIde.plugins[0].setup(ide);
  const byKind = (id) => tabKinds.find((k) => k.id === id);
  const byHandler = (id) => fileHandlers.find((h) => h.id === id);
  return { ctx, win, ide, state, S, outputs, tabKinds, fileHandlers, byKind, byHandler, kindOf, isDirty, activate };
}

// Extract and compile REAL save/saveAll/closeTab/closeAllTabs/moveInTree from sofia-ide/app/renderer.js
function loadRealIdeTabFunctions(env) {
  const ideRendererPath = path.resolve(__dirname, '..', '..', '..', '..', 'sofia-ide', 'app', 'renderer.js');
  const src = fs.readFileSync(ideRendererPath, 'utf8');
  const extract = (sig) => {
    const start = src.indexOf(sig);
    assert.ok(start >= 0, `Could not find ${sig} in sofia-ide/app/renderer.js`);
    let i = src.indexOf('{', src.indexOf(')', start));
    let depth = 0;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed brace for ${sig}`);
  };
  const bundle = [
    extract('async function save(t)'),
    extract('async function saveAll()'),
    extract('async function closeTab(t, opts = {})'),
    extract('async function moveInTree(from, toDir)'),
    extract('async function closeAllTabs()'),
    '({ save, saveAll, closeTab, moveInTree, closeAllTabs })',
  ].join('\n');
  const ctx = vm.createContext(Object.assign({
    LINE_END_PREF: 1,
    mdShown: { tab: null },
    editor: { setModel() {} },
    showMd() {},
    showKinds() {},
    renderTabs() {},
    updateStatus() {},
    showPanel() {},
    refreshTree: async () => {},
    rel: (p) => path.basename(p),
  }, env));
  return vm.runInContext(bundle, ctx, { filename: 'ide-renderer-extracted.js' });
}

// ---------------- BUG-05 & N1: Real async external PNG reload race & noted flag reset

test('BUG-05 & N1: real checkDotExternal never overwrites edits made during async dotOpen and resets noted after save', async () => {
  const w = 8, h = 8;
  const rgba1 = Buffer.alloc(w * h * 4, 0);
  const rgba2 = Buffer.alloc(w * h * 4, 255); // external disk edit: solid white
  const openGate = deferred();
  let openCalls = 0;
  let diskMtime = 100;

  const H = setupPixelHarness({
    S: {
      plugin: async (ch, ...args) => {
        if (ch === 'dot:open') {
          openCalls++;
          if (openCalls === 1) return { w, h, rgba: rgba1, meta: null, mtime: 100, draft: null, interlace: 0 };
          return openGate.promise;
        }
        if (ch === 'dot:stat') return { missing: false, mtime: diskMtime };
        if (ch === 'dot:save') return { ok: true, mtime: 300 };
        if (ch === 'dot:draftClear') return { ok: true };
        if (ch === 'dot:draftSave') return { ok: true };
        return { ok: true };
      },
    },
  });

  const pngPath = 'C:\\proj\\hero.png';
  const tab = await H.byHandler('png').open(pngPath, {});
  assert.ok(tab && tab.dot, 'dot tab should open');
  assert.strictEqual(tab.dot.pic.get(0, 0), null);

  // External file changes on disk (mtime 100 -> 200)
  diskMtime = 200;
  const checkPromise = H.byKind('dot').onFocus(tab);
  // Wait for dotStat to finish and enter delayed dotOpen
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(openCalls, 2, 'checkDotExternal should have called dotOpen');

  // While dotOpen is still awaiting, user paints red pixel at (0, 0)!
  tab.dot.pic.begin();
  tab.dot.pic.set(0, 0, '#ff0000');
  tab.dot.pic.commit();

  // Now delayed dotOpen finishes returning external white disk image
  openGate.resolve({ w, h, rgba: rgba2, meta: null, mtime: 200, draft: null, interlace: 0 });
  await checkPromise;
  await new Promise((r) => setTimeout(r, 15));

  // User edit MUST survive! External reload MUST NOT overwrite it!
  assert.strictEqual(tab.dot.pic.get(0, 0), '#ff0000', 'BUG-05: user edit during async dotOpen was overwritten!');
  assert.strictEqual(tab.dot.noted, true, 'BUG-05: external conflict should be noted once');

  // N1: saving resets sess.noted = false so future external changes notify again
  const savedOk = await H.byKind('dot').save(tab);
  assert.strictEqual(savedOk, true);
  assert.strictEqual(tab.dot.noted, false, 'N1: sess.noted must reset to false after successful save');
});

// ---------------- BUG-06 & N2: Real Shape/Comp save contract, saveAll, and comp exportOk retry

test('BUG-06 & N2: real Shape/Comp saveSession, IDE saveAll propagation, and Comp exportOk retry', async () => {
  let failShapeWrite = false;
  let failSfWrite = false;
  let sfWriteCount = 0;
  let confirmAnswer = true;

  const shapeFile = 'C:\\proj\\rock.shape.json';
  const aniFile = 'C:\\proj\\ani\\hero\\ani-hero.json';
  const sfExportFile = 'C:\\proj\\ani\\hero\\hero.sf';
  const shapeValidText = require('../../app/shape-core.js').serialize(require('../../app/shape-core.js').defaultModel());
  const aniValidText = require('../../app/comp-core.js').serialize(require('../../app/comp-core.js').defaultModel('hero', 60));

  const H = setupPixelHarness({
    confirm: () => confirmAnswer,
    S: {
      read: async (p) => {
        if (p === shapeFile) return { text: shapeValidText };
        if (p === aniFile) return { text: aniValidText };
        if (p === sfExportFile) return { error: 'ENOENT' };
        return { error: 'ENOENT' };
      },
      write: async (p) => {
        if (p === shapeFile && failShapeWrite) return { error: 'EACCES' };
        if (p === sfExportFile) {
          sfWriteCount++;
          if (failSfWrite) return { error: 'ENOSPC' };
        }
        return { ok: true };
      },
    },
  });

  const ideFns = loadRealIdeTabFunctions({
    S: H.S,
    state: H.state,
    kindOf: H.kindOf,
    isDirty: H.isDirty,
    activate: H.activate,
    appendOutput: H.ide.appendOutput,
    openFile: H.ide.openFile,
    window: H.win,
  });

  // 1. Shape: incomplete (<3 points) keeps dirty=true, notifies once, returns true (D1(a): does not block F5)
  const shTab = await H.byHandler('shape').open(shapeFile, {});
  shTab.shape.model.points = [[0, 0], [10, 0]]; // <3 points
  shTab.shape.dirty = true;
  assert.strictEqual(await H.byKind('shape').save(shTab), true, 'D1(a): incomplete shape must not block F5');
  assert.strictEqual(H.isDirty(shTab), true, 'BUG-06: incomplete shape must remain dirty');
  assert.strictEqual(shTab.shape.incompleteNoted, true);

  // 2. Shape: valid shape write failure MUST return false and fail IDE saveAll()!
  shTab.shape.model.points = [[0, 0], [20, 0], [10, 15]];
  shTab.shape.dirty = true;
  failShapeWrite = true;
  assert.strictEqual(await ideFns.saveAll(), false, 'BUG-06: IDE saveAll must return false when Shape write fails');
  assert.strictEqual(H.isDirty(shTab), true);
  failShapeWrite = false;
  assert.strictEqual(await ideFns.saveAll(), true, 'Shape saveAll should succeed once write succeeds');
  assert.strictEqual(H.isDirty(shTab), false);

  // 3. Comp (N2): JSON writes OK, .sf export fails -> returns false, dirty=true, retries .sf on next save!
  const aniTab = await H.byHandler('ani').open(aniFile, {});
  aniTab.ani.model.fps = 30;
  aniTab.ani.dirty = true;
  failSfWrite = true;
  assert.strictEqual(await ideFns.saveAll(), false, 'N2: saveAll must fail when .sf export fails');
  assert.strictEqual(aniTab.ani.exportOk, false);
  assert.strictEqual(H.isDirty(aniTab), true, 'N2: ani tab must report dirty while exportOk===false');
  const prevSfCalls = sfWriteCount;

  // Retry WITHOUT editing JSON again -> must retry .sf export and succeed!
  failSfWrite = false;
  assert.strictEqual(await ideFns.saveAll(), true, 'N2: retry saveAll must re-attempt .sf export and succeed');
  assert.strictEqual(sfWriteCount, prevSfCalls + 1, 'N2: .sf export must have been retried');
  assert.strictEqual(aniTab.ani.exportOk, true);
  assert.strictEqual(H.isDirty(aniTab), false);
});

// ---------------- BUG-12: Real async openPng stale index, closed tab, and concurrent dedup

test('BUG-12: openPng never clobbers another tab when image tab closes during await, handles index shift, and deduplicates concurrent opens', async () => {
  const w = 8, h = 8;
  const rgba = Buffer.alloc(w * h * 4, 255);
  let openGate = null;
  let dotOpenCalls = 0;

  const H = setupPixelHarness({
    S: {
      plugin: async (ch) => {
        if (ch === 'dot:open') {
          dotOpenCalls++;
          if (openGate) return openGate.promise;
          return { w, h, rgba, meta: null, mtime: 10, draft: null, interlace: 0 };
        }
        if (ch === 'dot:stat') {
          if (openGate) return openGate.promise;
          return { missing: false, mtime: 10 };
        }
        return { ok: true };
      },
    },
  });

  // Case A: [imgTab('a.png'), sfTab('active.sf')] -> user clicks Edit on a.png, then closes a.png before dotOpen finishes
  const imgTab = { path: 'C:\\proj\\a.png', image: { w: 100, h: 100 }, view: null };
  const sfTab = { path: 'C:\\proj\\active.sf', dirty: true, view: null };
  H.state.tabs.push(imgTab, sfTab);
  H.state.active = imgTab;

  openGate = deferred();
  const pConvert = H.byHandler('png').open('C:\\proj\\a.png', { force: true });
  // Close imgTab while dotOpen is in-flight -> sfTab shifts from index 1 to index 0!
  H.state.tabs.splice(0, 1);
  H.state.active = sfTab;
  openGate.resolve({ w, h, rgba, meta: null, mtime: 10, draft: null, interlace: 0 });
  const resA = await pConvert;

  assert.strictEqual(resA, null, 'BUG-12 Case A: closed image tab must not revive as dot tab');
  assert.strictEqual(H.state.tabs.length, 1, 'BUG-12 Case A: only active.sf must remain');
  assert.strictEqual(H.state.tabs[0], sfTab, 'BUG-12 Case A: active.sf at index 0 must NOT be overwritten!');
  assert.strictEqual(H.state.active, sfTab, 'BUG-12 Case A: active.sf must stay active');

  // Case B: [sfTab, imgTab2] -> sfTab closes while imgTab2 converts (index shifts 1 -> 0)
  const imgTab2 = { path: 'C:\\proj\\shifted.png', image: { w: 100, h: 100 }, view: null };
  H.state.tabs.push(imgTab2);
  H.state.active = imgTab2;
  openGate = deferred();
  const pShift = H.byHandler('png').open('C:\\proj\\shifted.png', { force: true });
  // Remove sfTab at index 0 -> imgTab2 shifts to index 0
  H.state.tabs.splice(0, 1);
  openGate.resolve({ w, h, rgba, meta: null, mtime: 20, draft: null, interlace: 0 });
  const resB = await pShift;

  assert.ok(resB && resB.dot, 'BUG-12 Case B: shifted tab must convert cleanly');
  assert.strictEqual(H.state.tabs.length, 1, 'BUG-12 Case B: must replace at new index 0 without leaving sparse holes');
  assert.strictEqual(H.state.tabs[0], resB);

  // Case C: concurrent openPng('dup.png') calls deduplicate into 1 dotOpen and 1 tab
  dotOpenCalls = 0;
  openGate = deferred();
  const p1 = H.byHandler('png').open('C:\\proj\\dup.png', {});
  const p2 = H.byHandler('png').open('C:\\proj\\dup.png', {});
  openGate.resolve({ w, h, rgba, meta: null, mtime: 30, draft: null, interlace: 0 });
  const [t1, t2] = await Promise.all([p1, p2]);
  assert.strictEqual(dotOpenCalls, 1, 'BUG-12 Case C: concurrent openPng must deduplicate S.dotOpen');
  assert.strictEqual(t1, t2, 'BUG-12 Case C: concurrent openPng must resolve to the same tab');
  assert.strictEqual(H.state.tabs.filter((x) => x.path === 'C:\\proj\\dup.png').length, 1);

  // Case D: dot tab closed during checkDotExternal in openPng must NOT be reactivated
  const dupTab = t1;
  openGate = deferred();
  const pReopen = H.byHandler('png').open('C:\\proj\\dup.png', {});
  H.state.tabs.splice(H.state.tabs.indexOf(dupTab), 1);
  dupTab.dot.closed = true;
  H.state.active = resB;
  openGate.resolve({ missing: false, mtime: 30 });
  const resD = await pReopen;
  assert.strictEqual(resD, null, 'BUG-12 Case D: closed dot tab must not be returned or reactivated');
  assert.strictEqual(H.state.active, resB, 'BUG-12 Case D: closed dot tab must not steal focus');
});

// ---------------- BUG-13: closeTab / closeAllTabs must NOT re-save on "close without saving"

test('BUG-13: new IDE closeTab/closeAllTabs never re-saves Shape/Ani after user chooses close without saving; old IDE stays compatible', async () => {
  const shapeFile = 'C:\\proj\\box.shape.json';
  const shapeValidText = require('../../app/shape-core.js').serialize(require('../../app/shape-core.js').defaultModel());
  let writeCalls = 0;
  let confirmCalls = 0;

  const H = setupPixelHarness({
    confirm: () => { confirmCalls++; return true; }, // user chooses "저장하지 않고 닫기"
    S: {
      read: async () => ({ text: shapeValidText }),
      write: async () => { writeCalls++; return { error: 'EACCES' }; },
    },
  });

  const ideFns = loadRealIdeTabFunctions({
    S: H.S,
    state: H.state,
    kindOf: H.kindOf,
    isDirty: H.isDirty,
    activate: H.activate,
    appendOutput: H.ide.appendOutput,
    openFile: H.ide.openFile,
    window: H.win,
  });

  const shTab = await H.byHandler('shape').open(shapeFile, {});
  shTab.shape.model.points = [[0, 0], [30, 0], [15, 20]];
  shTab.shape.dirty = true;

  const closed = await ideFns.closeTab(shTab);
  assert.strictEqual(closed, true);
  assert.strictEqual(confirmCalls, 1, 'BUG-13: user must be asked after first save failed');
  assert.strictEqual(writeCalls, 1, 'BUG-13: Shape MUST NOT be saved a second time in onClose after user chose close without saving!');
  assert.strictEqual(shTab.shape.closed, true, 'BUG-13: discarded shape session must be marked closed');
  assert.strictEqual(H.state.tabs.length, 0);

  // Also test closeAllTabs() with failing Ani write: confirm once, write once (no duplicate onClose save!)
  const aniFile = 'C:\\proj\\ani\\hero\\ani-hero.json';
  const aniValidText = require('../../app/comp-core.js').serialize(require('../../app/comp-core.js').defaultModel('hero', 60));
  let aniWriteCalls = 0;
  let aniConfirmCalls = 0;
  const H2 = setupPixelHarness({
    confirm: () => { aniConfirmCalls++; return true; },
    S: {
      read: async (p) => p === aniFile ? { text: aniValidText } : { error: 'ENOENT' },
      write: async () => { aniWriteCalls++; return { error: 'EACCES' }; },
    },
  });
  const ideFns2 = loadRealIdeTabFunctions({
    S: H2.S, state: H2.state, kindOf: H2.kindOf, isDirty: H2.isDirty, activate: H2.activate,
    appendOutput: H2.ide.appendOutput, openFile: H2.ide.openFile, window: H2.win,
  });
  const aniTab = await H2.byHandler('ani').open(aniFile, {});
  aniTab.ani.model.fps = 30;
  aniTab.ani.dirty = true;
  await ideFns2.closeAllTabs();
  assert.strictEqual(aniConfirmCalls, 1, 'BUG-13 closeAllTabs: user must be asked after Ani save failed');
  assert.strictEqual(aniWriteCalls, 1, 'BUG-13 closeAllTabs: Ani MUST NOT be re-saved in onClose after user chose close without saving');
  assert.strictEqual(aniTab.ani.closed, true);
  assert.strictEqual(H2.state.tabs.length, 0);

  // Old IDE compatibility: without ide.caps.saveBeforeClose, onClose still calls saveSession
  let oldWriteCalls = 0;
  const Hold = setupPixelHarness({
    oldIde: true,
    S: {
      read: async () => ({ text: shapeValidText }),
      write: async () => { oldWriteCalls++; return { ok: true }; },
    },
  });
  const oldTab = await Hold.byHandler('shape').open(shapeFile, {});
  oldTab.shape.model.points = [[0, 0], [40, 0], [20, 20]];
  oldTab.shape.dirty = true;
  await Hold.byKind('shape').onClose(oldTab);
  assert.strictEqual(oldWriteCalls, 1, 'BUG-13 old IDE compat: onClose must still save when caps.saveBeforeClose is absent');
});

// ---------------- BUG-14: moveInTree confirms/cancels BEFORE S.movePath and never re-saves at old path

test('BUG-14: moveInTree checks dirty/incomplete state before S.movePath, honors cancel without moving, and skips re-save at old path on move', async () => {
  const shapeFile = 'C:\\proj\\part.shape.json';
  const shapeValidText = require('../../app/shape-core.js').serialize(require('../../app/shape-core.js').defaultModel());
  const events = [];
  let confirmResult = false;
  let writeAfterMove = 0;
  let moved = false;

  const H = setupPixelHarness({
    confirm: () => { events.push('confirm'); return confirmResult; },
    S: {
      read: async () => ({ text: shapeValidText }),
      write: async () => {
        events.push('write');
        if (moved) writeAfterMove++;
        return { ok: true };
      },
      movePath: async (folder, from, toDir) => {
        events.push('movePath');
        moved = true;
        return { path: path.join(toDir, path.basename(from)) };
      },
    },
  });

  const ideFns = loadRealIdeTabFunctions({
    S: H.S,
    state: H.state,
    kindOf: H.kindOf,
    isDirty: H.isDirty,
    activate: H.activate,
    appendOutput: H.ide.appendOutput,
    openFile: H.ide.openFile,
    window: H.win,
  });

  const shTab = await H.byHandler('shape').open(shapeFile, {});
  // Make shape incomplete (<3 vertices) -> save() returns true (D1(a)), but isDirty() stays true!
  shTab.shape.model.points = [[0, 0], [10, 0]];
  shTab.shape.dirty = true;

  // 1. User CANCELS move -> S.movePath MUST NOT be called, tab stays at old path!
  confirmResult = false;
  const okCancel = await ideFns.moveInTree(shapeFile, 'C:\\proj\\sub');
  assert.strictEqual(okCancel, false, 'BUG-14: cancelled moveInTree must return false');
  assert.strictEqual(moved, false, 'BUG-14: S.movePath MUST NOT run when user cancels');
  assert.deepStrictEqual(events, ['confirm']);
  assert.strictEqual(H.state.tabs.length, 1);
  assert.strictEqual(H.state.tabs[0].path, shapeFile);

  // 2. User CONFIRMS move -> confirm happens BEFORE movePath, zero writes after movePath, old tab closed, new path opened!
  events.length = 0;
  confirmResult = true;
  const okMove = await ideFns.moveInTree(shapeFile, 'C:\\proj\\sub');
  assert.strictEqual(okMove, true, 'BUG-14: confirmed moveInTree must return true');
  assert.deepStrictEqual(events, ['confirm', 'movePath'], 'BUG-14: confirm MUST precede movePath with no second confirm or write');
  assert.strictEqual(writeAfterMove, 0, 'BUG-14: must NOT re-save at old path after movePath');
  assert.strictEqual(H.state.tabs.length, 1);
  assert.strictEqual(H.state.tabs[0].path, 'C:\\proj\\sub\\part.shape.json');
});

// ---------------- BUG-15: Interlaced & oversized PNG Ctrl+S conversion without edits (keeping lossy confirm)

test('BUG-15: unedited interlaced and >2048px PNGs save & convert on Ctrl+S while preserving semi-transparent confirmation', async () => {
  let saveCalls = 0;
  let lastSaved = null;
  let confirmAnswer = false;
  let confirmCalls = 0;

  const { win } = createPixelVmContext({ confirm: () => { confirmCalls++; return confirmAnswer; } });
  const el = win.document.createElement('div');
  const notices = [];
  const host = {
    container: el,
    changed: () => {},
    save: async (p, w, h, rgba, meta) => {
      saveCalls++;
      lastSaved = { p, w, h, rgba, meta };
      return { ok: true, mtime: 500 };
    },
    draftSave: () => {},
    draftClear: () => {},
    draftOpen: async () => ({ error: 'none' }),
    confirm: () => { confirmCalls++; return confirmAnswer; },
    notify: (m, k) => notices.push({ m, k }),
    showImage: () => {},
    exportSf: async () => ({ ok: true }),
    copy: () => {},
  };
  const ed = win.SofiaDotEditor.create(host);

  // 1. Interlaced 16x16 opaque PNG: NO edits made -> Ctrl+S MUST write converted file!
  const w = 16, h = 16;
  const opaque = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    opaque[i * 4] = 255; opaque[i * 4 + 3] = 255;
  }
  const sess1 = ed.session('C:\\proj\\interlaced.png', { w, h, rgba: opaque, meta: null, interlace: 1 }, { mtime: 10 });
  assert.strictEqual(sess1.needsConvert, true, 'BUG-15: interlaced PNG must set needsConvert=true');
  assert.strictEqual(ed.isDirty(sess1), false, 'unedited interlaced PNG should not falsely prompt on close');

  const ok1 = await ed.saveSession(sess1);
  assert.strictEqual(ok1, true);
  assert.strictEqual(saveCalls, 1, 'BUG-15: Ctrl+S on unedited interlaced PNG MUST invoke host.save');
  assert.strictEqual(sess1.needsConvert, false, 'BUG-15: needsConvert must clear after conversion save');

  // Second Ctrl+S with no edits should now be a no-op (0 additional writes)
  const ok1b = await ed.saveSession(sess1);
  assert.strictEqual(ok1b, true);
  assert.strictEqual(saveCalls, 1, 'BUG-15: second Ctrl+S after conversion must not rewrite');

  // 2. Interlaced + semi-transparent PNG: lossy confirm MUST still guard conversion!
  const semi = Buffer.from(opaque);
  semi[3] = 100; // semi-transparent pixel!
  const sess2 = ed.session('C:\\proj\\interlaced-alpha.png', { w, h, rgba: semi, meta: null, interlace: 1 }, { mtime: 20 });
  assert.strictEqual(sess2.needsConvert, true);
  assert.ok(sess2.lossy > 0);
  confirmAnswer = false;
  const ok2Cancel = await ed.saveSession(sess2);
  assert.strictEqual(ok2Cancel, false, 'BUG-15: cancelling lossy confirm must abort conversion save');
  assert.strictEqual(saveCalls, 1, 'BUG-15: no save when lossy confirm cancelled');
  assert.strictEqual(confirmCalls, 1);
  assert.strictEqual(sess2.needsConvert, true, 'BUG-15: needsConvert must remain true after cancelled confirm');

  confirmAnswer = true;
  const ok2Save = await ed.saveSession(sess2);
  assert.strictEqual(ok2Save, true);
  assert.strictEqual(saveCalls, 2, 'BUG-15: confirming lossy prompt must complete conversion save');
  assert.strictEqual(sess2.needsConvert, false);

  // 3. Oversized (>2048px height) legacy sheet with sofia-dot metadata: 128x128 x 17 frames vertical = 128x2176!
  const ow = 128, oh = 128 * 17;
  const bigRgba = Buffer.alloc(ow * oh * 4, 0);
  const bigMeta = JSON.stringify({ v: 1, fw: 128, fh: 128, n: 17, cols: 1 });
  const sess3 = ed.session('C:\\proj\\tall.png', { w: ow, h: oh, rgba: bigRgba, meta: bigMeta, interlace: 0 }, { mtime: 30 });
  assert.strictEqual(sess3.needsConvert, true, 'BUG-15: >2048px PNG must set needsConvert=true');
  const ok3 = await ed.saveSession(sess3);
  assert.strictEqual(ok3, true);
  assert.strictEqual(saveCalls, 3, 'BUG-15: Ctrl+S on unedited >2048px PNG MUST convert and save');
  assert.ok(lastSaved.w <= 2048 && lastSaved.h <= 2048, `BUG-15: saved sheet must fit 2048x2048 (got ${lastSaved.w}x${lastSaved.h})`);
  assert.strictEqual(sess3.needsConvert, false);
});

// ---------------- BUG-16: Edits during await S.movePath are preserved and move races are blocked

test('BUG-16: moveInTree preserves edits made during await S.movePath, blocks concurrent close/save/re-entry, and rebinds path', async () => {
  const w = 8, h = 8;
  const rgba = Buffer.alloc(w * h * 4, 0);
  const oldPng = 'C:\\proj\\hero.png';
  const newPng = 'C:\\proj\\sub\\hero.png';
  const oldShape = 'C:\\proj\\rock.shape.json';
  const newShape = 'C:\\proj\\sub\\rock.shape.json';
  const shapeValidText = require('../../app/shape-core.js').serialize(require('../../app/shape-core.js').defaultModel());
  let moveGate = null;
  const savedDotPaths = [];
  const savedShapePaths = [];

  const H = setupPixelHarness({
    S: {
      plugin: async (ch, ...args) => {
        if (ch === 'dot:open') return { w, h, rgba, meta: null, mtime: 10, draft: null, interlace: 0 };
        if (ch === 'dot:save') { savedDotPaths.push(args[0]); return { ok: true, mtime: 20 }; }
        if (ch === 'dot:draftSave' || ch === 'dot:draftClear') return { ok: true };
        return { ok: true };
      },
      read: async (p) => (p === oldShape ? { text: shapeValidText } : { error: 'ENOENT' }),
      write: async (p) => { savedShapePaths.push(p); return { ok: true }; },
      movePath: async (folder, from, toDir) => {
        if (moveGate) return moveGate.promise;
        return { path: path.join(toDir, path.basename(from)) };
      },
    },
  });

  const ideFns = loadRealIdeTabFunctions({
    S: H.S, state: H.state, kindOf: H.kindOf, isDirty: H.isDirty, activate: H.activate,
    appendOutput: H.ide.appendOutput, openFile: H.ide.openFile, window: H.win,
  });

  // Case A: Dot tab edited during await S.movePath
  const dotTab = await H.byHandler('png').open(oldPng, {});
  assert.strictEqual(dotTab.dot.pic.get(0, 0), null);

  moveGate = deferred();
  const movePromise = ideFns.moveInTree(oldPng, 'C:\\proj\\sub');
  await new Promise((r) => setTimeout(r, 10));

  // Concurrent re-entry, closeTab, and save(dotTab) MUST be rejected while moving!
  assert.strictEqual(await ideFns.moveInTree(oldPng, 'C:\\proj\\sub'), false, 'BUG-16: re-entrant moveInTree must be refused');
  assert.strictEqual(await ideFns.closeTab(dotTab), false, 'BUG-16: closeTab must be refused while moving');
  assert.strictEqual(await ideFns.save(dotTab), false, 'BUG-16: save must not write to old path while moving');
  assert.strictEqual(savedDotPaths.length, 0);

  // User paints a red pixel during await S.movePath!
  dotTab.dot.pic.begin();
  dotTab.dot.pic.set(0, 0, '#ff0000');
  dotTab.dot.pic.commit();
  assert.strictEqual(H.isDirty(dotTab), true);

  // S.movePath finishes!
  moveGate.resolve({ path: newPng });
  const okMove = await movePromise;
  assert.strictEqual(okMove, true);

  // Tab MUST NOT be discarded — it is rebound in-place to newPng with pixel edit intact!
  assert.strictEqual(H.state.tabs.length, 1, 'BUG-16: must keep 1 rebound tab without duplicate');
  assert.strictEqual(H.state.tabs[0], dotTab, 'BUG-16: live edited dot tab must be preserved');
  assert.strictEqual(dotTab.path, newPng, 'BUG-16: tab.path must be updated to new path');
  assert.strictEqual(dotTab.dot.path, newPng, 'BUG-16: sess.path must be updated to new path');
  assert.strictEqual(dotTab.dot.pic.get(0, 0), '#ff0000', 'BUG-16: pixel edit made during S.movePath MUST survive!');
  assert.strictEqual(H.isDirty(dotTab), true, 'BUG-16: preserved edit must remain dirty until saved');
  assert.strictEqual(dotTab._moving, false);
  assert.strictEqual(dotTab.dot.moving, false);
  assert.strictEqual(H.state._moving, false);

  // Saving now MUST write to newPng (never oldPng)
  assert.strictEqual(await ideFns.save(dotTab), true);
  assert.deepStrictEqual(savedDotPaths, [newPng], 'BUG-16: subsequent save must target new path only');

  // Case B: Shape tab edited during await S.movePath -> blocked during move, then repathed & saved to new path
  const shTab = await H.byHandler('shape').open(oldShape, {});
  moveGate = deferred();
  const moveShapePromise = ideFns.moveInTree(oldShape, 'C:\\proj\\sub');
  await new Promise((r) => setTimeout(r, 10));

  shTab.shape.model.points = [[0, 0], [50, 0], [25, 40]];
  shTab.shape.cur = JSON.stringify({ model: shTab.shape.model, open: shTab.shape.open });
  shTab.shape.dirty = true;
  assert.strictEqual(await H.byKind('shape').save(shTab), false, 'BUG-16: shape save during move must not write to old path');
  assert.strictEqual(savedShapePaths.length, 0);

  moveGate.resolve({ path: newShape });
  assert.strictEqual(await moveShapePromise, true);
  assert.strictEqual(shTab.path, newShape);
  assert.strictEqual(shTab.shape.path, newShape);
  assert.strictEqual(shTab.shape.model.points[1][0], 50, 'BUG-16: shape edit during move must survive');
  assert.strictEqual(await ideFns.save(shTab), true);
  assert.deepStrictEqual(savedShapePaths, [newShape], 'BUG-16: shape save after move must write to new path only');
});

// ---------------- BUG-17: Moving an unedited interlaced PNG must NOT convert or touch original file

test('BUG-17: moveInTree does not auto-convert unedited interlaced PNG (on success or failure), while explicit Ctrl+S still converts', async () => {
  const w = 16, h = 16;
  const rgba = Buffer.alloc(w * h * 4, 255);
  const p1 = 'C:\\proj\\interlaced1.png';
  const p2 = 'C:\\proj\\interlaced2.png';
  let saveCalls = 0;
  let failMove = false;

  const H = setupPixelHarness({
    S: {
      plugin: async (ch) => {
        if (ch === 'dot:open') return { w, h, rgba, meta: null, mtime: 10, draft: null, interlace: 1 };
        if (ch === 'dot:save') { saveCalls++; return { ok: true, mtime: 20 }; }
        if (ch === 'dot:draftSave' || ch === 'dot:draftClear') return { ok: true };
        return { ok: true };
      },
      movePath: async (folder, from, toDir) => {
        if (failMove) return { error: '같은 이름의 파일이 이미 있습니다' };
        return { path: path.join(toDir, path.basename(from)) };
      },
    },
  });

  const ideFns = loadRealIdeTabFunctions({
    S: H.S, state: H.state, kindOf: H.kindOf, isDirty: H.isDirty, activate: H.activate,
    appendOutput: H.ide.appendOutput, openFile: H.ide.openFile, window: H.win,
  });

  // 1. Move succeeds on unedited interlaced PNG -> 0 dot:save calls (no silent conversion!)
  const t1 = await H.byHandler('png').open(p1, { force: true });
  assert.strictEqual(t1.dot.needsConvert, true);
  assert.strictEqual(H.isDirty(t1), false);
  failMove = false;
  assert.strictEqual(await ideFns.moveInTree(p1, 'C:\\proj\\sub'), true);
  assert.strictEqual(saveCalls, 0, 'BUG-17: moving unedited interlaced PNG must NOT trigger dot:save conversion');

  // 2. Move FAILS (e.g. destination already exists) -> 0 dot:save calls, original untouched, needsConvert still true!
  const t2 = await H.byHandler('png').open(p2, { force: true });
  assert.strictEqual(t2.dot.needsConvert, true);
  assert.strictEqual(H.isDirty(t2), false);
  failMove = true;
  assert.strictEqual(await ideFns.moveInTree(p2, 'C:\\proj\\sub'), false);
  assert.strictEqual(saveCalls, 0, 'BUG-17: failed move of unedited interlaced PNG must NOT modify original file');
  assert.strictEqual(t2.dot.needsConvert, true);

  // 3. Explicit Ctrl+S (save(t2)) STILL converts the unedited interlaced PNG!
  assert.strictEqual(await ideFns.save(t2), true);
  assert.strictEqual(saveCalls, 1, 'BUG-15/17: explicit Ctrl+S must still convert unedited interlaced PNG');
  assert.strictEqual(t2.dot.needsConvert, false);
});

// ---------------- BUG-09 & OPT-01: PNG CRC check, async encode/decode, and per-path serial queue

test('BUG-09 & OPT-01: async PNG encode/decode CRC verification and per-path serial draft/save queue', async () => {
  const w = 32;
  const h = 16;
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 7) & 255;
    rgba[i * 4 + 1] = (i * 13) & 255;
    rgba[i * 4 + 2] = (i * 29) & 255;
    rgba[i * 4 + 3] = i % 3 === 0 ? 0 : 255;
  }
  const buf = await encodePngAsync(w, h, rgba, { 'sofia-dot': '{"v":1,"fw":32,"fh":16,"n":1,"cols":1}' });
  const dec = await decodePngAsync(buf);
  assert.strictEqual(dec.w, w);
  assert.strictEqual(dec.h, h);
  assert.strictEqual(dec.interlace, 0);
  assert.ok(dec.rgba.equals(rgba));

  // Corrupt 1 byte in IDAT CRC -> async decode must also reject with CRC error
  const badIdatCrc = Buffer.from(buf);
  // Find IDAT chunk and flip last byte of its CRC
  let pos = 8;
  while (pos + 12 <= badIdatCrc.length) {
    const len = badIdatCrc.readUInt32BE(pos);
    const type = badIdatCrc.toString('latin1', pos + 4, pos + 8);
    if (type === 'IDAT') {
      badIdatCrc[pos + 8 + len + 3] ^= 0xff;
      break;
    }
    pos += 12 + len;
  }
  await assert.rejects(() => decodePngAsync(badIdatCrc), /CRC/);

  // Per-path serial queue test in real pixel-plugin.js:
  // Fire dotDraftSave (slow async) immediately followed by dotSave -> draft MUST NOT remain afterwards!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-opt01-'));
  const userData = path.join(tmpDir, 'userdata');
  const pngFile = path.join(tmpDir, 'sprite.png');
  try {
    const plugin = createPixelPlugin({
      app: { getPath: () => userData },
      dialog: {},
      core: { registerHost() {} },
      window: () => null,
      settings: () => ({}),
      folder: () => tmpDir,
      sofiaRoot: tmpDir,
      bundled: () => tmpDir,
      testing: () => true,
      startRun: async () => ({ ok: true }),
    });
    const meta = JSON.stringify({ v: 1, fw: w, fh: h, n: 1, cols: 1 });
    // Launch draft save and immediately launch real save WITHOUT awaiting draft first
    const pDraft = plugin.ipc['dot:draftSave'](null, pngFile, w, h, rgba, meta);
    const pSave = plugin.ipc['dot:save'](null, pngFile, w, h, rgba, meta);
    const [rDraft, rSave] = await Promise.all([pDraft, pSave]);
    assert.strictEqual(rDraft.ok, true);
    assert.strictEqual(rSave.ok, true);

    // Re-opening must see NO stale draft!
    const opened = await plugin.ipc['dot:open'](null, pngFile);
    assert.strictEqual(opened.error, undefined);
    assert.strictEqual(opened.draft, null, 'OPT-01 race: stale draft remained after dotSave');
    const other = path.join(tmpDir, 'dotmap1.png');
    await plugin.ipc['dot:draftSave'](null, other, w, h, rgba, meta);
    assert.deepEqual(await plugin.ipc['dot:stat'](null, other), { missing: true, draft: true });
    const existing = fs.readFileSync(pngFile);
    const collision = await plugin.ipc['dot:save'](null, pngFile, w, h, rgba, meta, true);
    assert.match(collision.error, /EEXIST/);
    assert.deepEqual(fs.readFileSync(pngFile), existing);
    assert.strictEqual(opened.w, w);
    assert.strictEqual(opened.h, h);
    assert.strictEqual(opened.interlace, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------- OPT-06: Compact Uint32Array Undo correctness

test('OPT-06: packed Uint32Array dot undo/redo preserves exact colors and transparency', () => {
  const pic = new D.Picture(16, 16);
  pic.begin();
  pic.set(0, 0, '#000000');
  pic.set(1, 0, '#ffffff');
  pic.set(2, 0, '#0a1b2c');
  pic.commit();
  assert.ok(pic._undo[0].idxs instanceof Uint32Array, 'OPT-06: expected Uint32Array undo storage');
  assert.strictEqual(pic.get(0, 0), '#000000');
  assert.strictEqual(pic.get(1, 0), '#ffffff');
  assert.strictEqual(pic.get(2, 0), '#0a1b2c');
  pic.begin();
  pic.set(0, 0, null);
  pic.set(1, 0, '#ff0088');
  pic.commit();
  assert.strictEqual(pic.get(0, 0), null);
  assert.strictEqual(pic.get(1, 0), '#ff0088');
  pic.undo();
  assert.strictEqual(pic.get(0, 0), '#000000');
  assert.strictEqual(pic.get(1, 0), '#ffffff');
  pic.undo();
  assert.strictEqual(pic.get(0, 0), null);
  assert.strictEqual(pic.get(1, 0), null);
  assert.strictEqual(pic.get(2, 0), null);
  pic.redo();
  pic.redo();
  assert.strictEqual(pic.get(0, 0), null);
  assert.strictEqual(pic.get(1, 0), '#ff0088');
  assert.strictEqual(pic.get(2, 0), '#0a1b2c');
});
