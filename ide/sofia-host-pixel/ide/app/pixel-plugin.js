// The pixel part of the IDE's main process, as the plugin of the pixel IDE (main.js gives it to sofia-ide's startIde): what only the pixel IDE has.
// It gives the host (core/hosts/pixel.js), the files of the dot, shape and composite editors, the picture and sound
// readers, the pixel module for completion, the Pixel game project, the pixel examples and the pixel.ui library.
//
//   const plugin = createPixelPlugin(ctx)          ctx, what sofia-ide's ide-main.js lends to it (all lazy: nothing is read at creation):
//     ctx.app / ctx.dialog        Electron's
//     ctx.core                    the run core (sofia-ide's runcore.js) the IDE runs on: the one module, whatever folder this plugin lies in
//     ctx.window()                the IDE window
//     ctx.settings()              the settings (settings.json)
//     ctx.folder()                the folder the page has open
//     ctx.sofiaRoot / ctx.bundled()   the Sofia folder and the bundled runtime
//     ctx.testing()               a self-test or a measurement is going (nothing is written to the user's folder)
//     ctx.startRun(req)           runs a file like the page does
//
//   plugin: { id, hosts, hostNames, web, ipc: { channel: (event, ...args) => ... }, templates, examples, libs, aiDocs, aiExamples }
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pixelHost, pixelExeFor } = require('../core/hosts/pixel.js');
const { loadPixelApi } = require('../core/pixelapi.js');
const { decodePng, decodePngAsync, encodePng, encodePngAsync } = require('./png.js');

// A sound file for the editor area's player: the raw bytes (a music file can be tens of MB, too big for a base64 URL);
// the page makes a blob: URL of them.
const AUDIO_TYPES = { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };

function readAudio(file) {
  const type = AUDIO_TYPES[path.extname(file).toLowerCase()];
  if (!type) {
    return { error: '소리 파일이 아닙니다' };
  }
  try {
    const st = fs.statSync(file);
    if (st.size > 128 * 1048576) {
      return { error: `소리 파일이 너무 큽니다(${(st.size / 1048576).toFixed(1)} MB)` };
    }
    return { bytes: new Uint8Array(fs.readFileSync(file)), type, size: st.size, mtime: st.mtimeMs };
  } catch (e) {
    return { error: e.message };
  }
}

// ---- the dot editor of the IDE (dot-editor.js): the project's PNG files are read and written here (png.js), the page gets
// the points and the editor's own tEXt chunk. A draft of unsaved work is kept in the user data folder, never in the project.

const DOT_META_KEY = 'sofia-dot';

const u8Of = (a) => (a instanceof Uint8Array ? a : new Uint8Array(a));

async function dotImageAsync(buf, base) {
  const img = await decodePngAsync(buf);
  return {
    w: img.w, h: img.h,
    rgba: new Uint8Array(img.rgba.buffer, img.rgba.byteOffset, img.rgba.length),
    meta: img.text[DOT_META_KEY] || null,
    interlace: img.interlace || 0,
    name: base,
  };
}

function dotPngBytesAsync(w, h, rgba, meta, opts) {
  const data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length);
  return encodePngAsync(w, h, data, meta ? { [DOT_META_KEY]: String(meta) } : {}, opts);
}

// OPT-01: async atomic file write (tmp + rename)
async function dotWriteAtomicAsync(file, bytes) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, bytes);
  try {
    await fs.promises.rename(tmp, file);
  } catch (e) {
    try {
      await fs.promises.unlink(tmp);
    } catch (_) {
      // (best-effort cleanup)
    }
    throw e;
  }
}

const COMP_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
const COMP_DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

