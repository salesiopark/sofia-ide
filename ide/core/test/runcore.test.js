// Tests of the run core:  node --test core/test   (Node 18 or later)
//
// The rules (project folder, output file, error lines) need nothing but Node. The runs start the real tools of this Sofia folder:
// the AST interpreter and the compiler with Python (SOFIA_PYTHON, or python), and 2-c/build/sofia.exe (skipped when not built).
// No host is registered here: the run core by itself is the console IDE's. What a host adds (pixel's import, config.sf, its
// runs) is tested where the host is, in its package (sofia-host/hosts/pixel/ide/core/test).
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../runcore.js');

const SOFIA = path.resolve(__dirname, '..', '..', '..');
const LAY = core.resolveLayout(SOFIA);
const EX = path.join(LAY.coreExamples, '폴더구조');
const PYTHON = process.env.SOFIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const TOOLS = {
  ast: LAY.astRunPy,
  bytecode: LAY.bytecodeRunPy,
  c: LAY.cExe,
};
const HAVE_C = fs.existsSync(TOOLS.c);
if (process.env.SOFIA_REQUIRE_TOOLS === '1') {
  assert.ok(HAVE_C, `SOFIA_REQUIRE_TOOLS=1: missing ${TOOLS.c}`);
}

// A project in a new temporary folder (a space and Korean in its path): { 'a/b.sf': text, ... }
const made = [];             // the temporary folders, removed at the end
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia 코어-'));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}

// ---------------------------------------------------------------- the rules

test('project folder: the nearest folder with main.sf', () => {
  assert.strictEqual(core.findProjectRoot(path.join(EX, 'game', 'units')), EX);
  assert.strictEqual(core.findProjectRoot(EX), EX);
  // a library run on its own is its own project (명세 7.3.1)
  assert.strictEqual(core.findProjectRoot(path.join(EX, 'lib', 'fx', 'shaders')), path.join(EX, 'lib', 'fx'));
  const none = project({ 'Main.sf': '' });      // spelled otherwise: not a start file
  const sub = path.join(none, 'x');
  fs.mkdirSync(sub);
  assert.notStrictEqual(core.findProjectRoot(sub), none);
});

test('output file: build/ of the project, and of the outer project for a library', () => {
  assert.strictEqual(core.sfcPathFor(path.join(EX, 'main.sf'), EX, false), path.join(EX, 'build', 'main.sfc'));
  assert.strictEqual(core.sfcPathFor(path.join(EX, 'game', 'battle.sf'), EX, false),
    path.join(EX, 'build', 'game.battle.sfc'));
  const fx = path.join(EX, 'lib', 'fx');
  assert.strictEqual(core.sfcPathFor(path.join(fx, 'main.sf'), fx, false), path.join(EX, 'build', 'lib.fx.main.sfc'));
  assert.strictEqual(core.sfcPathFor(path.join(fx, 'shaders', 'glow.sf'), fx, false),
    path.join(EX, 'build', 'lib.fx.shaders.glow.sfc'));
  const dir = project({ 'main.sf': '' });
  const sfc = core.sfcPathFor(path.join(dir, 'main.sf'), dir);
  assert.ok(fs.statSync(path.dirname(sfc)).isDirectory());
});

test('tools: the setting, the Sofia folder above, the bundled ones', () => {
  assert.strictEqual(core.findTool(path.join(EX, 'game'), core.TOOLS.ast, '', null), TOOLS.ast);
  assert.strictEqual(core.findTool(EX, core.TOOLS.ast, path.join(EX, 'nothing.py'), null), null);
  const outside = project({});
  const bundled = project({ '0-AST-interpreter/run.py': '' });
  assert.strictEqual(core.findTool(outside, core.TOOLS.ast, '', bundled), path.join(bundled, '0-AST-interpreter', 'run.py'));
});

test('error lines: relative names, warnings, whole Windows paths', () => {
  const root = path.join(path.sep === '\\' ? 'C:\\' : '/', 'p');
  const text = [
    'hello',
    'main.sf:12: undefined name \'x\'',
    '  warning: ui/text.sf:3: unused variable \'y\'',
    'C:\\Users\\a b\\게임\\main.sf:7: something',
    'main.sf:0: line zero',
    'not.sf: no line',
  ].join('\r\n');
  const d = core.parseDiagnostics(text, root);
  assert.deepStrictEqual(d.get(path.resolve(root, 'main.sf')), [
    { line: 11, severity: 'error', message: 'undefined name \'x\'' },
    { line: 0, severity: 'error', message: 'line zero' },
  ]);
  assert.deepStrictEqual(d.get(path.resolve(root, 'ui/text.sf')), [{ line: 2, severity: 'warning', message: 'unused variable \'y\'' }]);
  if (process.platform === 'win32') {
    assert.deepStrictEqual(d.get('C:\\Users\\a b\\게임\\main.sf'), [{ line: 6, severity: 'error', message: 'something' }]);
  }
  assert.strictEqual(d.size, process.platform === 'win32' ? 3 : 3);
});

