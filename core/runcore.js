// Sofia run core: the rules that turn "run this .sf file" into processes, and the processes themselves.
// The Sofia IDE uses it (전용IDE제작계획.md, 0단계). Nothing here knows an editor: the caller finds the tools
// (its settings), shows the output and marks the lines.
//
// The rules are those of the pixel host's 규격.md 2.2 (start file, project folder, host).
'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- the project and the host

// Project folder (명세 7.3): the nearest folder holding main.sf (spelled exactly so), going up from the
// file's folder; the file's folder when there is none. Messages name files relative to it.
function findProjectRoot(startDir) {
  let dir = startDir;
  for (;;) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      names = [];
    }
    if (names.includes('main.sf')) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return startDir;
    }
    dir = parent;
  }
}

const EXE_EXT = process.platform === 'win32' ? '.exe' : '';

// The hosts: program kinds that run on a tool of their own (the pixel window; later a board). A host is
//   { id, tool, toolCandidates, importRe, confRe, missingRe, layout(ctx) }       (core/hosts/pixel.js)
//     id              the runner's name ('pixel')
//     toolCandidates  the places of its tool in a Sofia folder (path parts), the first one the primary place
//     toolPaths       (optional) the full paths of its tool where the host itself lies (a plugin knows its own folder): looked for
//                     first (after the path the user configured), before the candidates are looked for from the project folder up
//     importRe        an import line at the top of the entry file that says the file is for this host
//     confRe          the line of config.sf that says so
//     missingRe       what the console runners say when a module deeper in the program belongs to this host
//     layout(ctx)     what resolveLayout adds ({ root, coreRoot, coreExamples } -> keys)
// The IDE registers the hosts it has (registerHost), before it asks for a layout or a run; the run core itself knows
// only ast, bytecode and c, so with no host registered a console-only IDE has none.
const HOSTS = {};

// Candidate relative paths per tool: checks both the classic/runtime layout and the split
// sofia-script/ + sofia-host/hosts/pixel/ repository layout so dev trees, packaged runtime/ folders and the IDE all work.
const TOOL_CANDIDATES = {
  ast: [['0-AST-interpreter', 'run.py'], ['sofia-script', '0-AST-interpreter', 'run.py']],
  bytecode: [['1-bytecode', 'run.py'], ['sofia-script', '1-bytecode', 'run.py']],
  c: [['2-c', 'build', 'sofia' + EXE_EXT], ['sofia-script', '2-c', 'build', 'sofia' + EXE_EXT]],
};

// The tools of the runners, by their primary places in a Sofia folder (a host adds its own when registered).
const TOOLS = {
  ast: TOOL_CANDIDATES.ast[0],
  bytecode: TOOL_CANDIDATES.bytecode[0],
  c: TOOL_CANDIDATES.c[0],
};

// The full paths a host's tool has where the host lies (host.toolPaths), by the host's id; the built-in tools have none.
const TOOL_PATHS = {};

const RESERVED_RUNNERS = ['ast', 'bytecode', 'c'];

// Whether registerHost would take this host: throws when it would not, and changes nothing either way. The IDE checks
// every host of a plugin it loads this way before it registers any, so a plugin that fails leaves no host behind.
function checkHost(host) {
  if (!host || typeof host.id !== 'string' || !/^[a-z][a-z0-9_]*$/.test(host.id) || RESERVED_RUNNERS.includes(host.id)) {
    throw new Error(`registerHost: a host needs its own id (a lowercase name, not ${RESERVED_RUNNERS.join(', ')}): ${host && host.id}`);
  }
  if (!Array.isArray(host.toolCandidates) || host.toolCandidates.length === 0) {
    throw new Error(`registerHost(${host.id}): toolCandidates is missing`);
  }
  for (const key of ['importRe', 'confRe', 'missingRe']) {
    if (!(host[key] instanceof RegExp)) {
      throw new Error(`registerHost(${host.id}): ${key} must be a regular expression`);
    }
  }
  if (host.layout !== undefined && typeof host.layout !== 'function') {
    throw new Error(`registerHost(${host.id}): layout must be a function`);
  }
  if (host.toolPaths !== undefined
    && !(Array.isArray(host.toolPaths) && host.toolPaths.every((p) => typeof p === 'string' && path.isAbsolute(p)))) {
    throw new Error(`registerHost(${host.id}): toolPaths must be a list of full paths`);
  }
  if (HOSTS[host.id] && HOSTS[host.id] !== host) {
    throw new Error(`registerHost(${host.id}): the id is taken by another host`);
  }
}

