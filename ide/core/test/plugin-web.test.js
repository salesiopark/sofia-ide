'use strict';
// The page parts of the plugins (app/plugin-web.js): what main.js serves at app://ide/plugin/<id>/<file> and puts into
// index.html, and the names it refuses. These rules are the guard of the page's files, so they are tested without Electron.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const W = require('../../app/plugin-web.js');

const ROOT = path.resolve(__dirname, '..', '..', 'app');
const plug = (id, web) => ({ id, web });

test('webOf: the plugins with page parts, checked and copied; one without is left out', () => {
  const webs = W.webOf([{ id: 'none' }, plug('rig', { root: ROOT, scripts: ['a.js', 'b.min.js'], styles: ['rig.css'] })]);
  assert.deepStrictEqual(webs, [{ id: 'rig', root: ROOT, scripts: ['a.js', 'b.min.js'], styles: ['rig.css'] }]);
  assert.deepStrictEqual(W.webOf([plug('rig', { root: ROOT })]), [{ id: 'rig', root: ROOT, scripts: [], styles: [] }]);
});

test('webOf: names that are not plain file names, ids that are not names, and a relative root are refused', () => {
  const bad = (web, re) => assert.throws(() => W.webOf([plug('rig', web)]), re);
  for (const f of ['../a.js', 'a/b.js', 'a\\b.js', '..\\a.js', 'a.js ', 'a.html', 'a.js"><script>x</script>', 'a%2e.js', '', '.js', 'a.js?x', 7, null]) {
    bad({ root: ROOT, scripts: [f] }, /not a plain \.js file name/);
  }
  bad({ root: ROOT, styles: ['a.js'] }, /not a plain \.css file name/);
  bad({ root: ROOT, scripts: ['a.css'] }, /not a plain \.js file name/);
  bad({ root: ROOT, scripts: ['a.js', 'a.js'] }, /twice/);
  bad({ root: ROOT, scripts: 'a.js' }, /list of file names/);
  bad({ root: 'app', scripts: ['a.js'] }, /absolute/);
  bad({ scripts: ['a.js'] }, /absolute/);
  for (const id of ['Rig', '1rig', '', 'a b', 'a/b', '../x', 'a'.repeat(30), undefined]) {
    assert.throws(() => W.webOf([plug(id, { root: ROOT })]), /not a name of its own/);
  }
  assert.throws(() => W.webOf([plug('rig', { root: ROOT }), plug('rig', { root: ROOT })]), /not a name of its own/);
});

test('pageHtml: the tags of the plugins in the two marks, in the order given; a page without the marks is refused', () => {
  const html = `<head>\n${W.STYLES_MARK}\n</head><body>\n${W.SCRIPTS_MARK}\n<script src="renderer.js"></script></body>`;
  const webs = W.webOf([plug('one', { root: ROOT, scripts: ['a.js', 'b.js'], styles: ['one.css'] }), plug('two', { root: ROOT, scripts: ['c.js'] })]);
  const out = W.pageHtml(html, webs);
  assert.strictEqual(out, '<head>\n<link rel="stylesheet" href="app://ide/plugin/one/one.css">\n</head><body>\n'
    + '<script src="app://ide/plugin/one/a.js"></script>\n<script src="app://ide/plugin/one/b.js"></script>\n<script src="app://ide/plugin/two/c.js"></script>\n'
    + '<script src="renderer.js"></script></body>');
  assert.strictEqual(W.pageHtml(html, []), '<head>\n\n</head><body>\n\n<script src="renderer.js"></script></body>', 'no plugin: the marks are emptied');
  assert.throws(() => W.pageHtml('<head></head>', webs), /marks/);
});

test('pluginFile: only the files a plugin listed, under its id; nothing else, whatever the path', () => {
  const webs = W.webOf([plug('one', { root: ROOT, scripts: ['a.js'], styles: ['one.css'] })]);
  assert.strictEqual(W.pluginFile(webs, 'plugin/one/a.js'), path.join(ROOT, 'a.js'));
  assert.strictEqual(W.pluginFile(webs, 'plugin/one/one.css'), path.join(ROOT, 'one.css'));
  for (const rel of ['plugin/one/b.js', 'plugin/two/a.js', 'plugin/one/../a.js', 'plugin/one/', 'plugin//a.js', 'plugin/one/a.js/x',
    'plugin/one/..\\a.js', 'plugin/..\\one/a.js', 'plugin/one', 'plugin', 'plugin/__proto__/a.js', 'plugin/constructor/a.js', 'app/a.js', '']) {
    assert.strictEqual(W.pluginFile(webs, rel), null, rel);
  }
  assert.strictEqual(W.pluginFile([], 'plugin/one/a.js'), null);
});

test('insideRoot: a path inside the root, and not the root itself or what leaves it', () => {
  assert.strictEqual(W.insideRoot(ROOT, 'app/index.html'), path.join(ROOT, 'app', 'index.html'));
  assert.strictEqual(W.insideRoot(ROOT, 'a/b/../c.js'), path.join(ROOT, 'a', 'c.js'));
  for (const rel of ['', '.', '..', '../x', 'a/../../x', 'a/../..', 'C:\\Windows\\win.ini', '\\\\server\\share\\x', 'C:/Windows/win.ini']) {
    assert.strictEqual(W.insideRoot(ROOT, rel), null, rel);
  }
  // a sibling folder that begins with the root's name is outside it
  assert.strictEqual(W.insideRoot(ROOT, `..${path.sep}${path.basename(ROOT)}-x${path.sep}f.js`), null);
});