test('plans (no host): the steps of the AST and the C runner; a runner that is no host is the AST', () => {
  const dir = project({ 'main.sf': '' });
  const file = path.join(dir, 'main.sf');
  const ast = core.planRun({ file, rootDir: dir, runner: 'ast', python: 'py', tools: TOOLS });
  assert.deepStrictEqual(ast.steps.map((s) => [s.cmd, s.args.slice(-2)]), [['py', [TOOLS.ast, file]]]);
  const c = core.planRun({ file, rootDir: dir, runner: 'c', python: 'py', tools: TOOLS });
  assert.strictEqual(c.steps.length, 2);
  assert.deepStrictEqual(c.steps[0].args.slice(-4), [TOOLS.bytecode, '--save', path.join(dir, 'build', 'main.sfc'), file]);
  assert.deepStrictEqual(c.steps[1], { cmd: TOOLS.c, args: [path.join('build', 'main.sfc')], cwd: dir, console: true });
  assert.strictEqual(core.planRun({ file, rootDir: dir, runner: 'pixel', python: 'py', tools: TOOLS }).runner, 'ast', 'pixel is not a runner here');
});

// ---------------------------------------------------------------- the runs

function runner(input) {
  const out = [];
  const r = new core.Runner({ input, onOutput: (text, stream) => out.push({ text, stream, at: Date.now() }) });
  r.out = out;
  r.text = () => out.map((o) => o.text).join('').replace(/\r\n/g, '\n');
  return r;
}

function plan(dir, runnerName, tools = TOOLS, start = 'main.sf') {
  return core.planRun({ file: path.join(dir, start), rootDir: dir, runner: runnerName, python: PYTHON, tools });
}

test('AST: each print shows when it is made, not when the program ends', async () => {
  const dir = project({ 'main.sf': "print('first')\nlet n = 0\nfor i = 1, 400000 do\n    n = n + i\nend\nprint(n)\n" });
  const r = runner('none');
  const t0 = Date.now();
  const res = await r.run(plan(dir, 'ast'));
  const end = Date.now();
  assert.strictEqual(res.code, 0);
  assert.strictEqual(r.text(), 'first\n80000200000\n');
  const first = r.out.find((o) => o.text.startsWith('first'));
  assert.ok(end - first.at > 300, `'first' came ${first.at - t0}ms after the start, the end ${end - t0}ms`);
});

test('AST: input() gets nil without an input box, and lines with one', async () => {
  const src = "let a = input('이름? ')\nprint('got', a)\nlet b = input()\nprint('then', b)\n";
  const dir = project({ 'main.sf': src });
  const none = runner('none');
  const res = await none.run(plan(dir, 'ast'));
  assert.strictEqual(res.code, 0);
  assert.strictEqual(none.text(), '이름? got nil\nthen nil\n');

  const piped = runner('pipe');
  const going = piped.run(plan(dir, 'ast'));
  await new Promise((ok) => setTimeout(ok, 300));
  assert.ok(piped.send('소피아'));
  assert.ok(piped.endInput());
  const res2 = await going;
  assert.strictEqual(res2.code, 0);
  assert.strictEqual(piped.text(), '이름? got 소피아\nthen nil\n');
});

test('AST: an error names the file and the line', async () => {
  const dir = project({ 'main.sf': 'import util.text\nprint(text.shout())\n', 'util/text.sf': "func shout()\n    return nope + 1\nend\n" });
  const r = runner('none');
  const res = await r.run(plan(dir, 'ast'));
  assert.strictEqual(res.code, 1);
  const d = core.parseDiagnostics(res.stderr, dir);
  assert.deepStrictEqual([...d.keys()], [path.join(dir, 'util', 'text.sf')]);
  assert.strictEqual(d.get(path.join(dir, 'util', 'text.sf'))[0].line, 1);
});

test('C: compile, run, and a compile error', { skip: !HAVE_C && 'no 2-c/build/sofia' }, async () => {
  const dir = project({ 'main.sf': "print('C', 1 + 2)\nprint(input())\n" });
  const r = runner('none');
  const res = await r.run(plan(dir, 'c'));
  assert.strictEqual(res.code, 0);
  assert.strictEqual(r.text(), 'C 3\nnil\n');
  assert.ok(fs.existsSync(path.join(dir, 'build', 'main.sfc')));

  fs.writeFileSync(path.join(dir, 'main.sf'), 'print(1)\nlet = 2\n');
  const bad = runner('none');
  const res2 = await bad.run(plan(dir, 'c'));
  assert.strictEqual(res2.code, 'compile');
  assert.strictEqual(core.parseDiagnostics(res2.stderr, dir).get(path.join(dir, 'main.sf'))[0].line, 1);
});

test('C: each print shows when it is made (sofia.exe on a pipe)', { skip: (!HAVE_C || process.platform !== 'win32') && 'Windows sofia.exe only' }, async () => {
  const dir = project({ 'main.sf': "print('first')\nlet n = 0\nfor i = 1, 30000000 do\n    n = n + i\nend\nprint(n)\n" });
  const r = runner('none');
  const res = await r.run(plan(dir, 'c'));
  const end = Date.now();
  assert.strictEqual(res.code, 0);
  const first = r.out.find((o) => o.text.startsWith('first'));
  assert.ok(end - first.at > 150, `'first' came only ${end - first.at}ms before the end`);
});
