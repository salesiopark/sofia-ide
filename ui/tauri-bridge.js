// Tauri v2 bridge implementing the exact `window.sofia` contract for Sofia Pixel IDE.
// Loaded first in ui/index.html before ide-api.js, pixel/*.js, and renderer.js.
/* global window, TextEncoder, TextDecoder, Intl, Uint8Array, ArrayBuffer, DataView */
'use strict';

(function () {
  if (window.sofia) return; // Electron preload already present

  const tauri = window.__TAURI__ || {};
  const invoke = (cmd, args) => {
    if (!tauri.core || typeof tauri.core.invoke !== 'function') {
      return Promise.reject(new Error(`Tauri IPC unavailable: ${cmd}`));
    }
    return tauri.core.invoke(cmd, args);
  };
  const listen = (ev, cb) => {
    if (!tauri.event || typeof tauri.event.listen !== 'function') {
      return Promise.resolve(() => {});
    }
    return tauri.event.listen(ev, cb);
  };

  // ---- Pre-registered event fan-out (never miss early events before callbacks attach) ----
  const listeners = {
    'run:begin': [],
    'run:output': [],
    'run:end': [],
    'ai:event': [],
    'ide:close-requested': [],
  };
  const listenersReady = Promise.all(
    Object.keys(listeners).map((ch) =>
      listen(ch, (ev) => {
        const payload = ev && Object.prototype.hasOwnProperty.call(ev, 'payload') ? ev.payload : ev;
        for (const fn of listeners[ch]) {
          try {
            fn(payload);
          } catch (err) {
            console.error(`[tauri-bridge] listener error on ${ch}:`, err);
          }
        }
      }),
    ),
  );

  function addListener(ch, fn) {
    if (typeof fn === 'function') listeners[ch].push(fn);
  }

  // ---- Per-path serial write queues & in-flight write tracker (preserves arrival order + clean shutdown) ----
  const pathQueues = new Map();
  const inFlightWrites = new Set();

  function pathQueueKey(file) {
    return String(file || '').replace(/\//g, '\\').toLowerCase();
  }

  function enqueueWrite(file, fn) {
    const key = pathQueueKey(file);
    const prev = pathQueues.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    pathQueues.set(key, run);
    inFlightWrites.add(run);
    run.finally(() => {
      inFlightWrites.delete(run);
      if (pathQueues.get(key) === run) {
        pathQueues.delete(key);
      }
    });
    return run;
  }

  function flushWrites() {
    return Promise.allSettled([...inFlightWrites]);
  }

  // ---- Binary IPC framing: [u32_le meta_utf8_len][meta_utf8_json][raw_bytes] ----
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8');

  function packFrame(metaObj, rawBytes) {
    const metaBuf = enc.encode(JSON.stringify(metaObj));
    const data = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || 0);
    const out = new Uint8Array(4 + metaBuf.byteLength + data.byteLength);
    new DataView(out.buffer).setUint32(0, metaBuf.byteLength, true);
    out.set(metaBuf, 4);
    out.set(data, 4 + metaBuf.byteLength);
    return out;
  }

  function unpackFrame(buf) {
    const ab = buf instanceof ArrayBuffer ? buf : (buf && buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : new ArrayBuffer(0));
    if (ab.byteLength < 4) return { meta: { error: '빈 바이너리 응답' }, bytes: new Uint8Array(0) };
    const metaLen = new DataView(ab).getUint32(0, true);
    const meta = JSON.parse(dec.decode(new Uint8Array(ab, 4, metaLen)));
    // .slice() guarantees 4-byte alignment (offset 4+metaLen may be unaligned)
    const bytes = new Uint8Array(ab, 4 + metaLen).slice();
    return { meta, bytes };
  }

  // ---- Korean collators matching Electron's localeCompare('ko') ----
  const koDirCollator = new Intl.Collator('ko', { sensitivity: 'base' });
  const koExCollator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

  function sortDirEntries(entries) {
    if (!Array.isArray(entries)) return entries;
    entries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : koDirCollator.compare(a.name, b.name)));
    return entries;
  }

  function sortExamplesList(res) {
    if (!res || typeof res !== 'object') return res;
    for (const k of ['sofia', 'pixel']) {
      if (Array.isArray(res[k])) {
        res[k].sort((a, b) => koExCollator.compare(a.name, b.name));
      }
    }
    return res;
  }

  // ---- Built-in Pixel plugin channel table (positional Electron args -> Tauri commands) ----
  const PIXEL_HANDLERS = {
    'editor:pixelApi': () => invoke('editor_pixel_api'),
    'fs:readAudio': async (file) => {
      const ab = await invoke('fs_read_audio', { file });
      const { meta, bytes } = unpackFrame(ab);
      if (meta.error) return meta;
      return { bytes, type: meta.type, size: meta.size, mtime: meta.mtime };
    },
    'dot:open': async (file) => {
      const ab = await invoke('dot_open', { file });
      const { meta, bytes } = unpackFrame(ab);
      if (meta.error) return meta;
      return Object.assign({}, meta, { rgba: bytes });
    },
    'dot:openDraft': async (file) => {
      const ab = await invoke('dot_open_draft', { file });
      const { meta, bytes } = unpackFrame(ab);
      if (meta.error) return meta;
      return Object.assign({}, meta, { rgba: bytes });
    },
    'dot:save': (file, w, h, rgba, meta, createOnly) => enqueueWrite(file, () => {
      const payload = packFrame({ file, w, h, meta: meta || null, createOnly: !!createOnly }, rgba);
      return invoke('dot_save', payload);
    }),
    'dot:draftSave': (file, w, h, rgba, meta) => enqueueWrite(file, () => {
      const payload = packFrame({ file, w, h, meta: meta || null }, rgba);
      return invoke('dot_draft_save', payload);
    }),
    'dot:draftClear': (file) => enqueueWrite(file, () => invoke('dot_draft_clear', { file })),
    'dot:stat': (file) => invoke('dot_stat', { file }),
    'shape:preview': (files) => invoke('shape_preview', { files }),
    'comp:pick': (dir) => invoke('comp_pick', { dir: dir || null }),
    'comp:import': (dir, paths, mod) => invoke('comp_import_cmd', { dir, paths, modName: mod }),
    'comp:preview': (srcDir, files, name) => invoke('comp_preview', { srcDir, files, name }),
  };

  const pixelChannels = Object.keys(PIXEL_HANDLERS);

  window.sofia = {
    start: async () => {
      await listenersReady;
      return invoke('ide_start');
    },
    ready: (timings) => invoke('ide_ready', { timings: timings || {} }),
    pickFolder: (title) => invoke('folder_pick', { title: title || null }),
    folderOpened: (dir) => invoke('folder_opened', { dir: dir || null }),
    recentFolders: (change) => invoke('folder_recent', { change: change || null }),
    saveLayout: (sizes) => invoke('layout_save', { sizes }),
    saveFontSize: (size) => invoke('editor_font_size', { size }),
    saveMinimap: (on) => invoke('editor_minimap', { on: !!on }),
    saveToolbarOrder: (order) => invoke('toolbar_order', { order: Array.isArray(order) ? order : [] }),
    list: async (dir) => sortDirEntries(await invoke('fs_list', { dir })),
    read: (file) => invoke('fs_read', { file }),
    readImage: (file) => invoke('fs_read_image', { file }),
    write: (file, text, bom) => enqueueWrite(file, () => invoke('fs_write', { file, text, bom: !!bom })),
    createFile: (dir, name) => invoke('fs_create', { dir, name }),
    movePath: (root, from, toDir) => invoke('fs_move', { root, from, toDir }),
    renamePath: (root, from, newName) => invoke('fs_rename', { root, from, newName }),
    createProject: (parentDir, name, template) => invoke('project_create', { parentDir, name, template: template || 'console' }),
    listExamples: async () => sortExamplesList(await invoke('examples_list')),
    openExternal: (url) => invoke('shell_open_external', { url }),
    aiSend: (req) => invoke('ai_send', { req }),
    aiStop: () => invoke('ai_stop'),
    aiOpen: (on) => invoke('ai_open', { on: !!on }),
    aiProvider: (provider) => invoke('ai_provider', { provider }),
    aiModel: (provider, model) => invoke('ai_model', { provider, model }),
    aiEffort: (effort) => invoke('ai_effort', { effort }),
    aiModels: (opts) => invoke('ai_models', { refresh: !!(opts && opts.refresh) }),
    onAiEvent: (f) => addListener('ai:event', f),
    copyLib: (projectDir, name, overwrite) => invoke('lib_copy', { projectDir, name, overwrite: !!overwrite }),
    listLibs: (projectDir) => invoke('lib_list', { projectDir: projectDir || null }),
    // Retired plugin-installer API: Pixel is built into Sofia Pixel IDE
    packages: {
      list: async () => ({
        entries: [{ id: 'pixel', name: 'Pixel', state: 'builtin' }],
        problems: [],
        restartNeeded: false,
      }),
      install: async () => ({ error: 'Sofia Pixel IDE에는 Pixel 호스트가 기본 내장되어 있습니다.' }),
      uninstall: async () => ({ error: 'Sofia Pixel IDE에는 Pixel 호스트가 기본 내장되어 있습니다.' }),
      restart: async () => ({ restarting: false }),
      remote: async () => ({ off: true, source: '', entries: [], problems: [], error: '' }),
      download: async () => ({ error: 'Sofia Pixel IDE에는 Pixel 호스트가 기본 내장되어 있습니다.' }),
    },
    toggleDevTools: () => invoke('win_devtools'),
    closeWindow: () => invoke('win_close'),
    ackClose: () => invoke('win_ack_close'),
    cancelClose: () => invoke('win_cancel_close'),
    forceClose: () => invoke('win_force_close'),
    flushWrites,
    onCloseRequested: (f) => addListener('ide:close-requested', f),
    run: (req) => invoke('run_start', { req }),
    stop: () => invoke('run_stop'),
    input: (line) => invoke('run_input', { line }),
    eof: () => invoke('run_eof'),
    onBegin: (f) => addListener('run:begin', f),
    onOutput: (f) => addListener('run:output', f),
    onEnd: (f) => addListener('run:end', f),
    plugin: {
      channels: pixelChannels,
      invoke: (channel, ...args) => {
        const handler = PIXEL_HANDLERS[channel];
        if (!handler) {
          return Promise.reject(new Error(`the plugin channel is not open: ${channel}`));
        }
        return Promise.resolve().then(() => handler(...args));
      },
    },
  };
})();
