'use strict';
// The pixel host in the host registry of the run core: it is registered by the pixel IDE (registerPixel), and found, chosen and laid
// out like any host. The registry's own rules, with stand-in hosts and no pixel, are the core's (sofia-ide/core/test/hosts.test.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pixelHostFile = require('../hosts/pixel.js');
const core = pixelHostFile.registerPixel(require('./_sofia.js').fromCore('core/runcore.js'));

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

test('the pixel host is there, as the names the IDE has always used', () => {
  assert.ok(core.HOSTS.pixel);
  assert.deepStrictEqual(core.TOOLS.pixel, ['2-c', 'hosts', 'pixel', 'pixel.py']);
  // the places guessed from a folder are the classic one only; where the host itself lies is given as a full path (toolPaths)
  assert.deepStrictEqual(core.TOOL_CANDIDATES.pixel, [['2-c', 'hosts', 'pixel', 'pixel.py']]);
  assert.deepStrictEqual(core.TOOL_PATHS.pixel, [path.join(pixelHostFile.HOST_ROOT, 'pixel.py')]);
  assert.ok(fs.existsSync(core.TOOL_PATHS.pixel[0]), 'the tool is in the folder of the host');
  assert.deepStrictEqual(Object.keys(core.TOOLS).slice(0, 4), ['ast', 'bytecode', 'c', 'pixel']);
  assert.strictEqual(typeof pixelHostFile.pixelExeFor, 'function');
});

test('a second host: found by its import and its config.sf, chosen, planned, laid out', () => {
  core.registerHost(BOARD);
  try {
    const dir = tmpProject({ 'config.sf': "const HOST = 'board'\n", 'main.sf': 'print(1)\n' });
    assert.strictEqual(core.hostOf(dir, 'import board\n'), 'board');
    assert.strictEqual(core.hostOf(dir, 'print(1)\n'), 'board');                       // by config.sf
    assert.strictEqual(core.hostOf(dir, 'import pixel as px\n'), 'pixel');             // pixel still found first
    const plain = tmpProject({ 'main.sf': 'print(1)\n' });
    assert.strictEqual(core.hostOf(plain, 'import boards\n'), null);
    assert.strictEqual(core.chooseRunner('board', plain, 'print(1)\n'), 'board');
    assert.strictEqual(core.chooseRunner('nothing', plain, 'print(1)\n'), 'ast');
    assert.deepStrictEqual(core.TOOLS.board, ['3-board', 'board.py']);
    assert.strictEqual(core.findTool(plain, core.TOOLS.board, '', null), null);
    const file = path.join(plain, 'main.sf');
    const plan = core.planRun({ file, rootDir: plain, runner: 'board', python: 'py', tools: { board: 'b.py' }, hostArgs: ['--x'] });
    assert.strictEqual(plan.runner, 'board');
    assert.deepStrictEqual(plan.steps.map((s) => [s.cmd, s.args]), [['py', ['-X', 'utf8', 'b.py', '--x', file]]]);
    const lay = core.resolveLayout(plain);
    assert.strictEqual(lay.boardRoot, path.join(path.resolve(plain), 'sofia-board'));
    assert.ok(lay.pixelRoot && lay.astRunPy && lay.coreDocsRoot, 'the other keys stay');
  } finally {
    delete core.HOSTS.board;
    delete core.TOOLS.board;
    delete core.TOOL_CANDIDATES.board;
  }
});

test('registerHost: bytecode is reserved, a host needs its regular expressions, and an id is not taken by another host', () => {
  const ok = (over) => Object.assign({ id: 'rig', toolCandidates: [['rig.py']], importRe: /^import rig/, confRe: /rig/, missingRe: /rig/ }, over);
  assert.throws(() => core.registerHost(ok({ id: 'bytecode' })), /not ast, bytecode, c/);
  assert.throws(() => core.registerHost(ok({ importRe: 'import rig' })), /importRe/);
  assert.throws(() => core.registerHost(ok({ confRe: undefined })), /confRe/);
  assert.throws(() => core.registerHost(ok({ missingRe: null })), /missingRe/);
  assert.throws(() => core.registerHost(ok({ layout: 'x' })), /layout/);
  assert.strictEqual(core.registerHost(pixelHostFile.pixelHost), pixelHostFile.pixelHost, 'the same host again changes nothing');
  assert.throws(() => core.registerHost(ok({ id: 'pixel' })), /taken by another host/);
  assert.ok(!core.HOSTS.rig, 'a refused host is not left behind');
});