// Copies the chosen files into the composite's folder `dir` (beside ani-<mod>.json). A file already in the folder stays;
// the same bytes under the same name are not copied again; another file with that name gets _2, _3 ...; the base name
// is never the module's own (the module <mod>.sf and a picture <mod>.png would meet in the dot editor's export).
// → [{ name, kind: 'png' | 'shape', copied }] or { error }
function compImport(dir, paths, mod) {
  if (!COMP_NAME_RE.test(String(mod)) || !Array.isArray(paths)) {
    return { error: '가져올 수 없습니다(이름이나 파일 목록이 맞지 않습니다).' };
  }
  const checked = [];
  const out = [];
  try {
    for (const src of paths) {
      const lower = String(src).toLowerCase();
      const kind = lower.endsWith('.shape.json') ? 'shape' : lower.endsWith('.png') ? 'png' : null;
      if (!kind) {
        return { error: `${path.basename(src)}: PNG 그림이나 .shape.json 도형이 아닙니다.` };
      }
      const st = fs.statSync(src);
      if (!st.isFile()) {
        return { error: `${path.basename(src)}: 일반 파일이 아닙니다.` };
      }
      if (st.size > (kind === 'png' ? 64 : 1) * 1048576) {
        return { error: `${path.basename(src)}: 파일이 너무 큽니다.` };
      }
      checked.push({ src, kind });
    }
    fs.mkdirSync(dir, { recursive: true });
    const dirNorm = path.resolve(dir).toLowerCase();
    const modLower = String(mod).toLowerCase();
    for (const { src, kind } of checked) {
      const ext = kind === 'png' ? '.png' : '.shape.json';
      let stem = path.basename(src).slice(0, -ext.length).replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z0-9_]+/, '').replace(/[. ]+$/, '');
      stem = stem.slice(0, 40) || 'part';
      if (COMP_DEVICE_RE.test(stem) || stem.toLowerCase() === modLower) {
        stem = `${stem}_img`;
      }
      const same = path.resolve(path.dirname(src)).toLowerCase() === dirNorm;
      let name = `${stem}${ext}`;
      let copied = false;
      if (same) {
        name = path.basename(src);
      } else {
        const bytes = fs.readFileSync(src);
        let placed = false;
        for (let i = 2; i <= 1000; i++) {
          const dest = path.join(dir, name);
          try {
            fs.writeFileSync(dest, bytes, { flag: 'wx' });
            copied = true;
            placed = true;
            break;
          } catch (err) {
            if (!err || err.code !== 'EEXIST') {
              throw err;
            }
          }
          if (fs.readFileSync(dest).equals(bytes)) {
            placed = true;
            break;
          }
          if (i < 1000) {
            name = `${stem}_${i}${ext}`;
          }
        }
        if (!placed) {
          return { error: `${path.basename(src)}: 같은 이름의 파일이 너무 많습니다.` };
        }
      }
      out.push({ name, kind, copied });
    }
    return out;
  } catch (e) {
    return { error: e.message };
  }
}

// The shape editor's "떨어뜨려 보기": the files it made (name -> text: config.sf, main.sf, shape_under_test.sf) are
// written to a fresh folder in the system's temp folder, and main.sf is run like any other run (so the output, the
// problems and Shift+F5 are the same). Only those three names are written, and the old folder's files are removed first.
const PREVIEW_FILES = ['config.sf', 'main.sf', 'shape_under_test.sf'];

// The Game project of the new-project dialog: config.sf and main.sf (name: the project's name, safeTitle: it as the
// text of a '...' string). → [[file name, text], ...] in the order they are written
function gameProjectFiles(name, safeTitle) {
  const conf = [
    "const HOST = 'pixel'",
    'const WIDTH = 640',
    'const HEIGHT = 480',
    'const FPS = 60',
    `const TITLE = '${safeTitle}'`,
    "const BACKGROUND = '#1b2340'",
    '',
  ].join('\n');
  const mainSrc = [
    `-- ${name}`,
    'import pixel as px',
    'import config (WIDTH, HEIGHT)',
    '',
    "let msg = px.Text('안녕, Sofia Pixel!', '#f7d84a').setFont('galmuri', 24).setXY(WIDTH / 2, HEIGHT / 2)",
    '',
    'px.run(func(dt)',
    '    msg.setY(HEIGHT / 2 + math.sin(px.time() * 3) * 8)',
    'end)',
    '',
  ].join('\n');
  return [['config.sf', conf], ['main.sf', mainSrc]];
}

