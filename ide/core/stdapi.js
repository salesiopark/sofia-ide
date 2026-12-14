// The standard library for the editor's completion: the names the VM has and the signatures and words of the docs.
//
//   2-c/src/sf_lib.c         the names: the basic functions, the pre-declared modules (str, list, dict, math) and
//                            the standard modules a file imports (os, json, bit, file). This is the truth.
//   표준함수모듈.md 3~8장     `s:split(sep)` → 리스트 | 뜻 …   the parameters, what it gives, a line of meaning
//   표준함수.md 0장           the basic functions the same way
//
// The VM checks the arguments of these itself (no signature string), so the parameters come from the docs only and
// have no types. A name the docs do not show gets `(…)`; a name only the docs show (a removed one) is left out.
// `npm run stdlib` (node tools/make-stdlib.js, in sofia-ide) writes app/stdlib-api.json from this; a test checks the file is up to date.
'use strict';

const fs = require('fs');
const path = require('path');

// the C lists of sf_lib.c: { BASIC: [...], STR_F: [...], ... }
function cLists(src) {
  const out = {};
  const re = /static const char \*const (\w+)\[\] = \{([^}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    out[m[1]] = [...m[2].matchAll(/"(\w+)"/g)].map((x) => x[1]);
  }
  return out;
}

// 'i [, j]' -> [{ name: 'i', optional: false }, { name: 'j', optional: true }], rest for '...'
function parseParams(text) {
  const params = [];
  let rest = false;
  let depth = 0;
  for (const tok of text.match(/\.\.\.|[A-Za-z_]\w*|\[|\]/g) || []) {
    if (tok === '[') {
      depth++;
    } else if (tok === ']') {
      depth--;
    } else if (tok === '...') {
      rest = true;
    } else {
      params.push({ name: tok, optional: depth > 0 });
    }
  }
  return { params, rest };
}

// '→ 새 리스트', '→ 문자열' … -> 'list', 'str', 'dict', 'num', 'bool' (the first that the words name)
function returnType(text) {
  if (!text) {
    return null;
  }
  const kinds = [['리스트', 'list'], ['딕셔너리', 'dict'], ['문자열', 'str'], ['불리언', 'bool'], ['숫자', 'num'], ['번호', 'num'], ['위치', 'num']];
  let best = null;
  for (const [word, t] of kinds) {
    const k = text.indexOf(word);
    if (k >= 0 && (!best || k < best[0])) {
      best = [k, t];
    }
  }
  return best ? best[1] : null;
}

const plain = (s) => s.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();

// The table rows of a doc: [{ calls: [{ owner, name, params, rest }], returns, doc }]
// owner: 's' 'l' 'd' 'fmt' (a `:` call), 'math' 'os' … (a module), '' (a basic function)
function docRows(text, { from = null, skip = /없앤|없는 것|권하지 않는/ } = {}) {
  const rows = [];
  let on = from === null;
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    const h = /^(#+) (.*)$/.exec(line);
    if (h) {
      if (from && from.test(line)) {
        on = true;
      }
      skipping = skip.test(h[2]);
      continue;
    }
    if (!on || skipping || !/^\| `/.test(line)) {
      continue;
    }
    const cells = line.split('|').slice(1, -1);
    if (cells.length < 2) {
      continue;
    }
    const first = cells[0];
    const calls = [];
    for (const c of first.matchAll(/`(?:([A-Za-z_]\w*)([.:]))?([A-Za-z_]\w*)(?:\(([^`)]*)\))?`/g)) {
      const owner = c[1] || '';
      if (c[4] === undefined && !(c[2] === '.' && /^[A-Z_]+$/.test(c[3]))) {
        continue;                               // `nil`, `v`: not a call (but `math.PI` is a constant)
      }
      calls.push(Object.assign({ owner, colon: c[2] === ':', name: c[3], constant: c[4] === undefined }, c[4] === undefined ? {} : parseParams(c[4])));
    }
    if (!calls.length) {
      continue;
    }
    const arrow = first.indexOf('→');
    rows.push({ calls, returns: arrow >= 0 ? returnType(first.slice(arrow)) : null, doc: plain(cells[1]) });
  }
  return rows;
}

const COLON_OWNER = { s: 'str', fmt: 'str', l: 'list', d: 'dict' };

// Everything together -> the JSON of app/stdlib-api.json
function buildStdApi(sofiaRoot) {
  const coreSub = path.join(sofiaRoot, 'sofia-script');
  const coreRoot = fs.existsSync(path.join(coreSub, '2-c', 'src', 'sf_lib.c')) ? coreSub : sofiaRoot;
  const lists = cLists(fs.readFileSync(path.join(coreRoot, '2-c', 'src', 'sf_lib.c'), 'utf8'));
  const modText = fs.readFileSync(path.join(coreRoot, '표준함수모듈.md'), 'utf8');
  const basicText = fs.readFileSync(path.join(coreRoot, '표준함수.md'), 'utf8');
  const rows = [...docRows(modText, { from: /^## 3\. / }), ...docRows(basicText.split(/^## 1\. /m)[0])];

  // every way the docs write a name: 'math.random' -> [{ params, rest, returns, doc }, …]
  const ways = {};
  for (const r of rows) {
    for (const c of r.calls) {
      const key = c.colon ? `${COLON_OWNER[c.owner] || c.owner}:${c.name}` : c.owner ? `${c.owner}.${c.name}` : c.name;
      (ways[key] = ways[key] || []).push({ params: c.params, rest: c.rest, constant: c.constant, returns: r.returns, doc: r.doc });
    }
  }
  const fnOf = (key) => {
    const w = (ways[key] || []).filter((x) => !x.constant);
    if (!w.length) {
      return { params: null, rest: true, doc: '', returns: null };
    }
    const longest = w.reduce((a, b) => (b.params.length > a.params.length ? b : a));
    const out = { params: longest.params, rest: w.some((x) => x.rest), doc: w[0].doc, returns: w[0].returns };
    const distinct = w.filter((x, k) => w.findIndex((y) => JSON.stringify(y.params) === JSON.stringify(x.params)) === k);
    if (distinct.length > 1) {                   // math.random() and math.random(a, b)
      out.overloads = distinct.map((x) => x.params);
      out.params = longest.params.map((p) => Object.assign({}, p, { optional: true }));
    }
    return out;
  };
  const mod = (name, names, extra = {}) => {
    const m = Object.assign({ functions: {}, constants: {}, classes: {} }, extra);
    for (const n of names || []) {
      m.functions[n] = fnOf(`${name}.${n}`);
    }
    return m;
  };
  const api = { modules: {}, colon: {}, basic: {}, globals: {} };
  api.modules.str = mod('str', lists.STR_F, { preloaded: true });
  api.modules.list = mod('list', lists.LIST_F, { preloaded: true });
  api.modules.dict = mod('dict', lists.DICT_F, { preloaded: true });
  api.modules.math = mod('math', lists.MATH_F, { preloaded: true });
  for (const c of ['PI', 'HUGE']) {
    const w = (ways[`math.${c}`] || [])[0];
    api.modules.math.constants[c] = { type: 'num', doc: w ? w.doc : '' };
  }
  for (const [name, list] of [['os', 'OS_F'], ['json', 'JSON_F'], ['bit', 'BIT_F'], ['file', 'FILE_F']]) {
    api.modules[name] = mod(name, lists[list], { importable: true });
  }
  // `str.upper` as a value, `s:upper()` as a call: the module's entry is the colon one where the docs write it so
  for (const [t, names] of [['str', lists.STR_COLON], ['list', lists.LIST_F], ['dict', lists.DICT_F]]) {
    api.colon[t] = {};
    for (const n of names || []) {
      api.colon[t][n] = fnOf(`${t}:${n}`);
      if (!ways[`${t}.${n}`]) {
        api.modules[t].functions[n] = api.colon[t][n];
      }
    }
  }
  // the string functions whose rows name no result but give a string (`s:upper()`, `s:upper():trim()` follows on)
  for (const n of ['upper', 'lower', 'trim', 'rep', 'format']) {
    if (api.colon.str && api.colon.str[n] && !api.colon.str[n].returns) {
      api.colon.str[n].returns = 'str';
    }
  }
  for (const n of lists.BASIC || []) {
    api.basic[n] = fnOf(n);
  }
  const g = /^\| `global` \(딕셔너리\) \| ([^|]*)\|/m.exec(basicText);
  api.globals.global = { type: 'dict', doc: g ? plain(g[1]) : '' };
  return api;
}

module.exports = { buildStdApi, docRows, parseParams, returnType, cLists };