// Adds a host: the runner it names can be chosen, its tool is looked for, its files are in the layout.
// The same host (the same object) registered again changes nothing; another host under a taken id is refused.
function registerHost(host) {
  checkHost(host);
  if (HOSTS[host.id] === host) {
    return host;
  }
  HOSTS[host.id] = host;
  TOOL_CANDIDATES[host.id] = host.toolCandidates;
  TOOLS[host.id] = host.toolCandidates[0];
  TOOL_PATHS[host.id] = host.toolPaths || [];
  return host;
}

// A start file's host, by its entry file's imports or config.sf: the id of a registered host, or null.
// Check conf.sf too so pixel.py can report the old configuration filename.
function hostOf(rootDir, source) {
  for (const line of source.split('\n')) {       // the import lines are at the top of the file
    const t = line.trim();
    for (const id of Object.keys(HOSTS)) {
      if (HOSTS[id].importRe.test(t)) {
        return id;
      }
    }
    if (t !== '' && !t.startsWith('--') && !t.startsWith('import')) {
      break;
    }
  }
  let conf = null;
  for (const name of ['config.sf', 'conf.sf']) {    // (conf.sf: the name before 2026-12-02)
    try {
      conf = fs.readFileSync(path.join(rootDir, name), 'utf8');
      break;
    } catch (e) {
      // not this one
    }
  }
  if (conf === null) {
    return null;                                // no config.sf
  }
  for (const id of Object.keys(HOSTS)) {
    if (HOSTS[id].confRe.test(conf)) {
      return id;
    }
  }
  return null;
}

function candidatesFor(rel) {
  if (Array.isArray(rel) && rel.length > 0 && Array.isArray(rel[0])) {
    return rel;
  }
  for (const k of Object.keys(TOOLS)) {
    if (rel === TOOLS[k]) {
      return TOOL_CANDIDATES[k];
    }
  }
  return [rel];
}

// Resolves the Sofia core's roots, examples and docs across both the split (sofia-script/ + sofia-host/hosts/pixel/) and the
// classic/runtime single-root layouts, and what the registered hosts add (pixel: pixelRoot, pixelExe, pixelSpec, ...).
function resolveLayout(sofiaRoot) {
  const root = path.resolve(sofiaRoot);
  const coreSub = path.join(root, 'sofia-script');
  const coreRoot = fs.existsSync(path.join(coreSub, '0-AST-interpreter', 'run.py')) ? coreSub : root;
  const coreExamples = path.join(coreRoot, '예제');
  const layout = {
    sofiaRoot: root,
    coreRoot,
    astRunPy: path.join(coreRoot, '0-AST-interpreter', 'run.py'),
    bytecodeRunPy: path.join(coreRoot, '1-bytecode', 'run.py'),
    cExe: path.join(coreRoot, '2-c', 'build', 'sofia' + EXE_EXT),
    coreExamples,
    sofiaEx: path.join(coreExamples, 'sofia-ex'),
    coreDocsRoot: coreRoot,
  };
  for (const id of Object.keys(HOSTS)) {
    if (typeof HOSTS[id].layout === 'function') {
      Object.assign(layout, HOSTS[id].layout({ root, coreRoot, coreExamples }));
    }
  }
  return layout;
}

// The runner a start file gets: its host when it is for one (whatever was asked), else the one asked
// ('ast', 'c' or a registered host; 'ast' when none was).
function chooseRunner(requested, rootDir, source) {
  const wanted = hostOf(rootDir, source);
  if (wanted !== null) {
    return wanted;
  }
  return requested === 'c' || (typeof requested === 'string' && Object.prototype.hasOwnProperty.call(HOSTS, requested)) ? requested : 'ast';
}

// The full paths a host gave for its tool (`rel` is TOOLS[id]); none for any other.
function ownPathsFor(rel) {
  for (const k of Object.keys(TOOLS)) {
    if (rel === TOOLS[k]) {
      return TOOL_PATHS[k] || [];
    }
  }
  return [];
}

