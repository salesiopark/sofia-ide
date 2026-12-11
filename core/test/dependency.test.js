'use strict';
// The direction of the dependencies. sofia-ide is the base the host plugins are installed on (pixel, later others): it must not need
// any of them. A plugin leans on the core, never the other way round. These tests read the core's own sources and fail when a plugin
// has leaked back into it:
//   - the code (comments cut out) names no word of the pixel plugin,
//   - a source file requires only the core's own files, Node's modules and the packages the core lists,
//   - index.html loads only files of the core, and has the two marks the plugins' parts are put into,
//   - the preload asks only for channels the core's main process answers (a plugin's channels pass through plugin.invoke),
//   - the core starts with no plugin, and no file or package of it is named for one.
// Comments may name pixel: as the example of a plugin they explain the extension points.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

const ROOT = path.resolve(__dirname, '..', '..');
const PKG = require('../../package.json');
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const read = (f) => fs.readFileSync(f, 'utf8');

// JavaScript without its comments (strings, template texts and regular expressions are kept as they are)
function stripComments(src) {
  let out = '';
  let i = 0;
  let last = '';                          // the last significant char outside a comment (tells a regular expression from a division)
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') {
        j += src[j] === '\\' ? 2 : 1;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      last = c;
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (depth === 0 && src[j] === '`') {
          break;
        }
        if (src[j] === '$' && src[j + 1] === '{') {
          depth++;
          j += 2;
          continue;
        }
        if (depth > 0 && src[j] === '}') {
          depth--;
        }
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      last = '`';
      continue;
    }
    if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '[') {
          inClass = true;
        } else if (src[j] === ']') {
          inClass = false;
        } else if (src[j] === '/' && !inClass) {
          break;
        }
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      last = '/';
      continue;
    }
    out += c;
    if (!/\s/.test(c)) {
      last = c;
    }
    i++;
  }
  return out;
}

// the code of a source file: comments cut, by the kind of file
function codeOf(file) {
  const text = read(file);
  if (file.endsWith('.js')) {
    return stripComments(text);
  }
  if (file.endsWith('.html')) {
    return text.replace(/<!--[\s\S]*?-->/g, '');
  }
  if (file.endsWith('.css')) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '');
  }
  return text;
}

function walk(dir, keep) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && !(full === path.join(ROOT, 'core', 'test'))) {
        out.push(...walk(full, keep));
      }
    } else if (keep(full)) {
      out.push(full);
    }
  }
  return out;
}

// the sources of the core: the page and the main process, the run core, the tools, the grammar, the standard library's names
const SOURCES = ['app', 'core', 'tools', 'grammar'].flatMap((d) => walk(path.join(ROOT, d), (f) => /\.(js|html|css|json)$/.test(f)));
// the checks of the bare core name what must not be in it (plugin words), so that file alone is left out of the word scan
const NAMES_WHAT_IS_ABSENT = new Set(['app/selftest-core.js']);

// what is only a plugin's: the pixel module and its editors (dot, Shape, 복합개체 / ani), sound, the game
const PLUGIN_WORDS = /pixel|도트|픽셀|게임|벽돌|dotEditor|dot-(core|editor|anim)|shape-(core|editor)|\.shape\.json|comp-(core|editor)|스프라이트|readAudio|\bani[-_.]/i;

test('the core\'s code names no word of the pixel plugin (comments aside)', () => {
  assert.ok(SOURCES.length >= 15, `only ${SOURCES.length} source files found`);
  const found = [];
  for (const f of SOURCES) {
    if (NAMES_WHAT_IS_ABSENT.has(rel(f))) {
      continue;
    }
    codeOf(f).split('\n').forEach((line, k) => {
      const m = PLUGIN_WORDS.exec(line);
      if (m) {
        found.push(`${rel(f)}:${k + 1}: "${m[0]}" in ${line.trim().slice(0, 100)}`);
      }
    });
  }
  assert.deepStrictEqual(found, []);
});

