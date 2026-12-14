// The pixel module for the editor's completion: what the host registers, with the names and words of the spec.
//
//   pixel --hostlist OUT        the host's registration list (바이트코드.md 8.6): the module's functions and
//                               constants, the classes with their parents and methods, each with its signature
//   pixel모듈-명세.md, 10장      the parameter names and a line of meaning, where the spec gives them
//
// The list is the truth (it is what the compiler checks against); the spec only adds names and words. A name
// from the spec is used only when its count fits the signature, so a stale spec cannot give wrong arguments.
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// the signature letters of native.py (TYPES) and C sf_Reg
const TYPE_NAMES = { n: 'num', i: 'int', s: 'str', b: 'bool', l: 'list', d: 'dict', f: 'func', c: 'class', o: 'obj', a: 'any' };

// 'nf|n' -> { req: ['num', 'func'], opt: ['num'], rest: false }; null when not checked (no signature)
function parseSig(sig) {
  if (sig == null) {
    return null;
  }
  const out = { req: [], opt: [], rest: false };
  let into = out.req;
  for (const ch of sig) {
    if (ch === '|') {
      into = out.opt;
    } else if (ch === '*') {
      out.rest = true;
    } else {
      into.push(TYPE_NAMES[ch] || ch);
    }
  }
  return out;
}

// 'down:func(s)' -> ['down', { kind: 'func', sig }]; 'INF:num' -> ['INF', { kind: 'num' }]
function parseMember(text) {
  const m = /^([A-Za-z_]\w*):(\w+)(?:\(([^)]*)\))?$/.exec(text);
  if (!m) {
    return null;
  }
  return [m[1], m[2] === 'func' ? { kind: 'func', sig: parseSig(m[3] === undefined ? null : m[3]) } : { kind: m[2] }];
}

function parseMembers(text) {
  const out = {};
  for (const part of (text || '').split(',')) {
    const mm = part && parseMember(part.trim());
    if (mm) {
      out[mm[0]] = mm[1];
    }
  }
  return out;
}

// The registration list -> { modules: { pixel: { members, classes: { Circle: { parent, fields, methods } } } } }
function parseHostList(text) {
  const api = { modules: {}, globals: {} };
  const mod = (name) => (api.modules[name] = api.modules[name] || { members: {}, classes: {} });
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = /^class (\S+) parent=(\S*) fields=(\S*) methods=(\S*)$/.exec(line))) {
      const [full, parent, fields, methods] = m.slice(1);
      const dot = full.lastIndexOf('.');
      const owner = dot >= 0 ? mod(full.slice(0, dot)).classes : (api.globals.classes = api.globals.classes || {});
      owner[full.slice(dot + 1)] = {
        parent: parent ? parent.slice(parent.lastIndexOf('.') + 1) : null,
        fields: fields ? fields.split(',').filter(Boolean) : [],
        methods: parseMembers(methods),
      };
    } else if ((m = /^module (\S+) ?(.*)$/.exec(line))) {
      Object.assign(mod(m[1]).members, parseMembers(m[2]));
    }
  }
  return api;
}

// ---------------------------------------------------------------- the spec's names and words

const plain = (s) => s.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();

// 'r [, color]' -> ['r', 'color']; 'b' -> ['b']; '' -> []
function paramNames(text) {
  return text.replace(/[[\]]/g, ' ').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z_]\w*$|^\.\.\.$/.test(s));
}