// A tool of the Sofia folder: the configured path (null when it does not exist), the host's own place (toolPaths: the folder the host
// itself lies in, so that a program folder with a look-alike tool in it cannot take its place), the first startDir/../rel
// going up, or the bundled one (bundledDir/rel; null when there is none).
function findTool(startDir, rel, configured, bundledDir) {
  if (configured) {
    return fs.existsSync(configured) ? configured : null;
  }
  for (const own of ownPathsFor(rel)) {
    if (fs.existsSync(own)) {
      return own;
    }
  }
  const cands = candidatesFor(rel);
  let dir = startDir;
  for (let i = 0; i < 20; i++) {
    for (const c of cands) {
      const candidate = path.join(dir, ...c);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  if (!bundledDir) {
    return null;
  }
  for (const c of cands) {
    const own = path.join(bundledDir, ...c);
    if (fs.existsSync(own)) {
      return own;
    }
  }
  return null;
}

// Where the C mode keeps the compiled program: the project's build/ folder, one file per start file
// (main.sf -> build/main.sfc, game/battle.sf -> build/game.battle.sfc; discussion/sfc-위치와-단일-바이너리.md).
// A library run on its own (root/lib/<n>/... under a root holding main.sf) uses the outer project's build/:
// nothing is written into a library folder, which is copied to install it. make: create the folder.
function sfcPathFor(file, rootDir, make = true) {
  const rel = path.relative(rootDir, file).split(path.sep).join('/');
  let name = rel.replace(/\.sf$/, '').split('/').join('.');
  let dir = path.join(rootDir, 'build');
  const libDir = path.dirname(rootDir);
  const outer = path.dirname(libDir);
  if (path.basename(libDir) === 'lib' && outer !== libDir) {
    let names = [];
    try {
      names = fs.readdirSync(outer);
    } catch (e) {
      names = [];
    }
    if (names.includes('main.sf')) {
      dir = path.join(outer, 'build');
      name = `lib.${path.basename(rootDir)}.${name}`;
    }
  }
  if (make) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, `${name}.sfc`);
}

// ---------------------------------------------------------------- error lines

// "main.sf:12: message", "warning: util/text.sf:3: message", and a whole Windows path "C:\p\main.sf:3: ..."
const LINE_RE = /^(warning: )?((?:[A-Za-z]:[\\/])?[^:\r\n]+\.sf):(\d+): (.*)$/;

// The error and warning lines of a run's stderr, by file (the full path; a relative name is from the
// project folder): Map(file -> [{ line (from 0), severity ('error' or 'warning'), message }]).
function parseDiagnostics(text, rootDir) {
  const byFile = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const m = LINE_RE.exec(raw.trim());
    if (!m) {
      continue;
    }
    const file = path.resolve(rootDir, m[2]);
    if (!byFile.has(file)) {
      byFile.set(file, []);
    }
    byFile.get(file).push({
      line: Math.max(parseInt(m[3], 10) - 1, 0),
      severity: m[1] ? 'warning' : 'error',
      message: m[4],
    });
  }
  return byFile;
}

// ---------------------------------------------------------------- what to run

// The steps of a run: { cmd, args, cwd, quiet (stdout not shown), holdErr (stderr shown at the end),
// console (a console program: input() reads the run's input) }.
//   file     the start file (full path)       rootDir  its project folder
//   runner   'ast', 'c' or 'pixel'     python   the Python that runs the tools
//   tools    { ast, bytecode, c, pixel }: full paths (only those the runner uses are needed)
//   hostArgs options for a host's run tool, before the file (pixel.py --headless --frames 60 --mouse ...)
function planRun({ file, rootDir, runner, python, tools, hostArgs = [] }) {
  const py = (...args) => ['-X', 'utf8', ...args];
  if (HOSTS[runner]) {
    return { runner, rootDir, file, steps: [hostStep(python, tools[runner], file, rootDir, hostArgs, HOSTS[runner])], tools, python, hostArgs };
  }
  if (runner === 'c') {
    const sfc = sfcPathFor(file, rootDir);
    return {
      runner, rootDir, file, sfc, tools, python, hostArgs,
      steps: [
        { cmd: python, args: py(tools.bytecode, '--save', sfc, file), cwd: rootDir, quiet: true, holdErr: true,
          compile: true },
        // a path from the project folder: sofia.exe takes its arguments in the ANSI code page, so the
        // folders above the project may then hold any characters
        { cmd: tools.c, args: [path.relative(rootDir, sfc)], cwd: rootDir, console: true },
      ],
    };
  }
  return {
    runner: 'ast', rootDir, file, tools, python, hostArgs,
    steps: [{ cmd: python, args: py(tools.ast, file), cwd: rootDir, holdErr: true, console: true }],
  };
}

function hostStep(python, tool, file, rootDir, hostArgs = [], host = null) {
  return { cmd: python, args: ['-X', 'utf8', tool, ...hostArgs, file], cwd: rootDir, stop: host && host.stop ? host.stop : null };
}

// ---------------------------------------------------------------- the processes

