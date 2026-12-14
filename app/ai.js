// The AI panel's runner (main process): one request at a time to Claude Code (claude), Gemini
// (gemini CLI / Antigravity agy) or Codex (codex exec --json), headless, in the open project folder. Their
// stream-json / JSONL lines become the panel's events (send('ai:event', ...)):
//   { kind: 'session', id, model }             the conversation, for the next request (--resume)
//   { kind: 'text', msgId, text }              a piece of the answer as it is written
//   { kind: 'textFull', msgId, text }          an answer's whole text (when no pieces came)
//   { kind: 'tool', id, name, input }          a tool it uses (Read, Edit, Write, Bash ...)
//   { kind: 'toolDone', id, error, file }      its end; file: a file it wrote (Edit, Write ...)
//   { kind: 'result', ok, text, ms, cost, denials: [{ tool, input }] }
//   { kind: 'end', code, stderr, stopped }
// File edits in the project are allowed; the Sofia documents can be read; commands (Bash) only when the panel
// allows them. Anything else is refused and comes back in `denials` (where supported).
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const DEFAULT_CLAUDE_MODELS = [
  { id: 'sonnet', label: 'Sonnet (최신)' },
  { id: 'opus', label: 'Opus (최신)' },
  { id: 'haiku', label: 'Haiku (최신)' },
];

const DEFAULT_GEMINI_MODELS = [
  { id: '', label: '자동 (최신 기본)' },
  { id: 'pro', label: 'Gemini Pro (최신)' },
  { id: 'flash', label: 'Gemini Flash (최신)' },
  { id: 'flash-lite', label: 'Gemini Flash-Lite (최신)' },
];

const DEFAULT_AGY_MODELS = [
  { id: '', label: '자동 (최신 기본)' },
];

// '' = no -m: Codex uses the model of the user's ~/.codex/config.toml
const DEFAULT_CODEX_MODELS = [
  { id: '', label: '자동 (codex 설정)' },
];

const TOOL_ALIASES = {
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  create_file: 'Write',
  glob: 'Glob',
  list_directory: 'Glob',
  list_dir: 'Glob',
  find_by_name: 'Glob',
  grep: 'Grep',
  search_file_content: 'Grep',
  grep_search: 'Grep',
  run_shell_command: 'Bash',
  run_command: 'Bash',
  shell: 'Bash',
  execute_command: 'Bash',
  web_fetch: 'WebFetch',
  read_url_content: 'WebFetch',
  google_web_search: 'WebSearch',
  search_web: 'WebSearch',
};

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

// Claude Code's program: the setting, SOFIA_CLAUDE_EXE (a .js runs with this Electron as Node: the self test's
// stand-in), npm's global folder, the native installer's folder, then PATH. Returns { cmd, pre } or null.
function findClaude(setting) {
  const given = setting || process.env.SOFIA_CLAUDE_EXE;
  if (given) {
    if (!fs.existsSync(given)) {
      return null;
    }
    return /\.c?js$/i.test(given) ? { cmd: process.execPath, pre: [given], node: true } : { cmd: given, pre: [] };
  }
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const places = [];
  if (process.env.APPDATA) {
    places.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe));
  }
  places.push(path.join(os.homedir(), '.local', 'bin', exe), path.join(os.homedir(), '.claude', 'local', exe));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) {
      places.push(path.join(dir, exe));
    }
  }
  const found = places.find(isFile);
  return found ? { cmd: found, pre: [] } : null;
}

// Gemini's program: the setting, SOFIA_GEMINI_EXE (a .js runs with this Electron as Node: the self test's
// stand-in), @google/gemini-cli (npm global / PATH), then Google Antigravity CLI (agy).
// Returns { cmd, pre, node?, kind: 'gemini' | 'agy' } or null.
function findGemini(setting) {
  const given = setting || process.env.SOFIA_GEMINI_EXE;
  if (given) {
    if (!fs.existsSync(given)) {
      return null;
    }
    const kind = /(^|[-_.])agy(\.|[-_]|$)/i.test(path.basename(given)) ? 'agy' : 'gemini';
    if (/\.c?js$/i.test(given)) {
      return { cmd: process.execPath, pre: [given], node: true, kind };
    }
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(given)) {
      return { cmd: process.env.ComSpec || 'cmd.exe', pre: ['/d', '/s', '/c', given], kind };
    }
    return { cmd: given, pre: [], kind };
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  // 1) @google/gemini-cli (prefer direct JS via Node to avoid cmd.exe quoting on Windows)
  if (process.env.APPDATA) {
    const pkg = path.join(process.env.APPDATA, 'npm', 'node_modules', '@google', 'gemini-cli');
    for (const rel of [path.join('dist', 'index.js'), path.join('bundle', 'gemini.js')]) {
      const jsEntry = path.join(pkg, rel);
      if (isFile(jsEntry)) {
        return { cmd: process.execPath, pre: [jsEntry], node: true, kind: 'gemini' };
      }
    }
  }
  const geminiNames = process.platform === 'win32' ? ['gemini.exe', 'gemini.cmd'] : ['gemini'];
  for (const dir of pathDirs) {
    for (const name of geminiNames) {
      const full = path.join(dir, name);
      if (isFile(full)) {
        if (/\.cmd$/i.test(full)) {
          return { cmd: process.env.ComSpec || 'cmd.exe', pre: ['/d', '/s', '/c', full], kind: 'gemini' };
        }
        return { cmd: full, pre: [], kind: 'gemini' };
      }
    }
  }
  // 2) Google Antigravity CLI (agy)
  const agyExe = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const agyPlaces = [];
  if (process.env.LOCALAPPDATA) {
    agyPlaces.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', agyExe));
  }
  agyPlaces.push(path.join(os.homedir(), '.local', 'bin', agyExe));
  for (const dir of pathDirs) {
    agyPlaces.push(path.join(dir, agyExe));
  }
  const agyFound = agyPlaces.find(isFile);
  return agyFound ? { cmd: agyFound, pre: [], kind: 'agy' } : null;
}