// Chapter 10 of the spec (10.4 to 10.11) -> { fn: { 'px.width': { params: [names, …], doc } }, method: { 'Display.setX': … } }
// Table rows: the backticked calls of the first cell get the last cell as their meaning. A bold line or a
// heading `px.X(…)` gives the words after the dash. Other backticked calls give the parameter names only.
function parseSpecDocs(text) {
  const docs = { fn: {}, method: {} };
  // 10.4 (the module's functions) to 10.11: the reference part. Not the history of 10.13 nor the tests of 10.12.
  const start = text.search(/^### 10\.4 /m);
  const end = text.search(/^### 10\.12 /m);
  const body = start >= 0 ? text.slice(start, end > start ? end : undefined) : text;
  // A method belongs to the class whose part of the spec it is in: the common ones (10.5, 10.6) to Display, the
  // others to the class of the heading or the bold line above (`play` of Sprite is not `play` of Sound).
  let owners = [];
  const put = (name, params, doc) => {
    if (!name.startsWith('px.')) {
      for (const o of owners.length ? owners : ['*']) {
        putIn(docs.method, `${o}.${name}`, params, doc);
      }
      return;
    }
    putIn(docs.fn, name, params, doc);
  };
  const putIn = (into, name, params, doc) => {
    const was = into[name] || (into[name] = { params: [], doc: '' });
    if (params) {
      was.params.push(params);                 // every way the spec writes it; the one that fits is used
    }
    if (!was.doc && doc) {
      was.doc = doc;
    }
  };
  const CALL = /`((?:px\.)?[A-Za-z_]\w*)(\(([^`)]*)\))?[^`]*`/g;
  let inCode = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      continue;
    }
    const classesIn = (t) => [...t.matchAll(/`px\.([A-Z]\w*)/g)].map((x) => x[1]);
    if (/^#+ /.test(line)) {
      owners = classesIn(line);
      if (!owners.length && /^### 10\.[56] /.test(line)) {
        owners = ['Display'];
      }
    } else if (/^\*\*`px\.[A-Z]/.test(line)) {
      owners = classesIn(line.split('—')[0]);
    }
    let doc = '';
    let scan = line;
    if (/^\|/.test(line) && !/^\|[-| ]+\|$/.test(line)) {
      const cells = line.split('|').slice(1, -1);
      if (cells.length >= 2) {
        doc = plain(cells[cells.length - 1]);
        scan = cells.slice(0, cells.length - 1).join('|');
      }
    } else {
      const m = /^(?:#+ [\d.]+ .*?|\*\*`px\.[^`]+`\*\*(?:, \*\*`px\.[^`]+`\*\*)*)\s+—\s+(.*)$/.exec(line);
      if (m && /`px\./.test(line)) {
        doc = plain(m[1]);
        scan = line.slice(0, line.indexOf('—'));
      } else if (/^#+ /.test(line)) {
        const h = /^#+ [\d.]+ (.*?) `/.exec(line);
        doc = h ? plain(h[1]) : '';
      }
    }
    let m;
    CALL.lastIndex = 0;
    while ((m = CALL.exec(scan))) {
      const params = m[2] !== undefined ? paramNames(m[3]) : null;
      put(m[1], params, doc);
    }
    if (scan !== line) {                       // the rest of the line: the names only
      CALL.lastIndex = 0;
      const rest = line.slice(scan.length);
      while ((m = CALL.exec(rest))) {
        if (m[2] !== undefined) {
          put(m[1], paramNames(m[3]), '');
        }
      }
    }
  }
  return docs;
}

// The spec's ways of writing a call that fit the signature (from the required count to all), without the ones
// that only leave out optional names of another: `px.Text(s)` goes in `px.Text(s [, color])`, but `px.DotMap(rows)`
// and `px.DotMap(w, h)` stay two ways (the host checks the first argument itself: `any`).
function fittingWays(sig, ways) {
  if (!sig) {
    return [];
  }
  const max = sig.req.length + sig.opt.length;
  const fit = [];
  for (const names of ways || []) {
    const n = names.filter((x) => x !== '...');
    if (n.length >= sig.req.length && (n.length <= max || sig.rest) && !fit.some((f) => f.join() === n.join())) {
      fit.push(n.slice(0, Math.max(max, sig.req.length)));
    }
  }
  const prefix = (a, b) => a.length < b.length && a.every((x, k) => x === b[k]);
  return fit.filter((a) => !fit.some((b) => prefix(a, b)));
}

