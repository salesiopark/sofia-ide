'use strict';
// The host registry of the run core (core/runcore.js registerHost): a host other than the console's (a board, later) is told from a
// console program, chosen, planned and laid out the same way. The run core knows no host of its own, and these tests register none
// of the pixel IDE: the stand-in hosts are 'board' and 'rig'. The pixel host's own registration is tested in ide-pixel.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const core = require('../runcore.js');

const BOARD = {
  id: 'board',
  toolCandidates: [['3-board', 'board.py'], ['sofia-board', 'board.py']],
  importRe: /^import\s+(board)\b/,
  confRe: /^\s*const\s+HOST\s*=\s*\(*\s*(?:'board'|"board")/m,
  missingRe: /module '(board)' not found/,
  layout: ({ root }) => ({ boardRoot: path.join(root, 'sofia-board') }),
};

function tmpProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-hosts-'));
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('registerHost: ids that are taken or not names are refused', () => {
  assert.throws(() => core.registerHost({ id: 'ast', toolCandidates: [['x']] }));
  assert.throws(() => core.registerHost({ id: 'c', toolCandidates: [['x']] }));
  assert.throws(() => core.registerHost({ id: 'Pixel Two', toolCandidates: [['x']] }));
  assert.throws(() => core.registerHost({ id: 'nocand' }));
  assert.throws(() => core.registerHost(null));
});

test('a second host (no pixel in this process): found by its import and its config.sf, chosen, planned, laid out', () => {
  core.registerHost(BOARD);
  try {
    const dir = tmpProject({ 'config.sf': "const HOST = 'board'\n", 'main.sf': 'print(1)\n' });
    assert.strictEqual(core.hostOf(dir, 'import board\n'), 'board');
    assert.strictEqual(core.hostOf(dir, 'print(1)\n'), 'board');                       // by config.sf
    assert.strictEqual(core.hostOf(dir, 'import pixel as px\n'), 'board', 'pixel is no host here: config.sf decides');
    const plain = tmpProject({ 'main.sf': 'print(1)\n' });
    assert.strictEqual(core.hostOf(plain, 'import pixel as px\n'), null);
    assert.strictEqual(core.hostOf(plain, 'import boards\n'), null);
    assert.strictEqual(core.chooseRunner('board', plain, 'print(1)\n'), 'board');
    assert.strictEqual(core.chooseRunner('pixel', plain, 'print(1)\n'), 'ast');
    assert.deepStrictEqual(core.TOOLS.board, ['3-board', 'board.py']);
    assert.deepStrictEqual(Object.keys(core.TOOLS), ['ast', 'bytecode', 'c', 'board']);
    assert.strictEqual(core.findTool(plain, core.TOOLS.board, '', null), null);
    const file = path.join(plain, 'main.sf');
    const plan = core.planRun({ file, rootDir: plain, runner: 'board', python: 'py', tools: { board: 'b.py' }, hostArgs: ['--x'] });
    assert.strictEqual(plan.runner, 'board');
    assert.deepStrictEqual(plan.steps.map((s) => [s.cmd, s.args]), [['py', ['-X', 'utf8', 'b.py', '--x', file]]]);
    const lay = core.resolveLayout(plain);
    assert.strictEqual(lay.boardRoot, path.join(path.resolve(plain), 'sofia-board'));
    assert.ok(lay.astRunPy && lay.coreDocsRoot, 'the core\'s keys stay');
    assert.ok(!('pixelRoot' in lay), 'and no pixel key is there');
  } finally {
    delete core.HOSTS.board;
    delete core.TOOLS.board;
    delete core.TOOL_CANDIDATES.board;
  }
});

test('registerHost (no pixel): bytecode is reserved, a host needs its regular expressions, and an id is not taken by another host', () => {
  const ok = (over) => Object.assign({ id: 'rig', toolCandidates: [['rig.py']], importRe: /^import rig/, confRe: /rig/, missingRe: /rig/ }, over);
  assert.throws(() => core.registerHost(ok({ id: 'bytecode' })), /not ast, bytecode, c/);
  assert.throws(() => core.registerHost(ok({ importRe: 'import rig' })), /importRe/);
  assert.throws(() => core.registerHost(ok({ confRe: undefined })), /confRe/);
  assert.throws(() => core.registerHost(ok({ missingRe: null })), /missingRe/);
  assert.throws(() => core.registerHost(ok({ layout: 'x' })), /layout/);
  const rig = ok({});
  try {
    assert.strictEqual(core.registerHost(rig), rig);
    assert.strictEqual(core.registerHost(rig), rig, 'the same host again changes nothing');
    assert.throws(() => core.registerHost(ok({})), /taken by another host/);
    assert.strictEqual(core.HOSTS.rig, rig, 'the one that was there stays');
  } finally {
    delete core.HOSTS.rig;
    delete core.TOOLS.rig;
    delete core.TOOL_CANDIDATES.rig;
  }
  assert.ok(!core.HOSTS.rig, 'a refused host is not left behind');
});

test('the run core alone knows no host: a console-only IDE does not see pixel', () => {
  // (a process of its own: the tests above registered pixel in this one)
  const code = "const c = require(" + JSON.stringify(path.join(__dirname, '..', 'runcore.js')) + ");" +
    "const lay = c.resolveLayout(" + JSON.stringify(path.resolve(__dirname, '..', '..', '..')) + ");" +
    "console.log(JSON.stringify({ hosts: Object.keys(c.HOSTS), tools: Object.keys(c.TOOLS), host: c.hostOf('.', 'import pixel as px\\n')," +
    " runner: c.chooseRunner('pixel', '.', 'print(1)\\n'), pixelKeys: Object.keys(lay).filter((k) => /pixel|dotEditor/.test(k)) }));";
  const out = JSON.parse(cp.execFileSync(process.execPath, ['-e', code]).toString());
  assert.deepStrictEqual(out.hosts, []);
  assert.deepStrictEqual(out.tools, ['ast', 'bytecode', 'c']);
  assert.strictEqual(out.host, null);
  assert.strictEqual(out.runner, 'ast');
  assert.deepStrictEqual(out.pixelKeys, []);
});