// a real node.exe on PATH (so the AI's own commands do not inherit ELECTRON_RUN_AS_NODE), else null
function findNode() {
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir && isFile(path.join(dir, name))) {
      return path.join(dir, name);
    }
  }
  return null;
}

// Codex's program: the setting, SOFIA_CODEX_EXE (a .js runs with this Electron as Node: the self test's
// stand-in), @openai/codex (npm global, its bin/codex.js run by node: no cmd.exe quoting), codex on PATH.
// Returns { cmd, pre, node? } or null.
function findCodex(setting) {
  const given = setting || process.env.SOFIA_CODEX_EXE;
  const viaNode = (js) => {
    const realNode = findNode();
    return realNode ? { cmd: realNode, pre: [js] } : { cmd: process.execPath, pre: [js], node: true };
  };
  if (given) {
    if (!fs.existsSync(given)) {
      return null;
    }
    if (/\.c?js$/i.test(given)) {
      return { cmd: process.execPath, pre: [given], node: true };
    }
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(given)) {
      return { cmd: process.env.ComSpec || 'cmd.exe', pre: ['/d', '/s', '/c', given] };
    }
    return { cmd: given, pre: [] };
  }
  const roots = [];
  if (process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) {
      roots.push(path.join(dir, 'node_modules'));
    }
  }
  for (const root of roots) {
    const js = path.join(root, '@openai', 'codex', 'bin', 'codex.js');
    if (isFile(js)) {
      return viaNode(js);
    }
  }
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of names) {
      const full = dir && path.join(dir, name);
      if (full && isFile(full)) {
        return /\.cmd$/i.test(full)
          ? { cmd: process.env.ComSpec || 'cmd.exe', pre: ['/d', '/s', '/c', full] }
          : { cmd: full, pre: [] };
      }
    }
  }
  return null;
}

function execText(cmd, args, { node = false, timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env);
    if (node) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    let child;
    try {
      child = cp.spawn(cmd, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (code) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') {
          cp.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
        } else {
          child.kill('SIGTERM');
        }
      } catch (e) { /* ignore */ }
      finish(-1);
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

function titleAlias(id) {
  return `${id.charAt(0).toUpperCase()}${id.slice(1)} (최신)`;
}

// Parses Claude Code `--help` for `--model <model>` latest aliases (e.g. 'fable', 'opus', or 'sonnet')
function parseClaudeHelpModels(text) {
  const out = DEFAULT_CLAUDE_MODELS.map((m) => Object.assign({}, m));
  const seen = new Set(out.map((m) => m.id));
  const m = /--model\s+<[^>]+>([\s\S]*?)(?:\r?\n\s{2,}-|\r?\n[A-Z][a-z]+:|$)/.exec(String(text || ''));
  if (m) {
    const matches = m[1].matchAll(/'([a-z][a-z0-9._-]{1,30})'/g);
    for (const hit of matches) {
      const id = hit[1];
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, label: titleAlias(id) });
      }
    }
  }
  return out;
}

// Parses `agy models` output (`id\tDisplay Name`), keeping Gemini/non-Claude models in server order
function parseAgyModels(text) {
  const items = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line)) {
      continue;
    }
    let id = '';
    let label = '';
    const tab = line.indexOf('\t');
    if (tab > 0) {
      id = line.slice(0, tab).trim();
      label = line.slice(tab + 1).trim();
    } else {
      const m = /^([a-z0-9][a-z0-9._:-]+)\s{2,}(.+)$/i.exec(line);
      if (m) {
        id = m[1].trim();
        label = m[2].trim();
      }
    }
    if (!id || !/^[a-z0-9][a-z0-9._:-]+$/i.test(id) || /^claude[-_]/i.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    items.push({ id, label: label || id });
  }
  return items;
}

async function listClaudeModels(claudePath) {
  const exe = findClaude(claudePath);
  if (!exe) {
    return DEFAULT_CLAUDE_MODELS.map((m) => Object.assign({}, m));
  }
  const r = await execText(exe.cmd, [...exe.pre, '--help'], { node: !!exe.node, timeout: 6000 });
  return parseClaudeHelpModels(`${r.stdout}\n${r.stderr}`);
}