// The environment of every step: Python writes UTF-8 and sends each write at once (a pipe would hold the
// output until the program ends).
function stepEnv(base) {
  return Object.assign({}, base || process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' });
}

// Ends a process and everything it started (pixel.py starts pixel.exe;
// ending only the Python leaves the game running). Resolves when the process has closed its output, which
// its children share, or after `wait` ms.
function killTree(child, wait = 5000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(finish, wait);
    child.once('close', finish);
    if (process.platform === 'win32') {
      cp.execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
        child.kill();               // (the process itself, should taskkill not have found it)
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');    // its process group (spawned detached)
      } catch (e) {
        child.kill('SIGKILL');
      }
    }
  });
}

// Runs plans, one at a time. A new run or stop() ends the one going on (all its processes) first, and the
// output that one still sends is dropped, so it cannot mix into the next run's output or error lines.
//   onOutput(text, stream)   what to show ('stdout' or 'stderr')
//   input                    'none': input() gets nil at once (no input box: the VS Code output panel);
//                            'pipe': send(line) gives it lines, endInput() ends them
// Graceful stop for hosts that own a serial/hardware connection (e.g. Chaino):
// sends a stop signal line on stdin and waits up to waitMs for the host process to forward
// PKT_STOP to the board and exit cleanly; falls back to killTree() if it does not exit in time.
function stopProcess(child, stopCfg) {
  if (!stopCfg || typeof stopCfg.stdinLine !== 'string' || !child.stdin || !child.stdin.writable) {
    return killTree(child).then(() => ({ graceful: false, code: null, timedOut: false, stderr: '' }));
  }
  const waitMs = typeof stopCfg.waitMs === 'number' && stopCfg.waitMs > 0 ? stopCfg.waitMs : 3500;
  return new Promise((resolve) => {
    let settled = false;
    let stopStderr = '';
    const onErr = (chunk) => {
      stopStderr += chunk;
    };
    if (child.stderr) {
      child.stderr.on('data', onErr);
    }
    const cleanup = () => {
      clearTimeout(timer);
      child.removeListener('close', onClose);
      if (child.stderr) {
        child.stderr.removeListener('data', onErr);
      }
    };
    const onClose = (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ graceful: true, code, timedOut: false, stderr: stopStderr });
      }
    };
    child.once('close', onClose);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        killTree(child).then(() => resolve({ graceful: false, code: null, timedOut: true, stderr: stopStderr }));
      }
    }, waitMs);
    try {
      child.stdin.write(stopCfg.stdinLine + '\n');
    } catch (_) {
      if (!settled) {
        settled = true;
        cleanup();
        killTree(child).then(() => resolve({ graceful: false, code: null, timedOut: false, stderr: stopStderr }));
      }
    }
  });
}

class Runner {
  constructor({ onOutput, input = 'none', env } = {}) {
    this.onOutput = onOutput || (() => {});
    this.input = input;
    this.env = env;
    this.seq = 0;                 // the newest run; an older one's results are dropped
    this.child = null;            // the process of the step going on
    this.childStop = null;        // optional graceful stop contract of the current step
  }

  get busy() {
    return this.child !== null;
  }

  // Ends the run going on, if any. Resolves when its processes are gone.
  // For hosts with a graceful stop contract, reports failure details if the host did not confirm stop cleanly.
  async stop() {
    this.seq += 1;
    const child = this.child;
    const stopCfg = this.childStop;
    this.child = null;
    this.childStop = null;
    if (!child) {
      return false;
    }
    if (!stopCfg) {
      await killTree(child);
      return true;
    }
    const res = await stopProcess(child, stopCfg);
    if (!res.graceful || res.code !== 0) {
      const stderr = (res.stderr || '').trim();
      const partial = !!(res.graceful && typeof stopCfg.warnExitCode === 'number' && res.code === stopCfg.warnExitCode);
      const message = partial
        ? ((stopCfg && stopCfg.warnMessage) || `Host stopped with cleanup warning (exit ${res.code}).`)
        : ((stopCfg && stopCfg.failMessage)
          || (res.timedOut
            ? 'Host process did not confirm stop in time and was terminated.'
            : `Host process failed to confirm stop cleanly (exit ${res.code}).`));
      if (stderr) {
        this.onOutput(stderr + '\n', 'stderr');
      }
      this.onOutput(message + '\n', 'stderr');
      return {
        stopped: true,
        ok: false,
        partial,
        code: res.code,
        timedOut: res.timedOut,
        stderr,
        message,
      };
    }
    return true;
  }

  // A line for input() of the console program running now (input 'pipe').
  send(line) {
    const c = this.child;
    if (c && c.stdin && c.stdin.writable) {
      c.stdin.write(line + '\n');
      return true;
    }
    return false;
  }

