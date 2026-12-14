// Tests of the run core with the pixel host:  node --test ide/core/test   (from sofia-host/hosts/pixel)
//
// What the pixel host adds to the core's rules (the import and config.sf that make a program a game, the runner that wins, the plan
// of its tool) and its runs: a stand-in host, and the real pixel.exe (headless). The core's own rules and runs are in
// sofia-ide/core/test/runcore.test.js. A run whose program is not built is skipped.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../hosts/pixel.js').registerPixel(require('./_sofia.js').fromCore('core/runcore.js'));   // (the run core knows pixel only when it is registered)

const SOFIA = require('./_sofia.js').SOFIA;
const LAY = core.resolveLayout(SOFIA);
const PYTHON = process.env.SOFIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const TOOLS = {
  ast: LAY.astRunPy,
  bytecode: LAY.bytecodeRunPy,
  c: LAY.cExe,
  pixel: LAY.pixelPy,
};
const HAVE_PIXEL = !!LAY.pixelExe && fs.existsSync(LAY.pixelExe);
if (process.env.SOFIA_REQUIRE_TOOLS === '1') {
  assert.ok(HAVE_PIXEL, `SOFIA_REQUIRE_TOOLS=1: missing ${LAY.pixelExe}`);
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

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------- the rules

test('host: the start file\'s import, then config.sf', () => {
  const dir = project({});
  assert.strictEqual(core.hostOf(dir, 'import pixel as px\n'), 'pixel');
  assert.strictEqual(core.hostOf(dir, '-- 게임\n\nimport math\nimport px\n'), 'pixel');
  assert.strictEqual(core.hostOf(dir, 'print(1)\nimport pixel\n'), null);   // below the first code line
  assert.strictEqual(core.hostOf(dir, 'import pixels\n'), null);
  const conf = (text, name = 'config.sf') => {
    const d = project({ [name]: text });
    return core.hostOf(d, 'print(1)\n');
  };
  assert.strictEqual(conf("const HOST = 'pixel'\n"), 'pixel');
  assert.strictEqual(conf("const HOST = ('pixel')\n"), 'pixel');
  assert.strictEqual(conf("const HOST = 'console'\nconst WIDTH = 40\n"), null);
  assert.strictEqual(conf('const HOST = name\nconst WIDTH = 40\n'), null);
  assert.strictEqual(conf('const WIDTH = 40\n'), null);
  assert.strictEqual(conf("const HOST = 'pixel'\n", 'conf.sf'), 'pixel');
  assert.strictEqual(conf('const SPEED = 3\n'), null);
});

test('runner: the host wins over the one asked', () => {
  const dir = project({ 'config.sf': "const HOST = 'pixel'\n" });
  assert.strictEqual(core.chooseRunner('c', dir, 'print(1)\n'), 'pixel');
  const plain = project({});
  assert.strictEqual(core.chooseRunner(null, plain, 'print(1)\n'), 'ast');
  assert.strictEqual(core.chooseRunner('c', plain, 'print(1)\n'), 'c');
  assert.strictEqual(core.chooseRunner('unknown', plain, 'print(1)\n'), 'ast');
});

test('plans: the steps of each runner', () => {
  const dir = project({ 'main.sf': '' });
  const file = path.join(dir, 'main.sf');
  const ast = core.planRun({ file, rootDir: dir, runner: 'ast', python: 'py', tools: TOOLS });
  assert.deepStrictEqual(ast.steps.map((s) => [s.cmd, s.args.slice(-2)]), [['py', [TOOLS.ast, file]]]);
  const c = core.planRun({ file, rootDir: dir, runner: 'c', python: 'py', tools: TOOLS });
  assert.strictEqual(c.steps.length, 2);
  assert.deepStrictEqual(c.steps[0].args.slice(-4), [TOOLS.bytecode, '--save', path.join(dir, 'build', 'main.sfc'), file]);
  assert.deepStrictEqual(c.steps[1], { cmd: TOOLS.c, args: [path.join('build', 'main.sfc')], cwd: dir, console: true });
  const px = core.planRun({ file, rootDir: dir, runner: 'pixel', python: 'py', tools: TOOLS });
  assert.deepStrictEqual(px.steps[0].args, ['-X', 'utf8', TOOLS.pixel, file]);
  const headless = core.planRun({ file, rootDir: dir, runner: 'pixel', python: 'py', tools: TOOLS, hostArgs: ['--headless', '--frames', '3'] });
  assert.deepStrictEqual(headless.steps[0].args, ['-X', 'utf8', TOOLS.pixel, '--headless', '--frames', '3', file]);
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

// A stand-in host: prints, starts a process that runs on (as pixel.py starts pixel.exe), writes its pid.
const FAKE_HOST = [
  'import os, subprocess, sys',
  "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])",
  "open(os.path.join(os.path.dirname(sys.argv[1]), 'child.pid'), 'w').write(str(p.pid))",
  "print('host ran', os.path.basename(sys.argv[1]), flush=True)",
  'p.wait()',
].join('\n');

test('a module deeper in the program imports pixel: run again on the host', async () => {
  const dir = project({ 'main.sf': 'import game\nprint(game.x)\n', 'game.sf': 'import pixel as px\nlet x = 1\n',
    'fake_host.py': "import os, sys\nprint('host ran', os.path.basename(sys.argv[1]))\n" });
  const tools = Object.assign({}, TOOLS, { pixel: path.join(dir, 'fake_host.py') });
  const switched = [];
  const r = runner('none');
  const res = await r.run(plan(dir, 'ast', tools), { onSwitch: (h, name) => switched.push([h, name]) });
  assert.deepStrictEqual(switched, [['pixel', 'pixel']]);
  assert.strictEqual(res.runner, 'pixel');
  assert.strictEqual(res.code, 0);
  assert.strictEqual(r.text(), 'host ran main.sf\n');      // the first runner's error is not shown
});

test('stop ends the whole process tree, and a new run first ends the old one', async () => {
  const dir = project({ 'main.sf': 'import pixel as px\n', 'fake_host.py': FAKE_HOST });
  const tools = Object.assign({}, TOOLS, { pixel: path.join(dir, 'fake_host.py') });
  const r = runner('none');
  const first = r.run(plan(dir, 'pixel', tools));
  const pidFile = path.join(dir, 'child.pid');
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) {
    await new Promise((ok) => setTimeout(ok, 100));
  }
  const pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
  assert.ok(alive(pid));
  fs.unlinkSync(pidFile);
  const second = r.run(plan(dir, 'pixel', tools));       // F5 again while it runs
  const res1 = await first;
  assert.strictEqual(res1.stale, true);
  assert.strictEqual(res1.code, null);
  assert.ok(!alive(pid), 'the old run\'s child is gone before the new run starts');
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) {
    await new Promise((ok) => setTimeout(ok, 100));
  }
  const pid2 = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
  assert.ok(await r.stop());
  const res2 = await second;
  assert.strictEqual(res2.stale, true);
  assert.ok(!alive(pid2));
  assert.strictEqual(r.busy, false);
  assert.strictEqual(r.text(), 'host ran main.sf\nhost ran main.sf\n');
});

test('stop ends a real pixel host (pixel.exe does not stay)', { skip: (!HAVE_PIXEL || process.platform !== 'win32') && 'Windows pixel.exe only' }, async () => {
  const cp = require('child_process');
  const dir = path.join(LAY.pixelExamples, '36-touch-lab');
  const r = runner('none');
  const step = { cmd: PYTHON, args: ['-X', 'utf8', TOOLS.pixel, '--headless', '--frames', '100000000', path.join(dir, 'main.sf')], cwd: dir };
  const going = r.run({ runner: 'pixel', rootDir: dir, file: path.join(dir, 'main.sf'), tools: TOOLS, python: PYTHON, steps: [step] });
  // pixel.exe started by this run: its command line has our --frames and the project folder
  const mine = () => {
    const out = cp.execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='pixel.exe'\" | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }"]).toString();
    return out.split(/\r?\n/).filter((l) => l.includes('--frames 100000000') && l.includes('36-touch-lab')).map((l) => parseInt(l, 10));
  };
  let pids = [];
  for (let i = 0; i < 60 && pids.length === 0; i++) {
    await new Promise((ok) => setTimeout(ok, 250));
    pids = mine();
  }
  assert.strictEqual(pids.length, 1, 'pixel.exe started');
  assert.ok(await r.stop());
  await going;
  assert.ok(!alive(pids[0]), `pixel.exe ${pids[0]} is gone`);
});