async function listGeminiModels(geminiPath) {
  const exe = findGemini(geminiPath);
  if (!exe) {
    return DEFAULT_GEMINI_MODELS.map((m) => Object.assign({}, m));
  }
  if (exe.kind === 'agy') {
    const r = await execText(exe.cmd, [...exe.pre, 'models'], { node: !!exe.node, timeout: 12000 });
    const parsed = parseAgyModels(r.stdout);
    if (parsed.length > 0) {
      return [{ id: '', label: '자동 (최신 기본)' }, ...parsed];
    }
    return DEFAULT_AGY_MODELS.map((m) => Object.assign({}, m));
  }
  return DEFAULT_GEMINI_MODELS.map((m) => Object.assign({}, m));
}

// Parses `codex debug models` ({ models: [{ slug, display_name, visibility, default_reasoning_level,
// supported_reasoning_levels: [{ effort }] }] }): the models shown in Codex's own list, in its order.
// Each item: { id, label, efforts: [...], defaultEffort }.
function parseCodexModels(text) {
  let j;
  try {
    const s = String(text || '');
    j = JSON.parse(s.slice(s.indexOf('{')));
  } catch (e) {
    return [];
  }
  const items = [];
  const seen = new Set();
  for (const m of Array.isArray(j && j.models) ? j.models : []) {
    const id = m && typeof m.slug === 'string' ? m.slug : '';
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id) || seen.has(id) || (m.visibility && m.visibility !== 'list')) {
      continue;
    }
    seen.add(id);
    const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
      .map((l) => (l && typeof l.effort === 'string' ? l.effort : ''))
      .filter((e) => /^[a-z]+$/.test(e));
    items.push({
      id,
      label: typeof m.display_name === 'string' && m.display_name ? m.display_name : id,
      efforts,
      defaultEffort: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : '',
    });
  }
  return items;
}

async function listCodexModels(codexPath) {
  const exe = findCodex(codexPath);
  if (!exe) {
    return DEFAULT_CODEX_MODELS.map((m) => Object.assign({}, m));
  }
  const r = await execText(exe.cmd, [...exe.pre, 'debug', 'models'], { node: !!exe.node, timeout: 20000 });
  const parsed = parseCodexModels(r.stdout);
  return parsed.length > 0 ? [...DEFAULT_CODEX_MODELS, ...parsed] : DEFAULT_CODEX_MODELS.map((m) => Object.assign({}, m));
}

async function listAllModels({ claudePath, geminiPath, codexPath } = {}) {
  const gem = findGemini(geminiPath);
  const [claude, gemini, codex] = await Promise.all([
    listClaudeModels(claudePath),
    listGeminiModels(geminiPath),
    listCodexModels(codexPath),
  ]);
  return { claude, gemini, codex, geminiKind: gem ? gem.kind : null, updatedAt: Date.now() };
}

// a folder as a Read rule of Claude Code: Y:\game-dev\Sofia -> //y/game-dev/Sofia/**
function readRule(dir) {
  const p = path.resolve(dir).replace(/\\/g, '/');
  const m = /^([A-Za-z]):\/(.*)$/.exec(p);
  return `Read(${m ? `//${m[1].toLowerCase()}/${m[2]}` : `/${p}`}/**)`;
}

// extra: what the IDE's plugins add: { docs: [file], examples: [{ label, dir }] } (the pixel IDE: the pixel spec and guide)
function systemPrompt(folder, docsRoot, extra) {
  const { resolveLayout } = require('../core/runcore.js');
  const lay = resolveLayout(docsRoot);
  const docs = [
    path.join(lay.coreDocsRoot, '언어명세.md'),
    path.join(lay.coreDocsRoot, '표준함수.md'),
    path.join(lay.coreDocsRoot, '표준함수모듈.md'),
    ...((extra && extra.docs) || []),
  ].filter((f) => f && fs.existsSync(f));
  const exLines = [];
  if (fs.existsSync(lay.sofiaEx)) exLines.push(`  - Sofia 예제: ${lay.sofiaEx}`);
  for (const ex of (extra && extra.examples) || []) {
    if (ex && ex.dir && fs.existsSync(ex.dir)) exLines.push(`  - ${ex.label}: ${ex.dir}`);
  }
  return [
    '너는 Sofia IDE의 AI 창에서 일하는 도우미다. 사용자가 IDE에서 연 프로젝트 폴더가 작업 폴더다.',
    `작업 폴더: ${folder}`,
    '- 프로젝트는 SofiaScript(.sf, Lua를 닮은 언어) 프로그램이다. 문법과 모듈이 헷갈리면 추측하지 말고 아래 설명서를 읽는다(읽기만 된다).',
    ...docs.map((d) => `  - ${d}`),
    ...exLines,
    '- 파일은 작업 폴더 안에서만 만들고 고친다. 사용자가 고쳐 달라고 하면 설명만 하지 말고 파일에 바로 반영한다.',
    '- IDE가 고친 파일을 다시 읽어 편집기에 보여 준다. 답에는 무엇을 바꿨는지 짧게 쓴다.',
    '- 사용자에게는 한국어로 답한다.',
  ].filter(Boolean).join('\n');
}