  // The end of input: input() returns nil from now on.
  endInput() {
    const c = this.child;
    if (c && c.stdin && c.stdin.writable) {
      c.stdin.end();
      return true;
    }
    return false;
  }

  // Runs a plan of planRun. Resolves with
  //   { code, stderr, runner, stale }
  //   code    the exit code, 'compile' (the compiler failed), or null (stopped, or the process could not
  //           start: hooks.onStartError said so)
  //   stderr  the error text of the run (the lines parseDiagnostics reads)
  //   runner  the runner that ran it last (a host when a module deeper in the program imports pixel)
  //   stale   a newer run or stop() came: show nothing more of this one
  // hooks: onSwitch(host, moduleName) before such a second run on a host; onStartError(cmd, error).
  async run(plan, hooks = {}) {
    await this.stop();
    const id = ++this.seq;
    const live = () => id === this.seq;
    const err = { text: '' };
    const show = (text, stream) => {
      if (live()) {
        this.onOutput(text, stream);
      }
    };
    let runner = plan.runner;
    let code;

    // a module deeper in the program belongs to a host (import pixel): it is a host program after all
    const hostAfter = async () => {
      if (code === 0 || code === null || !live()) {
        return false;
      }
      for (const hostId of Object.keys(HOSTS)) {
        const m = HOSTS[hostId].missingRe.exec(err.text);
        if (!m || !plan.tools[hostId]) {
          continue;
        }
        if (hooks.onSwitch) {
          hooks.onSwitch(hostId, m[1]);
        }
        err.text = '';
        runner = hostId;
        code = await this._step(hostStep(plan.python, plan.tools[hostId], plan.file, plan.rootDir, plan.hostArgs, HOSTS[hostId]), err, id, show, hooks);
        return true;
      }
      return false;
    };

    const [first, second] = plan.steps;
    code = await this._step(first, err, id, show, hooks);
    if (plan.runner === 'c') {
      if (await hostAfter()) {
        // (run on the host)
      } else if (!live()) {
        code = null;
      } else {
        show(err.text, 'stderr');     // the compiler's warnings and errors, held back until now
        if (code === 0) {
          code = await this._step(second, err, id, show, hooks);
        } else if (code !== null) {
          code = 'compile';
        }
      }
    } else if (plan.runner === 'ast') {
      if (await hostAfter()) {
        // (run on the host)
      } else {
        show(err.text, 'stderr');     // warnings and the error (after the program's output)
      }
    }
    return { code: live() ? code : null, stderr: err.text, runner, stale: !live() };
  }

  // One process. Resolves with its exit code, or null when it was stopped or could not start.
  _step(step, err, id, show, hooks) {
    return new Promise((resolve) => {
      if (id !== this.seq) {
        resolve(null);
        return;
      }
      const stdin = step.console && this.input === 'none' ? 'ignore' : 'pipe';
      let child;
      try {
        child = cp.spawn(step.cmd, step.args, {
          cwd: step.cwd,
          env: stepEnv(this.env),
          stdio: [stdin, 'pipe', 'pipe'],
          detached: process.platform !== 'win32',     // (a process group, for killTree)
        });
      } catch (e) {
        if (hooks.onStartError) {
          hooks.onStartError(step.cmd, e);
        }
        resolve(null);
        return;
      }
      this.child = child;
      this.childStop = step.stop || null;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (!step.quiet) {
          show(chunk, 'stdout');
        }
      });
      child.stderr.on('data', (chunk) => {
        if (id === this.seq) {
          err.text += chunk;
        }
        if (!step.holdErr) {
          show(chunk, 'stderr');
        }
      });
      if (child.stdin) {
        child.stdin.on('error', () => {});      // (the program ended before reading what was sent)
      }
      let failed = false;
      child.on('error', (e) => {
        failed = true;
        if (id === this.seq && hooks.onStartError) {
          hooks.onStartError(step.cmd, e);
        }
        if (this.child === child) {
          this.child = null;
          this.childStop = null;
        }
        resolve(null);
      });
      child.on('close', (code) => {
        if (this.child === child) {
          this.child = null;
          this.childStop = null;
        }
        if (!failed) {
          resolve(id === this.seq ? code : null);
        }
      });
    });
  }
}

module.exports = {
  findProjectRoot,
  hostOf,
  chooseRunner,
  findTool,
  registerHost,
  checkHost,
  resolveLayout,
  sfcPathFor,
  LINE_RE,
  parseDiagnostics,
  planRun,
  stepEnv,
  killTree,
  Runner,
  HOSTS,
  TOOLS,
  TOOL_CANDIDATES,
  TOOL_PATHS,
};