function createPixelPlugin(ctx) {
  const { app, dialog, core } = ctx;
  if (!core || typeof core.registerHost !== 'function') {
    throw new Error('the pixel plugin needs ctx.core, the run core of the IDE');
  }
  const DOT_DRAFTS = () => path.join(app.getPath('userData'), 'dot-drafts');
  // OPT-01: per-path serial queue so save / draftSave / draftClear never race on the same PNG
  const dotQueues = new Map();

  function dotDraftKey(file) {
    return crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 24);
  }

  function enqueueDot(file, fn) {
    const key = dotDraftKey(file);
    const prev = dotQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    dotQueues.set(key, next);
    next.finally(() => {
      if (dotQueues.get(key) === next) {
        dotQueues.delete(key);
      }
    });
    return next;
  }

  // → { w, h, rgba, meta, interlace, mtime, bytes, draft: {savedAt} | null } or { error }
  async function dotOpen(file) {
    if (!/\.png$/i.test(file)) {
      return { error: 'PNG 파일이 아닙니다' };
    }
    try {
      const st = await fs.promises.stat(file);
      if (st.size > 64 * 1048576) {
        return { error: `PNG가 너무 큽니다(${(st.size / 1048576).toFixed(1)} MB)` };
      }
      const bytes = await fs.promises.readFile(file);
      const img = await dotImageAsync(bytes, path.basename(file));
      let draft = null;
      try {
        const ds = await fs.promises.stat(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.png`));
        if (ds.mtimeMs > st.mtimeMs) {
          draft = { savedAt: ds.mtimeMs };
        }
      } catch (e) {
        // (no draft)
      }
      return { ...img, mtime: st.mtimeMs, bytes: st.size, draft };
    } catch (e) {
      return { error: `${path.basename(file)}: ${e.message}` };
    }
  }

  async function dotOpenDraft(file) {
    try {
      const bytes = await fs.promises.readFile(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.png`));
      return await dotImageAsync(bytes, path.basename(file));
    } catch (e) {
      return { error: e.message };
    }
  }

  function dotSave(file, w, h, rgba, meta, createOnly = false) {
    if (!/\.png$/i.test(file)) {
      return Promise.resolve({ error: 'PNG 파일이 아닙니다' });
    }
    // Snapshot bytes synchronously before queueing so later caller edits cannot mutate the buffer in flight
    const snap = Buffer.from(u8Of(rgba));
    return enqueueDot(file, async () => {
      try {
        const pngBytes = await dotPngBytesAsync(w, h, snap, meta, { level: 6 });
        if (createOnly) {
          await fs.promises.writeFile(file, pngBytes, { flag: 'wx' });
        } else {
          await dotWriteAtomicAsync(file, pngBytes);
        }
        for (const ext of ['png', 'txt']) {
          try {
            await fs.promises.unlink(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.${ext}`));
          } catch (e) {
            // (no draft)
          }
        }
        const st = await fs.promises.stat(file);
        return { ok: true, mtime: st.mtimeMs, bytes: st.size };
      } catch (e) {
        return { error: e.message };
      }
    });
  }

  function dotDraftSave(file, w, h, rgba, meta) {
    const snap = Buffer.from(u8Of(rgba));
    return enqueueDot(file, async () => {
      try {
        await fs.promises.mkdir(DOT_DRAFTS(), { recursive: true });
        const pngBytes = await dotPngBytesAsync(w, h, snap, meta, { level: 1 });
        await dotWriteAtomicAsync(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.png`), pngBytes);
        await fs.promises.writeFile(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.txt`), path.resolve(file));
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    });
  }

  function dotDraftClear(file) {
    return enqueueDot(file, async () => {
      for (const ext of ['png', 'txt']) {
        try {
          await fs.promises.unlink(path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.${ext}`));
        } catch (e) {
          // (nothing to clear)
        }
      }
      return true;
    });
  }

  async function dotStat(file) {
    try {
      const st = await fs.promises.stat(file);
      return { mtime: st.mtimeMs, bytes: st.size };
    } catch (e) {
      // A new, unsaved drawing may have a recovery draft but no project PNG.
      const draft = path.join(DOT_DRAFTS(), `${dotDraftKey(file)}.png`);
      return { missing: true, draft: fs.existsSync(draft) };
    }
  }

  async function shapePreview(files) {
    if (!files || typeof files !== 'object' || typeof files['main.sf'] !== 'string') {
      return { error: '미리보기 파일이 없습니다.' };
    }
    const dir = path.join(os.tmpdir(), 'sofia-shape-preview');
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const n of PREVIEW_FILES) {
        fs.rmSync(path.join(dir, n), { force: true });
      }
      for (const n of PREVIEW_FILES) {
        if (typeof files[n] === 'string') {
          fs.writeFileSync(path.join(dir, n), files[n], 'utf8');
        }
      }
    } catch (err) {
      return { error: `미리보기 폴더를 만들지 못했습니다: ${err.message}` };
    }
    const info = await ctx.startRun({ file: path.join(dir, 'main.sf'), runner: null });
    return info.error ? { error: info.error } : { ok: true };
  }

  // The native "choose pictures and shapes" dialog → the chosen paths ([] when cancelled)
  async function compPick(dir) {
    const r = await dialog.showOpenDialog(ctx.window(), {
      title: '부품으로 쓸 그림과 도형 고르기',
      defaultPath: dir || undefined,
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '그림(PNG)과 도형(.shape.json)', extensions: ['png', 'json'] }],
    });
    return r.canceled ? [] : r.filePaths;
  }

  // The composite's "▶ 호스트에서 보기": the program of previewFiles (config.sf, main.sf, ani/<name>/<name>.sf) and the
  // pictures and shapes of the folder go to a fresh folder in the temp folder; main.sf is run like any other run.
  async function compPreview(srcDir, files, name) {
    if (!COMP_NAME_RE.test(String(name)) || !files || typeof files['main.sf'] !== 'string' || typeof files[`ani/${name}/${name}.sf`] !== 'string') {
      return { error: '미리보기 파일이 없습니다.' };
    }
    const dir = path.join(os.tmpdir(), 'sofia-comp-preview');
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      const sub = path.join(dir, 'ani', name);
      fs.mkdirSync(sub, { recursive: true });
      for (const n of ['config.sf', 'main.sf', `ani/${name}/${name}.sf`]) {
        if (typeof files[n] === 'string') {
          fs.writeFileSync(path.join(dir, n), files[n], 'utf8');
        }
      }
      for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (e.isFile() && /\.(png|shape\.json)$/i.test(e.name)) {
          fs.copyFileSync(path.join(srcDir, e.name), path.join(sub, e.name));
        }
      }
    } catch (err) {
      return { error: `미리보기 폴더를 만들지 못했습니다: ${err.message}` };
    }
    const info = await ctx.startRun({ file: path.join(dir, 'main.sf'), runner: null });
    return info.error ? { error: info.error } : { ok: true };
  }

  return {
    id: 'pixel',
    // the run core's hosts this IDE has, and the names of their runners in the output
    hosts: [pixelHost],
    hostNames: { pixel: 'pixel 호스트' },
    // the parts of the page (pixel-renderer.js is the plugin of the page): the files app://ide/plugin/pixel/ gives, in their order
    web: {
      root: __dirname,
      scripts: ['shape-core.js', 'shape-editor.js', 'dot-core.js', 'dot-anim.js', 'dot-editor.js', 'dot-ai.js', 'comp-core.js', 'comp-editor.js', 'pixel-renderer.js'],
      styles: ['pixel.css'],
    },
    // the channels of the page that only this IDE has (the page asks through preload.js)
    ipc: {
      // the pixel module for completion: the host's registration list (pixel --hostlist) and the spec's names,
      // kept in userData until pixel.exe or the spec changes
      'editor:pixelApi': () => {
        const tool = core.findTool(ctx.folder() || ctx.sofiaRoot, core.TOOLS.pixel, ctx.settings().pixelPath, ctx.bundled());
        const spec = [core.resolveLayout(ctx.sofiaRoot).pixelSpec, core.resolveLayout(ctx.bundled()).pixelSpec]
          .find((f) => f && fs.existsSync(f)) || null;
        return loadPixelApi({
          exe: pixelExeFor(tool),
          spec,
          cacheFile: ctx.testing() ? null : path.join(app.getPath('userData'), 'pixel-api.json'),
        });
      },
      'fs:readAudio': (e, file) => readAudio(file),
      'dot:open': (e, file) => dotOpen(file),
      'dot:openDraft': (e, file) => dotOpenDraft(file),
      'dot:save': (e, file, w, h, rgba, meta, createOnly) => dotSave(file, w, h, rgba, meta, createOnly),
      'dot:draftSave': (e, file, w, h, rgba, meta) => dotDraftSave(file, w, h, rgba, meta),
      'dot:draftClear': (e, file) => dotDraftClear(file),
      'dot:stat': (e, file) => dotStat(file),
      'shape:preview': (e, files) => shapePreview(files),
      'comp:pick': (e, dir) => compPick(dir),
      'comp:import': (e, dir, paths, mod) => compImport(dir, paths, mod),
      'comp:preview': (e, srcDir, files, name) => compPreview(srcDir, files, name),
    },
    // the new-project dialog's kinds besides the console one: id -> (name, safeTitle) => [[file, text], ...]
    templates: { pixel: gameProjectFiles },
    // the 예제 menu's kinds besides sofia: id -> the folder of the examples
    examples: { pixel: () => core.resolveLayout(ctx.bundled()).pixelExamples },
    // the Lib menu: libraries copied into the open project's lib/ (pixel.ui: `import lib.ui as ui`)
    libs: {
      'pixel.ui': {
        srcOf: () => core.resolveLayout(ctx.bundled()).pixelUiLib, to: 'ui', use: 'import lib.ui as ui',
        description: '위젯 라이브러리: 메뉴, 버튼, 막대, 대화 상자',     // (the Lib view of the sidebar)
      },
    },
    // what the AI window may read besides the core's documents (docsRoot: where the documents are)
    aiDocs: (docsRoot) => {
      const lay = core.resolveLayout(docsRoot);
      return [lay.pixelSpec, lay.pixelGuide];
    },
    aiExamples: (docsRoot) => [{ label: 'Pixel 예제', dir: core.resolveLayout(docsRoot).pixelExamples }],
  };
}

module.exports = { createPixelPlugin, gameProjectFiles };