// the command Codex ran, without the shell wrapper it adds: `"…\powershell.exe" -Command 'dir'` -> dir,
// `/bin/bash -lc "ls"` -> ls
function codexCommandText(cmd) {
  const s = String(cmd || '').trim();
  const unq = (t) => {
    const q = /^(['"])([\s\S]*)\1$/.exec(t.trim());
    return q ? q[2] : t.trim();
  };
  let m = /^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?(?:\s+-(?!command\b)\w+)*\s+-Command\s+([\s\S]+)$/i.exec(s);
  if (m) {
    return unq(m[1]);
  }
  m = /^"?(?:\S*[\\/])?(?:ba|z)?sh(?:\.exe)?"?\s+-l?c\s+([\s\S]+)$/i.exec(s);
  return m ? unq(m[1]) : s;
}

function normalizeTool(rawName, rawInput, folder) {
  const name = TOOL_ALIASES[String(rawName || '').toLowerCase()] || rawName || 'tool';
  let obj = rawInput;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (e) {
      obj = {};
    }
  }
  if (!obj || typeof obj !== 'object') {
    obj = {};
  }
  const input = Object.assign({}, obj);
  const rawFile = input.file_path || input.notebook_path || input.path || input.Path || input.TargetFile || input.AbsolutePath || '';
  if (rawFile && typeof rawFile === 'string') {
    input.file_path = path.isAbsolute(rawFile) ? rawFile : path.resolve(folder, rawFile);
  }
  if (!input.command && (input.CommandLine || input.cmd)) {
    input.command = input.CommandLine || input.cmd;
  }
  if (!input.pattern && (input.Pattern || input.Query || input.query)) {
    input.pattern = input.Pattern || input.Query || input.query;
  }
  if (!input.url && input.Url) {
    input.url = input.Url;
  }
  if (!input.query && input.Query) {
    input.query = input.Query;
  }
  return { name, input };
}

const AI_IMAGE_LIMITS = { count: 4, bytes: 5 * 1024 * 1024 };

// Only accept image bytes from the page, never paths or file names for the CLI.
function parseImages(images = []) {
  if (!Array.isArray(images) || images.length > AI_IMAGE_LIMITS.count) {
    throw new Error('첨부할 그림이 너무 많습니다.');
  }
  return images.map((url) => {
    const match = typeof url === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.exec(url);
    if (!match || url.length - match[0].length > Math.ceil(AI_IMAGE_LIMITS.bytes / 3) * 4) {
      throw new Error('그림의 형식이나 크기를 확인해 주세요.');
    }
    const bytes = Buffer.from(url.slice(match[0].length), 'base64');
    const type = match[1];
    const valid = type === 'png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : type === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : type === 'gif' ? /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))
          : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
    if (!valid || bytes.length > AI_IMAGE_LIMITS.bytes) {
      throw new Error('첨부한 그림을 읽을 수 없습니다.');
    }
    return { type, bytes };
  });
}

class AiRunner {
  constructor(send) {
    this.send = send;
    this.child = null;
    this.stopped = false;
  }

  get busy() {
    return !!this.child;
  }

  // req.images: optional list of data URLs in the order shown in the composer.
  // Returns { started: true } or { error }.
  start(req) {
    if (this.child) {
      return { error: 'AI가 아직 앞의 요청을 하고 있습니다. 끝나거나 멈춘 뒤에 보내 주세요.' };
    }
    const folder = req.folder && path.resolve(req.folder);
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      return { error: '먼저 프로젝트 폴더를 열어 주세요.' };
    }
    const provider = req.provider === 'gemini' || req.provider === 'codex' ? req.provider : 'claude';
    if (req.outputOnly) {
      req = { ...req, session: null, allowBash: false };
    }
    const docsRoot = req.docsRoot || folder;
    let exe;
    let args;
    let stdinText = req.text;
    let label = 'Claude Code';
    let kind = 'claude';

    if (provider === 'codex') {
      label = 'Codex';
      kind = 'codex';
      exe = findCodex(req.codexPath);
      if (!exe) {
        return {
          error: 'Codex CLI(codex)를 찾지 못했습니다. 설치: npm install -g @openai/codex, '
            + '그다음 터미널에서 codex를 한 번 실행해 로그인해 주세요.',
        };
      }
      // `codex exec`: the request comes from stdin ('-'), events are JSONL. Edits are allowed in the project
      // (workspace-write: reads anywhere, writes only in the folder, no network); with commands allowed the
      // sandbox is off (danger-full-access). approval_policy never: nothing waits for a human who is not there.
      // (-c values without TOML quotes are taken as plain strings, so cmd.exe quoting cannot hurt them.)
      args = [...exe.pre, 'exec'];
      if (req.session && !/^[A-Za-z0-9_-]+$/.test(req.session)) {
        req = Object.assign({}, req, { session: null });
      }
      if (req.session) {
        args.push('resume');
      }
      args.push('--json', '--skip-git-repo-check',
        '-c', `sandbox_mode=${req.outputOnly ? 'read-only' : req.allowBash ? 'danger-full-access' : 'workspace-write'}`,
        '-c', 'approval_policy=never');
      if (req.outputOnly && req.fast && (!req.effort || /^(medium|high|xhigh)$/.test(req.effort))) {
        req = { ...req, effort: 'low' };
      }
      if (req.model && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(req.model)) {
        args.push('-m', req.model);
      }
      if (req.effort && /^[a-z]+$/.test(req.effort)) {
        args.push('-c', `model_reasoning_effort=${req.effort}`);
      }
      if (!req.session && !req.outputOnly) {
        stdinText = `[시스템 안내]\n${systemPrompt(folder, docsRoot, req.extra)}\n[/시스템 안내]\n\n${req.text}`;
      }
    } else if (provider === 'gemini') {
      label = 'Gemini';
      exe = findGemini(req.geminiPath);
      if (!exe) {
        return {
          error: 'Gemini CLI(gemini 또는 agy)를 찾지 못했습니다. 설치: npm install -g @google/gemini-cli '
            + '(또는 Antigravity CLI agy 설치) 후 터미널에서 한 번 실행해 로그인해 주세요.',
        };
      }
      kind = exe.kind;
      const sameDocs = req.outputOnly || path.resolve(docsRoot).toLowerCase() === folder.toLowerCase();
      if (kind === 'agy') {
        // agy exposes Neon reasoning levels as distinct model ids. A latency-sensitive
        // command can opt in for this call without changing the user's chat selection.
        if (req.outputOnly && req.fast && /^gemini-4-neon-(medium|high|xhigh)$/.test(req.model)) {
          req = { ...req, model: 'gemini-4-neon-low' };
        }
        // agy takes the prompt as the VALUE of --print and ignores stdin; the --print= form is added below
        args = [...exe.pre, '--output-format', 'stream-json', '--mode', req.outputOnly ? 'plan' : req.allowBash ? 'auto' : 'accept-edits'];
        if (!sameDocs) {
          args.push('--add-dir', docsRoot);
        }
      } else {
        args = [...exe.pre, '-p', '', '--output-format', 'stream-json', '--approval-mode', req.outputOnly ? 'default' : req.allowBash ? 'yolo' : 'auto_edit'];
        if (!sameDocs) {
          args.push('--include-directories', docsRoot);
        }
      }
      if (req.session) {
        args.push('--resume', req.session);
      }
      if (req.model) {
        args.push('--model', req.model);
      }
      if (!req.session && !req.outputOnly) {
        stdinText = `[시스템 안내]\n${systemPrompt(folder, docsRoot, req.extra)}\n[/시스템 안내]\n\n${req.text}`;
      }
    } else {
      exe = findClaude(req.claudePath);
      if (!exe) {
        return {
          error: 'Claude Code(claude)를 찾지 못했습니다. 설치: npm install -g @anthropic-ai/claude-code, '
            + '그다음 터미널에서 claude를 한 번 실행해 로그인해 주세요.',
        };
      }
      const allowed = [readRule(docsRoot)];
      if (req.allowBash) {
        allowed.push('Bash');
      }
      args = [...exe.pre, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      if (req.outputOnly) {
        if (req.fast && /^opus$/i.test(req.model || '')) {
          req = { ...req, model: 'sonnet' };
        }
        args.push('--tools', '', '--no-session-persistence');
      } else {
        args.push('--permission-mode', 'acceptEdits', '--allowedTools', allowed.join(','),
          '--append-system-prompt', systemPrompt(folder, docsRoot, req.extra));
      }
      if (req.session) {
        args.push('--resume', req.session);
      }
      if (req.model) {
        args.push('--model', req.model);
      }
    }

    // Claude accepts inline image blocks. File-based CLIs get a private directory
    // for this turn only, separate from the user's project and other temp files.
    let imageDir;
    const files = [];
    const cleanup = () => {
      if (!imageDir) {
        return;
      }
      for (const file of files) {
        try { fs.unlinkSync(file); } catch (e) { /* already removed or in use */ }
      }
      try { fs.rmdirSync(imageDir); } catch (e) { /* never remove other files */ }
    };
    const env = Object.assign({}, process.env);
    if (exe.node) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    let child;
    try {
      const images = parseImages(req.images);
      if (images.length && kind === 'claude') {
        const content = images.map(({ type, bytes }) => ({
          type: 'image', source: { type: 'base64', media_type: 'image/' + type, data: bytes.toString('base64') },
        }));
        content.push({ type: 'text', text: stdinText });
        args.push('--input-format', 'stream-json');
        stdinText = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
      } else if (images.length) {
        imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-ai-'));
        for (const { type, bytes } of images) {
          const file = path.join(imageDir, 'image-' + (files.length + 1) + '.' + type);
          files.push(file);
          fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
          if (kind === 'codex') {
            args.push('--image', file);
          }
        }
        if (provider === 'gemini') {
          args.push(kind === 'agy' ? '--add-dir' : '--include-directories', imageDir);
          const tool = kind === 'agy' ? 'view_file' : 'read_file';
          stdinText += '\n\n[IDE 첨부 그림] ' + tool + ' 도구로 다음 그림을 순서대로 열어 확인하세요. 열 수 없으면 알려 주세요.\n' + files.join('\n');
        }
      }
      if (kind === 'codex') {
        if (req.session) {
          args.push(req.session);
        }
        args.push('-');
      } else if (kind === 'agy') {
        if (process.platform === 'win32' && stdinText.length > 24000) {
          cleanup();
          return { error: 'Antigravity(agy)에는 요청을 명령줄로 보내서 너무 깁니다(약 24000자까지). 요청을 줄여 주세요.' };
        }
        args.push('--print=' + stdinText);
        stdinText = '';
      }
      child = cp.spawn(exe.cmd, args, { cwd: folder, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      cleanup();
      return { error: `${label}을(를) 시작하지 못했습니다: ${e.message}` };
    }
    this.child = child;
    this.stopped = false;
    const tools = new Map();               // tool_use id -> { name, input, done? }
    const st = {
      provider,
      kind,
      outputOnly: !!req.outputOnly,
      folder,
      startedAt: Date.now(),
      msgId: 'm0',
      msgSeq: 0,
      toolSeq: 0,
      sawJson: false,
      sawText: false,
      sawResult: false,
      sessionSent: false,
      lastError: '',
      plainBuf: '',
      denials: [],
    };
    let buf = '';
    let stderr = '';
    let ended = false;
    const finish = (code) => {
      if (ended) {
        return;
      }
      ended = true;
      cleanup();
      if (buf.trim()) {
        this.line(buf, tools, st);
      }
      if (st.provider === 'gemini' && !st.sawJson && st.plainBuf.trim()) {
        st.sawText = true;
        this.send({ kind: 'textFull', msgId: st.msgId, text: st.plainBuf.trim() });
      }
      if ((st.provider === 'gemini' || st.provider === 'codex') && !st.sawResult && !this.stopped && code === 0 && st.sawText) {
        this.send({ kind: 'result', ok: true, text: '', ms: Date.now() - st.startedAt, cost: 0, denials: [] });
      }
      this.child = null;
      this.send({ kind: 'end', code, stderr: stderr.slice(-4000), stopped: this.stopped });
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const one = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (one.trim()) {
          this.line(one, tools, st);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (e) => {
      stderr += `\n${e.message}`;
      finish(-1);
    });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');
    return { started: true, provider, kind, model: req.model, effort: req.effort || '' };
  }

  // one line of stream-json
  line(text, tools, st) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      if (st && st.provider === 'gemini' && !st.sawJson) {
        st.plainBuf += (st.plainBuf ? '\n' : '') + text;
      }
      return;
    }
    if (st) {
      st.sawJson = true;
    }
    if (st && st.provider === 'codex') {
      this.codexLine(j, tools, st);
      return;
    }
    if (st && st.provider === 'gemini') {
      this.geminiLine(j, tools, st);
      return;
    }
    if (j.type === 'system' && j.subtype === 'init' && j.session_id) {
      this.send({ kind: 'session', id: j.session_id, model: j.model || '' });
    } else if (j.type === 'stream_event' && j.event) {
      const e = j.event;
      if (e.type === 'message_start' && e.message) {
        this.msgId = e.message.id;
      } else if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
        this.send({ kind: 'text', msgId: this.msgId, text: e.delta.text });
      }
    } else if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
      if (j.parent_tool_use_id) {
        return;                              // (a helper agent's own steps)
      }
      for (const c of j.message.content) {
        if (c.type === 'text' && c.text) {
          this.send({ kind: 'textFull', msgId: j.message.id, text: c.text });
        } else if (c.type === 'tool_use') {
          tools.set(c.id, { name: c.name, input: c.input || {} });
          this.send({ kind: 'tool', id: c.id, name: c.name, input: c.input || {} });
        }
      }
    } else if (j.type === 'user' && j.message && Array.isArray(j.message.content)) {
      for (const c of j.message.content) {
        if (c.type === 'tool_result' && tools.has(c.tool_use_id)) {
          const t = tools.get(c.tool_use_id);
          const file = !c.is_error && WRITES.has(t.name) ? (t.input.file_path || t.input.notebook_path || null) : null;
          this.send({ kind: 'toolDone', id: c.tool_use_id, error: !!c.is_error, file });
        }
      }
    } else if (j.type === 'result') {
      if (st) {
        st.sawResult = true;
      }
      this.send({
        kind: 'result',
        ok: !j.is_error && j.subtype === 'success',
        text: typeof j.result === 'string' ? j.result : '',
        ms: j.duration_ms || 0,
        cost: j.total_cost_usd || 0,
        denials: (j.permission_denials || []).map((d) => ({ tool: d.tool_name, input: d.tool_input || {} })),
      });
      if (j.session_id) {
        this.send({ kind: 'session', id: j.session_id });
      }
    }
  }

  // one line of `codex exec --json`: thread.started, turn.started, item.started / item.completed (item.type:
  // agent_message, reasoning, command_execution, file_change, mcp_tool_call, web_search, todo_list, error),
  // turn.completed, turn.failed, error
  codexLine(j, tools, st) {
    const emitTool = (id, name, input) => {
      if (!tools.has(id)) {
        tools.set(id, { name, input, done: false });
        this.send({ kind: 'tool', id, name, input });
      }
    };
    const finishTool = (id, isError, file) => {
      const t = tools.get(id);
      if (!t || t.done) {
        return;
      }
      t.done = true;
      this.send({ kind: 'toolDone', id, error: !!isError, file: file || null });
    };
    if (j.type === 'thread.started') {
      if (j.thread_id) {
        st.sessionSent = true;
        this.send({ kind: 'session', id: j.thread_id, model: '' });
      }
      return;
    }
    if ((j.type === 'item.started' || j.type === 'item.updated' || j.type === 'item.completed') && j.item) {
      const it = j.item;
      const done = j.type === 'item.completed';
      const base = String(it.id || `codex-${++st.toolSeq}`);
      if (it.type === 'agent_message') {
        if ((done || st.outputOnly) && typeof it.text === 'string' && it.text) {
          st.sawText = true;
          this.send({ kind: 'textFull', msgId: st.outputOnly ? it.id || 'response' : `c${++st.msgSeq}`, text: it.text });
        }
      } else if (it.type === 'command_execution') {
        emitTool(base, 'Bash', { command: codexCommandText(it.command) });
        if (done) {
          const declined = it.status === 'declined';
          if (declined) {
            st.denials.push({ tool: 'Bash', input: { command: codexCommandText(it.command) } });
          }
          finishTool(base, declined || it.status === 'failed' || (typeof it.exit_code === 'number' && it.exit_code !== 0));
        }
      } else if (it.type === 'file_change') {
        const changes = Array.isArray(it.changes) ? it.changes : [];
        changes.forEach((c, i) => {
          const file = c && typeof c.path === 'string' ? (path.isAbsolute(c.path) ? c.path : path.resolve(st.folder, c.path)) : '';
          const name = c && c.kind === 'add' ? 'Write' : (c && c.kind === 'delete' ? 'Delete' : 'Edit');
          emitTool(`${base}:${i}`, name, file ? { file_path: file } : {});
          if (done) {
            finishTool(`${base}:${i}`, it.status === 'failed' || it.status === 'declined', it.status === 'completed' ? file : null);
          }
        });
      } else if (it.type === 'mcp_tool_call') {
        emitTool(base, `${it.server ? `${it.server}.` : ''}${it.tool || 'mcp'}`, it.arguments && typeof it.arguments === 'object' ? it.arguments : {});
        if (done) {
          finishTool(base, it.status === 'failed' || !!it.error);
        }
      } else if (it.type === 'web_search') {
        emitTool(base, 'WebSearch', { query: it.query || '' });
        if (done) {
          finishTool(base, false);
        }
      } else if (it.type === 'todo_list') {
        emitTool(base, 'TodoWrite', {});
        if (done) {
          finishTool(base, false);
        }
      } else if (it.type === 'error' && it.message) {
        st.lastError = String(it.message);
      }
      return;
    }
    if (j.type === 'turn.completed') {
      st.sawResult = true;
      this.send({ kind: 'result', ok: true, text: '', ms: Date.now() - st.startedAt, cost: 0, denials: st.denials });
    } else if (j.type === 'turn.failed') {
      st.sawResult = true;
      const msg = (j.error && (j.error.message || (typeof j.error === 'string' ? j.error : ''))) || st.lastError || 'Codex가 일을 끝내지 못했습니다.';
      this.send({ kind: 'result', ok: false, text: msg, ms: Date.now() - st.startedAt, cost: 0, denials: st.denials });
    } else if (j.type === 'error') {
      st.lastError = String(j.message || (j.error && j.error.message) || st.lastError || '');
    }
  }

  // one line of Gemini CLI (j.type) or Antigravity CLI agy (j.event) stream-json
  geminiLine(j, tools, st) {
    const emitTool = (rawId, rawName, rawInput) => {
      const id = rawId || `gtool-${++st.toolSeq}`;
      if (!tools.has(id)) {
        const norm = normalizeTool(rawName, rawInput, st.folder);
        tools.set(id, Object.assign({ done: false }, norm));
        this.send({ kind: 'tool', id, name: norm.name, input: norm.input });
        st.msgId = `m${++st.msgSeq}`;
      }
      return id;
    };
    const finishTool = (id, isError) => {
      const t = tools.get(id);
      if (!t || t.done) {
        return;
      }
      t.done = true;
      const file = !isError && WRITES.has(t.name) ? (t.input.file_path || null) : null;
      this.send({ kind: 'toolDone', id, error: !!isError, file });
    };

    // --- Antigravity CLI (agy): { event: 'init' | 'step_update' | 'result', ... } ---
    if (j.event) {
      if (j.event === 'init') {
        const cid = j.conversation_id || j.session_id || (j.init && (j.init.conversation_id || j.init.session_id)) || '';
        const model = (j.init && j.init.model) || j.model || '';
        if (cid || model) {
          st.sessionSent = st.sessionSent || !!cid;
          this.send({ kind: 'session', id: cid, model });
        }
        return;
      }
      if (j.event === 'step_update' && j.step_update) {
        const u = j.step_update;
        if (u.conversation_id && !st.sessionSent) {
          st.sessionSent = true;
          this.send({ kind: 'session', id: u.conversation_id, model: u.model || '' });
        }
        // Only the response step is user-visible. Tool and reasoning updates can
        // also contain text_delta and must never become part of a command.
        const delta = u.step_type === 'agent_response' && typeof u.text_delta === 'string' && u.text_delta
          ? u.text_delta : u.delta;
        if (typeof delta === 'string' && delta) {
          st.sawText = true;
          this.send({ kind: 'text', msgId: st.msgId, text: delta });
        } else if (typeof u.text === 'string' && u.text) {
          st.sawText = true;
          this.send({ kind: 'textFull', msgId: st.msgId, text: u.text });
        } else if (u.response && typeof u.response.text === 'string' && u.response.text) {
          st.sawText = true;
          this.send({ kind: 'textFull', msgId: st.msgId, text: u.response.text });
        }
        const calls = [];
        if (Array.isArray(u.tool_calls)) {
          calls.push(...u.tool_calls);
        }
        if (u.response && Array.isArray(u.response.tool_calls)) {
          calls.push(...u.response.tool_calls);
        }
        if (u.tool_call) {
          calls.push(u.tool_call);
        } else if (u.tool_name || u.step_type === 'tool_call') {
          calls.push({ id: u.tool_id || `step-${u.step_index ?? st.toolSeq}`, name: u.tool_name || u.name || 'tool', input: u.parameters || u.input || u.args });
        }
        const doneState = /^(DONE|COMPLETED|SUCCESS|ERROR|FAILED)$/i.test(String(u.state || u.status || ''));
        const errState = /^(ERROR|FAILED)$/i.test(String(u.state || u.status || ''));
        for (const tc of calls) {
          const fn = tc.function || {};
          const id = emitTool(tc.id || tc.tool_id, tc.name || tc.tool_name || fn.name, tc.input || tc.parameters || tc.args || fn.arguments);
          if (doneState) {
            finishTool(id, errState);
          }
        }
        return;
      }
      if (j.event === 'result') {
        const r = j.result || j;
        st.sawResult = true;
        const cid = r.conversation_id || j.conversation_id || r.session_id || '';
        if (cid) {
          st.sessionSent = true;
          this.send({ kind: 'session', id: cid, model: r.model || '' });
        }
        const resp = typeof r.response === 'string' ? r.response : (typeof r.text === 'string' ? r.text : '');
        // A command may still be waiting for the last line after partial steps.
        if (resp && (!st.sawText || st.outputOnly)) {
          st.sawText = true;
          this.send({ kind: 'textFull', msgId: st.msgId, text: resp });
        }
        const ok = r.status ? /^SUCCESS$/i.test(String(r.status)) : !r.is_error;
        const ms = r.duration_seconds ? Math.round(r.duration_seconds * 1000) : (r.duration_ms || (Date.now() - st.startedAt));
        this.send({ kind: 'result', ok, text: ok ? '' : (r.error || resp || st.lastError || ''), ms, cost: 0, denials: [] });
        return;
      }
    }

    // --- @google/gemini-cli: { type: 'init' | 'message' | 'tool_use' | 'tool_result' | 'error' | 'result', ... } ---
    if (j.type === 'init') {
      if (j.session_id || j.model) {
        st.sessionSent = st.sessionSent || !!j.session_id;
        this.send({ kind: 'session', id: j.session_id || '', model: j.model || '' });
      }
    } else if (j.type === 'message') {
      if (j.role === 'assistant' && typeof j.content === 'string' && j.content) {
        st.sawText = true;
        if (j.delta) {
          this.send({ kind: 'text', msgId: st.msgId, text: j.content });
        } else {
          this.send({ kind: 'textFull', msgId: st.msgId, text: j.content });
          st.msgId = `m${++st.msgSeq}`;
        }
      }
    } else if (j.type === 'tool_use') {
      emitTool(j.tool_id || j.id, j.tool_name || j.name, j.parameters || j.input);
    } else if (j.type === 'tool_result') {
      const id = j.tool_id || j.id;
      if (id && tools.has(id)) {
        finishTool(id, j.status === 'error' || !!j.is_error || !!j.error);
      }
    } else if (j.type === 'error') {
      st.lastError = j.message || (j.error && j.error.message) || (typeof j.error === 'string' ? j.error : '');
    } else if (j.type === 'result') {
      st.sawResult = true;
      const ok = j.status ? j.status === 'success' : !j.is_error;
      const stats = j.stats || {};
      const ms = stats.duration_ms || stats.latency_ms || j.duration_ms || (Date.now() - st.startedAt);
      const errText = !ok
        ? ((j.error && (j.error.message || (typeof j.error === 'string' ? j.error : ''))) || st.lastError || (typeof j.result === 'string' ? j.result : ''))
        : '';
      this.send({ kind: 'result', ok, text: errText, ms, cost: 0, denials: [] });
      if (j.session_id) {
        this.send({ kind: 'session', id: j.session_id });
      }
    }
  }

  // ends the request (and what the AI CLI started). True when one was running.
  stop() {
    const child = this.child;
    if (!child) {
      return Promise.resolve(false);
    }
    this.stopped = true;
    return new Promise((done) => {
      child.once('close', () => done(true));
      if (process.platform === 'win32') {
        cp.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
      } else {
        child.kill('SIGTERM');
      }
      setTimeout(() => done(true), 5000);
    });
  }
}

module.exports = {
  AI_IMAGE_LIMITS,
  AiRunner, findClaude, findGemini, findCodex, normalizeTool, readRule, systemPrompt, codexCommandText,
  DEFAULT_CLAUDE_MODELS, DEFAULT_GEMINI_MODELS, DEFAULT_AGY_MODELS, DEFAULT_CODEX_MODELS,
  parseClaudeHelpModels, parseAgyModels, parseCodexModels,
  listClaudeModels, listGeminiModels, listCodexModels, listAllModels,
};