test('the core requires only its own files, the modules of Node, electron and the packages it lists', () => {
  const allowed = new Set([...Object.keys(PKG.dependencies || {}), ...Object.keys(PKG.devDependencies || {}), 'electron']);
  const bad = [];
  for (const f of SOURCES.filter((x) => x.endsWith('.js'))) {
    const code = codeOf(f);
    for (const m of code.matchAll(/\brequire\(\s*(['"`])([^'"`]+)\1\s*\)/g)) {
      const name = m[2];
      if (name.startsWith('.')) {
        const target = path.resolve(path.dirname(f), name);
        const found = [target, `${target}.js`, `${target}.json`, path.join(target, 'index.js')].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
        if (!found) {
          bad.push(`${rel(f)}: ${name} is not a file`);
        } else if (path.relative(ROOT, found).startsWith('..') || path.isAbsolute(path.relative(ROOT, found))) {
          bad.push(`${rel(f)}: ${name} leaves the core`);
        }
      } else {
        const pkg = name.replace(/^node:/, '').split('/')[0];
        if (!builtinModules.includes(name.replace(/^node:/, '')) && !builtinModules.includes(pkg) && !allowed.has(name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : pkg)) {
          bad.push(`${rel(f)}: ${name} is no module of Node and no package of the core`);
        }
      }
    }
    // a require that is not a plain name can reach anywhere: only two are allowed, each in its one place: the one that loads the
    // product's own checks (a profile's selftest file: ide-main.js) and the one that loads a plugin package's main (plugin-catalog.js)
    const dynamic = [...code.matchAll(/\brequire\(\s*[^'"`\s)\[]/g)];       // (require([...]) is the page's AMD loader, Monaco's, not Node's)
    const expected = { 'app/ide-main.js': 1, 'app/plugin-catalog.js': 1 }[rel(f)] || 0;
    if (dynamic.length !== expected) {
      bad.push(`${rel(f)}: ${dynamic.length} require() of a computed name (${expected} expected)`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

test('index.html loads only files of the core, and has the two marks that the plugins\' parts are put into', () => {
  const file = path.join(ROOT, 'app', 'index.html');
  const html = read(file);
  const W = require('../../app/plugin-web.js');
  assert.ok(html.includes(W.STYLES_MARK) && html.includes(W.SCRIPTS_MARK), 'a mark is missing');
  assert.ok(html.indexOf(W.SCRIPTS_MARK) > html.indexOf('src="ide-api.js"'), 'the plugins load after ide-api.js');
  assert.ok(html.indexOf(W.SCRIPTS_MARK) < html.indexOf('src="renderer.js"'), 'the plugins load before renderer.js');
  const refs = [...codeOf(file).matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 6, refs.join());
  for (const r of refs) {
    assert.ok(!/^[a-z]+:/i.test(r), `${r} is not a file of the core`);
    const target = path.resolve(path.dirname(file), r);
    assert.ok(fs.existsSync(target), `${r} does not exist`);
    assert.ok(!path.relative(ROOT, target).startsWith('..'), `${r} leaves the core`);
    assert.ok(!PLUGIN_WORDS.test(r), `${r} is a plugin's file`);
  }
});

test('the preload asks only for what the core\'s main process answers; the plugins\' channels pass through plugin.invoke', () => {
  const preload = codeOf(path.join(ROOT, 'app', 'preload.js'));
  const main = codeOf(path.join(ROOT, 'app', 'ide-main.js'));
  const asked = new Set([...preload.matchAll(/\b(?:invoke|send|sendSync)\(\s*'([a-z]+:[A-Za-z]+)'/g)].map((m) => m[1]));
  const answered = new Set([...main.matchAll(/\bipcMain\.(?:handle|handleOnce|on|once)\(\s*'([a-z]+:[A-Za-z]+)'/g)].map((m) => m[1]));
  assert.ok(asked.size >= 25 && answered.size >= 25, `${asked.size} asked, ${answered.size} answered`);
  assert.deepStrictEqual([...asked].filter((c) => !answered.has(c)), [], 'a channel the main process of the core does not answer');
  assert.ok(/\bplugin\s*:\s*\{/.test(preload) && preload.includes('sofia-plugin-ipc'), 'the way for a plugin\'s channels is gone');
});

test('the core starts with no plugin, and no file or package of it is named for one', () => {
  assert.strictEqual(PKG.main, 'app/core-main.js');
  assert.ok(/startIde\(\s*\{\s*id:\s*'core',\s*plugins:\s*\[\s*\]\s*\}\s*\)/.test(codeOf(path.join(ROOT, 'app', 'core-main.js'))), 'core-main.js starts a plugin');
  const names = [...SOURCES, ...walk(path.join(ROOT, 'app'), () => true)].map((f) => path.basename(f));
  assert.deepStrictEqual(names.filter((n) => PLUGIN_WORDS.test(n) || /^(png|dot|shape|comp)[-.]/i.test(n)), [], 'a file named for a plugin');
  assert.deepStrictEqual(Object.keys({ ...PKG.dependencies, ...PKG.devDependencies, ...PKG.scripts }).filter((k) => PLUGIN_WORDS.test(k)), []);
  assert.ok(!('pixel' in (PKG.dependencies || {})));
});