// The list and the spec together: every function gets { params: [{ name, type, optional }], rest, doc [, overloads] }.
function buildPixelApi(hostListText, specText) {
  const list = parseHostList(hostListText);
  const pixel = list.modules.pixel || { members: {}, classes: {} };
  const docs = specText ? parseSpecDocs(specText) : { fn: {}, method: {} };
  const fnOf = (sig, names, doc, overloads = true) => {
    if (!sig) {
      return { params: null, rest: true, doc: doc || '' };
    }
    const ways = fittingWays(sig, names).filter((w) => overloads || w.length === sig.req.length + sig.opt.length);
    const types = [...sig.req.map((t) => [t, false]), ...sig.opt.map((t) => [t, true])];
    const paramsOf = (named, count) => types.slice(0, count).map(([type, optional], k) => ({
      name: named && named[k] ? named[k] : type, type, optional: optional || k >= named.length }));
    const full = ways.find((w) => w.length === types.length);
    const out = {
      params: types.map(([type, optional], k) => ({ name: full ? full[k] : type, type, optional })),
      rest: sig.rest,
      doc: doc || '',
    };
    if (ways.length > 1) {                     // two ways of calling it: shown as two signatures
      out.overloads = ways.map((w) => paramsOf(w, w.length).map((p) => Object.assign(p, { optional: false })));
    }
    return out;
  };
  const out = { functions: {}, constants: {}, classes: {} };
  for (const [name, m] of Object.entries(pixel.members)) {
    const d = docs.fn[`px.${name}`] || {};
    if (m.kind === 'func') {
      out.functions[name] = fnOf(m.sig, d.params, d.doc);
    } else {
      out.constants[name] = { type: m.kind, doc: d.doc || '' };
    }
  }
  for (const [name, c] of Object.entries(pixel.classes)) {
    const d = docs.fn[`px.${name}`] || {};
    const methods = {};
    for (const [mname, mm] of Object.entries(c.methods)) {
      if (mname === 'init') {
        continue;
      }
      let md = {};
      for (let k = name; k; k = pixel.classes[k] && pixel.classes[k].parent) {
        if (docs.method[`${k}.${mname}`]) {
          md = docs.method[`${k}.${mname}`];
          break;
        }
      }
      if (!md.params) {
        md = docs.method[`*.${mname}`] || {};
      }
      methods[mname] = fnOf(mm.sig, md.params, md.doc, false);
    }
    const init = c.methods.init;
    out.classes[name] = {
      parent: c.parent,
      fields: c.fields,
      init: init ? fnOf(init.sig, d.params, d.doc) : { params: [], rest: false, doc: d.doc || '' },
      doc: d.doc || '',
      methods,
    };
  }
  return out;
}

const { pixelExeFor } = require('./hosts/pixel.js');

// The API of this pixel.exe, from the cache when the exe and the spec are the ones it was made from.
// -> { api, from: 'cache' | 'host' } or { error }
function loadPixelApi({ exe, spec = null, cacheFile = null }) {
  if (!exe || !fs.existsSync(exe)) {
    return { error: `pixel 호스트가 없습니다: ${exe || '(못 찾음)'}` };
  }
  const st = fs.statSync(exe);
  let specText = null;
  let specKey = '';
  if (spec && fs.existsSync(spec)) {
    specText = fs.readFileSync(spec, 'utf8');
    const ss = fs.statSync(spec);
    specKey = `${ss.size}:${ss.mtimeMs}`;
  }
  const key = `${exe}|${st.size}:${st.mtimeMs}|${specKey}|2`;
  if (cacheFile) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (c.key === key) {
        return { api: c.api, from: 'cache' };
      }
    } catch (e) {
      // no cache yet, or a broken one: make it again
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-hostlist-'));
  try {
    const out = path.join(tmp, 'pixel.hostlist');
    const r = childProcess.spawnSync(exe, ['--hostlist', out], { timeout: 15000, windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(out)) {
      return { error: `pixel --hostlist가 실패했습니다: ${(r.stderr || '').toString().trim() || r.error || r.status}` };
    }
    const api = buildPixelApi(fs.readFileSync(out, 'utf8'), specText);
    if (cacheFile) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ key, api }));
      } catch (e) {
        // no cache: the next start asks the host again
      }
    }
    return { api, from: 'host' };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { parseSig, parseHostList, parseSpecDocs, buildPixelApi, pixelExeFor, loadPixelApi, TYPE_NAMES };
