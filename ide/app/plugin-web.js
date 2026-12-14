// The parts of the page a plugin brings (scripts and styles), and how the page gets them. Used by main.js; it needs
// nothing but Node, so the rules are tested without Electron (core/test/plugin-web.test.js).
//
// A plugin that has page parts says so:   plugin.web = { root: <folder>, scripts: ['a.js', 'b.js'], styles: ['p.css'] }
//   root      the folder the files are in (not served as a whole: only the listed files)
//   scripts   in the order they must load (they load before renderer.js, after ide-api.js)
//   styles    loaded after style.css
// The page gets them at  app://ide/plugin/<plugin id>/<file>  (the same origin as the page: the CSP needs no change), and
// the two marks of index.html are filled with their tags. Nothing a plugin gives is put into the page but a name that has
// passed the checks here: a plain file name (letters, digits, - _ .) ending in .js or .css, and a plugin id of its own.
'use strict';

const path = require('path');

const ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const FILE_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(js|css)$/;
const STYLES_MARK = '<!--SOFIA-PLUGIN-STYLES-->';
const SCRIPTS_MARK = '<!--SOFIA-PLUGIN-SCRIPTS-->';

// The plugins' page parts, checked: [{ id, root, scripts, styles }] (a plugin with none is left out). Throws on a bad one.
function webOf(plugins) {
  const out = [];
  const seen = new Set();
  for (const p of plugins) {
    if (!p.web) {
      continue;
    }
    const { root, scripts = [], styles = [] } = p.web;
    if (typeof p.id !== 'string' || !ID_RE.test(p.id) || seen.has(p.id)) {
      throw new Error(`plugin ${p.id}: the id is not a name of its own (${ID_RE})`);
    }
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
      throw new Error(`plugin ${p.id}: web.root must be an absolute folder`);
    }
    for (const [kind, list, ext] of [['scripts', scripts, 'js'], ['styles', styles, 'css']]) {
      if (!Array.isArray(list)) {
        throw new Error(`plugin ${p.id}: web.${kind} must be a list of file names`);
      }
      for (const f of list) {
        const m = typeof f === 'string' ? FILE_RE.exec(f) : null;
        if (!m || m[1] !== ext) {
          throw new Error(`plugin ${p.id}: web.${kind} has ${JSON.stringify(f)}, not a plain .${ext} file name`);
        }
      }
      if (new Set(list).size !== list.length) {
        throw new Error(`plugin ${p.id}: web.${kind} names a file twice`);
      }
    }
    seen.add(p.id);
    out.push({ id: p.id, root, scripts: [...scripts], styles: [...styles] });
  }
  return out;
}

// index.html with the tags of the plugins' parts in its two marks (a mark that is missing is an error: a plugin would be silent)
function pageHtml(html, webs) {
  if (!html.includes(STYLES_MARK) || !html.includes(SCRIPTS_MARK)) {
    throw new Error('index.html lacks the marks of the plugins\' styles and scripts');
  }
  const url = (w, f) => `app://ide/plugin/${w.id}/${f}`;
  const styles = webs.flatMap((w) => w.styles.map((f) => `<link rel="stylesheet" href="${url(w, f)}">`)).join('\n');
  const scripts = webs.flatMap((w) => w.scripts.map((f) => `<script src="${url(w, f)}"></script>`)).join('\n');
  return html.replace(STYLES_MARK, () => styles).replace(SCRIPTS_MARK, () => scripts);
}

// The file of a request for plugin/<id>/<file> (rel: the path after app://ide/, decoded once): its full path, or null when
// the id is not a plugin's or the file is not one of the files it listed.
function pluginFile(webs, rel) {
  const m = /^plugin\/([^/\\]+)\/([^/\\]+)$/.exec(rel);
  if (!m) {
    return null;
  }
  const w = webs.find((x) => x.id === m[1]);
  if (!w || !(w.scripts.includes(m[2]) || w.styles.includes(m[2]))) {
    return null;
  }
  return path.join(w.root, m[2]);
}

// A path inside root, from the path of a request: the full path, or null when it leaves root (or is root itself)
function insideRoot(root, rel) {
  const full = path.resolve(root, rel);
  const r = path.relative(root, full);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? full : null;
}

module.exports = { webOf, pageHtml, pluginFile, insideRoot, STYLES_MARK, SCRIPTS_MARK };
