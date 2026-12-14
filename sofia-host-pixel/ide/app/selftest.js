// The IDE's automatic checks: electron . --selftest   (from ide/; the window stays hidden)
//
// They drive the page as a user would (renderer.js's window.ideTest), type Korean through the Chrome
// DevTools Protocol's input-method calls, and compare the runs with the command-line tools. One line per
// check: 'SELFTEST ok NAME' or 'SELFTEST FAIL NAME: why'; the exit code is the number of failures.
//
// The input-method checks stand in for a person typing with the Windows Korean IME: they cover what the page
// does with composition events (전용IDE제작계획.md 1단계), not the IME itself.
'use strict';

const { ipcMain } = require('electron');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// a small RGBA PNG: rows of '#rrggbb' or null (transparent); for the image-tab check
function encodePng(rows) {
  const zlib = require('zlib');
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const h = rows.length;
  const w = rows[0].length;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  rows.forEach((row, y) => row.forEach((c, x) => {
    const o = y * (w * 4 + 1) + 1 + x * 4;
    if (c) {
      raw[o] = parseInt(c.slice(1, 3), 16);
      raw[o + 1] = parseInt(c.slice(3, 5), 16);
      raw[o + 2] = parseInt(c.slice(5, 7), 16);
      raw[o + 3] = 255;
    }
  }));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'build') {
      continue;
    }
    const a = path.join(src, e.name);
    const b = path.join(dst, e.name);
    if (e.isDirectory()) {
      copyDir(a, b);
    } else {
      fs.copyFileSync(a, b);
    }
  }
}

// pixel.exe processes whose command line holds `mark`
function pixelPids(mark) {
  const out = cp.execFileSync('powershell', ['-NoProfile', '-Command',
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='pixel.exe'\" | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }"],
  { windowsHide: true }).toString();
  return out.split(/\r?\n/).filter((l) => l.includes(mark)).map((l) => parseInt(l, 10));
}

// every .sf file of the Sofia folder (not the old copies, not build outputs)
function sofiaFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || ['node_modules', 'build', 'out'].includes(e.name)) {
        continue;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (e.name.endsWith('.sf')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

async function run(win, { IDE_ROOT, SOFIA_ROOT, core }) {
  const LAY = core.resolveLayout(SOFIA_ROOT);
  const wc = win.webContents;
  const pageErrors = [];
  wc.on('console-message', (e) => {
    if (e.level === 'error') {
      pageErrors.push(`${e.message} (${e.sourceId}:${e.lineNumber})`);
    }
  });
  await new Promise((ok) => ipcMain.once('ide:ready', ok));
  // runs `code` in the page; its value comes back as JSON (null when it cannot: an editor object)
  const js = async (code) => {
    try {
      return await wc.executeJavaScript(
        `(async () => { const v = await (${code}); try { return JSON.parse(JSON.stringify(v === undefined ? null : v)); } catch (e) { return null; } })()`, true);
    } catch (e) {
      throw new Error(`${e && e.message ? e.message : e} -- in: ${String(code).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  };
  const until = async (code, ms = 20000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await js(code);
      if (v) {
        return v;
      }
      if (Date.now() > end) {
        throw new Error(`waited ${ms} ms for: ${code}`);
      }
      await sleep(100);
    }
  };
  const python = process.env.SOFIA_PYTHON || 'python';
  const cli = (file, cwd) => cp.execFileSync(python, ['-X', 'utf8', LAY.astRunPy, file],
    { cwd, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) }).toString().replace(/\r\n/g, '\n');
  // the program's output in the panel: between the first line (▶) and the last (■ ...)
  const body = async () => {
    const text = (await js('ideTest.output()')).replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const from = lines.findIndex((l) => l.startsWith('▶')) + 1;
    const to = lines.findIndex((l) => l.startsWith('■'));
    return lines.slice(from, to < 0 ? undefined : to).filter((l) => !l.startsWith('(')).join('\n') + '\n';
  };
  const runEnded = () => until("ideTest.state.run === null && /■ /.test(ideTest.output())", 60000);

  let failures = 0;
  const only = process.env.SOFIA_SELFTEST_ONLY ? new RegExp(process.env.SOFIA_SELFTEST_ONLY) : null;
  const check = async (name, f) => {
    if (only && !only.test(name)) {
      return;
    }
    try {
      const note = await f();
      console.log(`SELFTEST ok ${name}${note ? ` (${note})` : ''}`);
      if (process.env.SOFIA_SELFTEST_TRACE && pageErrors.length) {
        console.log(`TRACE page errors so far: ${pageErrors.length}`);
      }
    } catch (e) {
      failures += 1;
      console.log(`SELFTEST FAIL ${name}: ${e && e.message ? e.message : e}`);
    }
  };
  const expect = (cond, what) => {
    if (!cond) {
      throw new Error(what);
    }
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia ide 시험 '));
  try {
    // ------------------------------------------------------------ the editor and the colours
    await check('editor and TextMate grammar load', async () => {
      expect(await js('ideTest.state.grammar') === 'textmate', 'the grammar in use is not textmate');
      const sample = "-- 주석\nimport game.battle as b\nfunc area(r)\n    print('{r} 넓이: {math.floor(r * r)}\\n')\nend\n";
      const c = await js(`ideTest.classes(${JSON.stringify(sample)}, 'sofia')`);
      const at = (line, text) => c[line][sample.split('\n')[line].indexOf(text)];
      const want = [[0, '주석', 'comment'], [1, 'import', 'keyword'], [1, 'game', 'entity.name.namespace'],
        [2, 'func', 'storage.type'], [2, 'area', 'entity.name.function'], [3, 'print', 'support.function'],
        [3, '넓이', 'string'], [3, 'math', 'support.class'], [3, '\\n', 'constant.character.escape'], [4, 'end', 'keyword']];
      for (const [line, text, cls] of want) {
        expect(at(line, text) === cls, `'${text}' is '${at(line, text)}', not '${cls}'`);
      }
      return `${want.length} spots`;
    });

    await check('TextMate and Monarch colour the Sofia files alike', async () => {
      let lines = 0;
      let differ = 0;
      const samples = [];
      const files = sofiaFiles(SOFIA_ROOT);
      for (const f of files) {
        const r = await js(`ideTest.compareTokens(${JSON.stringify(fs.readFileSync(f, 'utf8'))})`);
        lines += r.lines;
        differ += r.diffs.length;
        for (const d of r.diffs.slice(0, 2)) {
          if (samples.length < 12) {
            samples.push(`${path.relative(SOFIA_ROOT, f)}:${d.line}:${d.column} tm=${d.textmate || '-'} monarch=${d.monarch || '-'}  ${d.text.trim().slice(0, 70)}`);
          }
        }
      }
      console.log(`TOKENS files=${files.length} lines=${lines} differing_lines=${differ}`);
      // cases the files do not have: a string not closed on its line, a block comment and a [[ string over lines
      const edge = ["let s = 'not closed\nlet x = 1\n", 'let s = "a {x\nlet y = 2\n', '--[[ a\nb ]] let z = 3\n', 'let m = [[a\nb]] .. 1\n'];
      for (const t of edge) {
        const r = await js(`ideTest.compareTokens(${JSON.stringify(t)})`);
        console.log(`TOKENS edge ${JSON.stringify(t)}: ${r.diffs.length === 0 ? 'same' : r.diffs.map((d) => `line ${d.line}:${d.column} tm=${d.textmate || '-'} monarch=${d.monarch || '-'}`).join(', ')}`);
      }
      for (const s of samples) {
        console.log(`TOKENS diff ${s}`);
      }
      return `${files.length} files, ${differ}/${lines} lines differ`;
    });

    // ------------------------------------------------------------ runs in a folder with a space and Korean
    const proj = path.join(tmp, '폴더 구조');
    copyDir(path.join(LAY.coreExamples, '폴더구조'), proj);
    await check('open a folder whose path has a space and Korean', async () => {
      expect(await js(`ideTest.openFolder(${JSON.stringify(proj)})`), 'openFolder failed');
      expect(await js('ideTest.state.project') === path.join(proj, 'main.sf'), 'main.sf is not the project file');
    });

    await check('F5 runs the current file (game/battle.sf and its func main)', async () => {
      const file = path.join(proj, 'game', 'battle.sf');
      await js(`ideTest.openFile(${JSON.stringify(file)})`);
      await js("ideTest.run('file')");
      await runEnded();
      const got = await body();
      const want = cli(file, proj);
      expect(got === want, `panel ${JSON.stringify(got.slice(0, 200))} != CLI ${JSON.stringify(want.slice(0, 200))}`);
      expect(/■ 끝/.test(await js('ideTest.output()')), 'no "■ 끝"');
      return `${want.split('\n').length - 1} lines as the CLI`;
    });

    await check('the opened file shows on the screen, and the panel tabs switch', async () => {
      // what a user sees: nothing lies over the editor, and the editor draws the file's lines
      const file = path.join(proj, 'game', 'battle.sf');
      await js(`(() => {                                                    // so that the click opens it again
        const t = ideTest.state.tabs.find((t) => t.path === ${JSON.stringify(file)});
        if (t) ideTest.closeTab(t);
      })()`);
      const click = (p) => js(`(() => {
        const row = [...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(p)});
        if (row) row.click();
        return !!row;
      })()`);
      expect(await click(path.join(proj, 'game')), 'no tree row for game/');
      await sleep(300);
      expect(await click(file), 'no tree row for game/battle.sf');
      await sleep(300);
      expect(await js('ideTest.activePath()') === file, 'the click did not open game/battle.sf');
      const seen = await js(`(() => {
        const box = document.getElementById('editor').getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          width: box.width, height: box.height,
          onTop: top ? (top.closest('#editor') ? 'editor' : (top.id || top.className || top.tagName)) : null,
          welcome: getComputedStyle(document.getElementById('welcome')).display,
          lines: document.querySelector('#editor .view-lines') ? document.querySelector('#editor .view-lines').innerText : '',
        };
      })()`);
      expect(seen.width > 100 && seen.height > 100, `the editor is ${seen.width}x${seen.height}`);
      expect(seen.welcome === 'none', `the welcome screen is still shown (display ${seen.welcome})`);
      expect(seen.onTop === 'editor', `over the editor lies ${seen.onTop}`);
      const first = fs.readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.trim() !== '').trim();
      const drawn = seen.lines.replace(/ /g, ' ');
      expect(drawn.includes(first), `the editor does not draw ${JSON.stringify(first)}: ${JSON.stringify(drawn.slice(0, 120))}`);
      const shown = (id) => js(`getComputedStyle(document.getElementById('${id}')).display !== 'none'`);
      await js("ideTest.showPanel('problems')");
      expect(!(await shown('output-wrap')) && await shown('problems'), 'the problems tab does not replace the output');
      await js("ideTest.showPanel('output')");
      expect(await shown('output-wrap') && !(await shown('problems')), 'the output tab does not come back');
    });

    await check('the tree: the refresh button shows files made outside, the opened folders stay open', async () => {
      const rows = () => js("[...document.querySelectorAll('#tree .row')].filter((r) => r.offsetParent !== null).map((r) => r.dataset.path)");
      const game = path.join(proj, 'game');
      if (!(await rows()).includes(path.join(game, 'battle.sf'))) {             // open game/ as a user would
        await js(`[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(game)}).click()`);
        await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(path.join(game, 'battle.sf'))} && r.offsetParent !== null)`, 5000);
      }
      const made = [path.join(game, '새 모듈.sf'), path.join(proj, 'added.txt')];
      for (const f of made) {
        fs.writeFileSync(f, '-- made outside the IDE\n');
      }
      expect(!(await rows()).includes(made[0]), 'the new file shows before the refresh');
      try {
        await js("document.getElementById('btn-refresh-tree').click()");
        await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(made[0])} && r.offsetParent !== null)`, 5000);
        const after = await rows();
        expect(after.includes(made[1]), 'added.txt does not show after the refresh');
        expect(after.includes(path.join(game, 'battle.sf')), 'game/ closed on the refresh');
      } finally {
        for (const f of made) {
          fs.rmSync(f, { force: true });
        }
        await js("document.getElementById('btn-refresh-tree').click()");
        await until(`![...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(made[0])})`, 5000);
      }
    });

    await check('F6 runs the project (main.sf), Ctrl+F5 with the C runner gives the same', async () => {
      await js("ideTest.run('project')");
      await runEnded();
      const ast = await body();
      const want = cli(path.join(proj, 'main.sf'), proj);
      expect(ast === want, 'project run differs from the CLI');
      await js(`ideTest.openFile(${JSON.stringify(path.join(proj, 'main.sf'))})`);
      await js("ideTest.run('c')");
      await runEnded();
      const c = await body();
      expect(/\[C 실행기\]/.test(await js('ideTest.output()')), 'not run by the C runner');
      expect(c === want, `C output ${JSON.stringify(c.slice(0, 200))} differs`);
      expect(fs.existsSync(path.join(proj, 'build', 'main.sfc')), 'no build/main.sfc');
    });

    await check('an error in another module: saved first, marked, and the problem goes to its line', async () => {
      const file = path.join(proj, 'ui', 'report.sf');
      await js(`ideTest.openFile(${JSON.stringify(file)})`);
      const lines = await js('ideTest.editor().getModel().getLineCount()');
      await js(`ideTest.editor().executeEdits('test', [{ range: new monaco.Range(${lines}, 1, ${lines}, 1), text: '\\nlet broken = nope + 1\\n' }])`);
      expect(await js(`ideTest.dirty(${JSON.stringify(file)})`), 'the edit did not make the tab dirty');
      await js("ideTest.run('project')");
      await runEnded();
      expect(!(await js(`ideTest.dirty(${JSON.stringify(file)})`)), 'the file was not saved before the run');
      expect(fs.readFileSync(file, 'utf8').includes('let broken = nope + 1'), 'the file on disk lacks the edit');
      const problems = await js('ideTest.state.problems');
      const p = problems.find((x) => x.file === file);
      expect(p, `no problem in ui/report.sf: ${JSON.stringify(problems)}`);
      expect(p.line === lines, `the problem is on line ${p.line + 1}, not ${lines + 1}`);
      expect((await js(`ideTest.markers(${JSON.stringify(file)})`)).length >= 1, 'no marker in the editor');
      await js(`ideTest.openFile(${JSON.stringify(path.join(proj, 'main.sf'))})`);
      await js(`ideTest.goToProblem(${problems.indexOf(problems.find((x) => x.file === file))})`);
      expect(await js('ideTest.activePath()') === file, 'the problem did not open ui/report.sf');
      expect(await js('ideTest.editor().getPosition().lineNumber') === lines + 1, 'the cursor is not on the line');
      await js("ideTest.editor().trigger('test', 'undo')");
      await js('ideTest.saveAll()');
      return `line ${lines + 1}: ${p.message}`;
    });

    await check('input(): a line typed in the input box, then the end of input', async () => {
      const file = path.join(proj, 'ask.sf');
      fs.writeFileSync(file, "let a = input('이름? ')\nprint('안녕', a)\nprint('다음', input())\n");
      await js(`ideTest.openFile(${JSON.stringify(file)})`);
      await js("ideTest.run('file')");
      await until("/이름\\? /.test(ideTest.output())");
      await js("ideTest.typeInput('소피아')");
      await until("/안녕 소피아/.test(ideTest.output())");
      await js('window.sofia.eof()');
      await runEnded();
      const out = await js('ideTest.output()');
      expect(/다음 nil/.test(out), `no "다음 nil" in ${JSON.stringify(out)}`);
    });

    // ------------------------------------------------------------ a game: stop it, run again, the editor stays
    await check('pixel: Shift+F5 ends the game, F5 again while it runs ends the old one first', async () => {
      const game = path.join(tmp, '게임 36');
      copyDir(path.join(LAY.pixelExamples, '36-touch-lab'), game);
      process.env.SOFIA_IDE_HOST_ARGS = JSON.stringify(['--headless', '--frames', '100000000']);
      try {
        await js(`ideTest.openFolder(${JSON.stringify(game)})`);
        await js(`ideTest.openFile(${JSON.stringify(path.join(game, 'main.sf'))})`);
        await js("ideTest.run('file')");
        let first = [];
        for (let i = 0; i < 80 && first.length === 0; i++) {
          await sleep(250);
          first = pixelPids(game);
        }
        expect(first.length === 1, `pixel.exe did not start; the panel: ${JSON.stringify(await js('ideTest.output()'))}`);
        expect(await js('ideTest.state.run && ideTest.state.run.runner') === 'pixel', 'not run on the pixel host');
        await js("ideTest.run('file')");                       // F5 again while it runs
        let second = [];
        for (let i = 0; i < 80; i++) {
          await sleep(250);
          second = pixelPids(game);
          if (second.length === 1 && second[0] !== first[0]) {
            break;
          }
        }
        expect(second.length === 1 && second[0] !== first[0], `old ${first} / now ${second}`);
        await js('ideTest.stop()');
        await sleep(300);
        expect(pixelPids(game).length === 0, 'pixel.exe is still running after Shift+F5');
        expect(/■ 멈춤\n$/.test(await js('ideTest.output()')), 'no "■ 멈춤"');
        expect(await js('ideTest.editor().getModel().getLineCount()') > 1, 'the editor is gone');
        return `pixel.exe ${first[0]} then ${second[0]}, both ended`;
      } finally {
        delete process.env.SOFIA_IDE_HOST_ARGS;
        for (const pid of pixelPids(game)) {
          try {
            process.kill(pid);
          } catch (e) {
            // (gone)
          }
        }
      }
    });

    // ------------------------------------------------------------ Korean input (composition events)
    const dbg = wc.debugger;
    dbg.attach('1.3');
    const cdp = (m, p) => dbg.sendCommand(m, p || {});
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    // one syllable after another, as the IME shows them, then the committed word
    // A person types a key about every 100 ms; the editor colours a new line in the meantime, and it
    // closes a bracket only on a coloured line. Without the pause a '(' typed 1 ms after Enter stays open.
    const HUMAN = 60;
    const compose = async (steps) => {
      for (const s of steps) {
        await cdp('Input.imeSetComposition', { text: s, selectionStart: s.length, selectionEnd: s.length });
        await sleep(HUMAN);
      }
    };
    const commit = async (text) => {
      await cdp('Input.insertText', { text });
      await sleep(HUMAN);
    };
    const trace = async (what) => {
      if (process.env.SOFIA_SELFTEST_TRACE) {
        console.log(`TRACE ${what}: ${JSON.stringify(await js('ideTest.editor().getModel().getValue()'))} composing=${await js('ideTest.composing()')}`);
      }
    };
    const key = async (code, key, keyCode, modifiers = 0, text) => {
      await cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', code, key, windowsVirtualKeyCode: keyCode, modifiers, text });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode: keyCode, modifiers });
      await sleep(HUMAN);
    };
    const imeFile = path.join(proj, 'ime.sf');
    fs.writeFileSync(imeFile, '');
    const text = () => js('ideTest.editor().getModel().getValue()');
    const JAMO = /[ㄱ-ㆎ]/;

    const fresh = async () => {                             // empty the file as a user would
      await js('ideTest.editor().focus()');
      await key('KeyA', 'a', 65, 2);
      await key('Delete', 'Delete', 46);
      expect(await text() === '', `not empty: ${JSON.stringify(await text())}`);
    };
    const lf = async () => (await text()).replace(/\r\n/g, '\n');
    await js(`ideTest.openFile(${JSON.stringify(imeFile)})`);
    if (process.env.SOFIA_SELFTEST_TRACE) {
      console.log('TRACE rAF gaps ' + await js(`new Promise((r) => {
        const t = [];
        const f = (now) => { t.push(now); if (t.length < 30) requestAnimationFrame(f); else r(t.slice(1).map((x, i) => Math.round(x - t[i])).join(' ')); };
        requestAnimationFrame(f);
        setTimeout(() => r('only ' + t.length + ' frames in 5 s'), 5000);
      })`)
        + ', rAF ' + await js(`new Promise((r) => { requestAnimationFrame(() => r('fires')); setTimeout(() => r('does not fire in 1 s'), 1000); })`)
        + ', visibility ' + await js('document.visibilityState'));
    }

    await check('Korean: syllables composed in a comment and a string', async () => {
      await fresh();
      await commit('-- ');
      await compose(['ㅎ', '하', '한', '한ㄱ', '한그', '한글']);
      await commit('한글');
      await key('Enter', 'Enter', 13, 0, '\r');
      await commit('print');
      await key('Digit9', '(', 57, 8, '(');
      await trace('after (');
      await key('Quote', "'", 222, 0, "'");
      await trace("after '");
      await compose(['ㅇ', '아', '안', '안ㄴ', '안녀', '안녕']);
      await trace('composing');
      await commit('안녕');
      await trace('committed');
      const t = await lf();
      expect(t === "-- 한글\nprint('안녕')", `text is ${JSON.stringify(t)}`);
      expect(!JAMO.test(t), 'a lone jamo is left');
      return JSON.stringify(t);
    });

    await check('Korean: Ctrl+S while a syllable is being composed', async () => {
      await fresh();
      await commit('let a = 1 -- ');
      await compose(['ㅈ', '저']);
      await trace('composing');
      await key('KeyS', 's', 83, 2);                          // Ctrl+S while '저' is shown
      await trace('after Ctrl+S');
      const during = await lf();
      await sleep(300);
      if (await js(`ideTest.dirty(${JSON.stringify(imeFile)})`)) {
        await commit('저');                                   // the composition was still open: end it
        await trace('committed');
      }
      await until(`!ideTest.dirty(${JSON.stringify(imeFile)})`, 5000);
      const disk = fs.readFileSync(imeFile, 'utf8').replace(/\r\n/g, '\n');
      expect(disk === 'let a = 1 -- 저', `on disk ${JSON.stringify(disk)} (in the editor at Ctrl+S: ${JSON.stringify(during)})`);
      expect(disk === await lf(), 'the editor and the file differ');
    });

    await check('Korean: Enter after a composed comment indents the next line', async () => {
      await fresh();
      await commit('if ok then -- ');
      await compose(['ㅈ', '조', '조ㄱ', '조거', '조건']);
      await commit('조건');
      await key('Enter', 'Enter', 13, 0, '\r');
      const t = await lf();
      expect(t === 'if ok then -- 조건\n    ', `text is ${JSON.stringify(t)}`);
    });

    await check('Korean: a bracket after a composed word closes', async () => {
      await fresh();
      await compose(['ㄱ', '가', '값']);
      await commit('값');
      await key('Digit9', '(', 57, 8, '(');
      const t = await lf();
      expect(t === '값()', `text is ${JSON.stringify(t)}`);
    });

    await check('Korean: undo takes the composed word whole', async () => {
      await fresh();
      await commit('let name = ');
      await key('Quote', "'", 222, 0, "'");
      await compose(['ㅂ', '바', '박']);
      await commit('박');
      await js("ideTest.editor().trigger('test', 'undo')");
      const t = await lf();
      expect(!t.includes('박') && !JAMO.test(t), `after undo: ${JSON.stringify(t)}`);
      return JSON.stringify(t);
    });
    await check('Korean: Tab after a composed syllable', async () => {
      await fresh();
      await compose(['ㄱ', '가']);
      await commit('가');
      await key('Tab', 'Tab', 9);
      await commit('x');
      const t = await lf();
      expect(/^가 +x$/.test(t) && !JAMO.test(t), `text is ${JSON.stringify(t)}`);
      return JSON.stringify(t);
    });

    await check('Korean: paste Korean text, undo takes the paste whole', async () => {
      // a paste event as the browser gives it after Ctrl+V, made in the page: the user's clipboard is not touched
      await fresh();
      await commit('let a = 1');
      await key('Enter', 'Enter', 13, 0, '\r');
      const pasted = "-- 붙여넣은 한글 주석\nprint('가나다')";
      await js(`(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', ${JSON.stringify(pasted)});
        document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      })()`);
      await sleep(200);
      let t = await lf();
      expect(t === 'let a = 1\n' + pasted, `after paste: ${JSON.stringify(t)}`);
      await js("ideTest.editor().trigger('test', 'undo')");
      t = await lf();
      expect(t === 'let a = 1\n', `after undo: ${JSON.stringify(t)}`);
    });
    await check('layout: drag the borders of the tree and the panel, double-click, limits', async () => {
      // the mouse as the user moves it (DevTools Protocol), on the borders where the page shows them
      const mouse = async (type, x, y, clickCount = 1) => {
        await cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !dragging ? 'none' : 'left',
          buttons: type === 'mousePressed' || (type === 'mouseMoved' && dragging) ? 1 : 0, clickCount });
      };
      let dragging = false;
      const layoutNow = async () => {                         // in whole CSS pixels (display scaling makes fractions)
        const v = await js('ideTest.layout()');
        return { sidebar: Math.round(v.sidebar), panel: Math.round(v.panel), editor: v.editor };
      };
      const centre = async (id) => js(`(() => { const r = document.getElementById('${id}').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const drag = async (id, dx, dy) => {
        const c = await centre(id);
        await mouse('mouseMoved', c.x, c.y);
        await mouse('mousePressed', c.x, c.y);
        dragging = true;
        for (let i = 1; i <= 5; i++) {
          await mouse('mouseMoved', c.x + (dx * i) / 5, c.y + (dy * i) / 5);
          await sleep(20);
        }
        dragging = false;
        await mouse('mouseReleased', c.x + dx, c.y + dy);
        await sleep(150);                                    // (Monaco follows on its next frame)
        return layoutNow();
      };
      const doubleClick = async (id) => {
        const c = await centre(id);
        await mouse('mousePressed', c.x, c.y, 1);
        await mouse('mouseReleased', c.x, c.y, 1);
        await mouse('mousePressed', c.x, c.y, 2);
        await mouse('mouseReleased', c.x, c.y, 2);
        await sleep(150);
        return layoutNow();
      };
      const before = await layoutNow();

      let l = await drag('split-side', 100, 0);
      expect(l.sidebar === 340, `the tree is ${l.sidebar} wide after dragging 100 to the right`);
      expect(Math.abs((before.editor.width - l.editor.width) - 100) <= 1, `the editor went from ${before.editor.width} to ${l.editor.width}`);
      l = await drag('split-panel', 0, -80);
      expect(l.panel === 310, `the panel is ${l.panel} high after dragging 80 up`);
      expect(Math.abs((before.editor.height - l.editor.height) - 80) <= 1, `the editor went from ${before.editor.height} to ${l.editor.height} high`);

      l = await doubleClick('split-side');
      expect(l.sidebar === 240, `a double click leaves the tree ${l.sidebar} wide`);
      l = await doubleClick('split-panel');
      expect(l.panel === 230, `a double click leaves the panel ${l.panel} high`);

      l = await drag('split-side', 5000, 0);                  // beyond the window: the editor keeps its room
      expect(l.editor.width >= 200, `the editor is ${l.editor.width} wide after dragging the tree far right`);
      l = await drag('split-panel', 0, -5000);
      expect(l.editor.height >= 100, `the editor is ${l.editor.height} high after dragging the panel far up`);
      l = await drag('split-side', -5000, 0);
      expect(l.sidebar === 120, `the tree is ${l.sidebar} wide after dragging far left`);
      // the AI panel's border: it grows to the left, a double click gives 380, far left keeps the editor
      const aiW = async () => Math.round((await js('ideTest.ai()')).width);
      const ai0 = await aiW();
      // the AI panel runs the full height (toolbar → status bar); the bottom panel only sits under the tree and the editor
      const geo = await js(`(() => { const r = (id) => document.getElementById(id).getBoundingClientRect();
        const a = r('ai-panel'), t = r('toolbar'), s = r('status'), p = r('panel');
        return { aTop: a.top, aBottom: a.bottom, tBottom: t.bottom, sTop: s.top, aLeft: a.left, pRight: p.right, pBottom: p.bottom }; })()`);
      expect(Math.abs(geo.aTop - geo.tBottom) <= 1 && Math.abs(geo.aBottom - geo.sTop) <= 1,
        `the AI panel runs ${geo.aTop}..${geo.aBottom}, the toolbar ends at ${geo.tBottom} and the status bar starts at ${geo.sTop}`);
      expect(geo.pRight <= geo.aLeft + 1 && Math.abs(geo.pBottom - geo.sTop) <= 1,
        `the bottom panel ends at x ${geo.pRight} (AI panel starts at ${geo.aLeft}) and y ${geo.pBottom}`);
      l = await drag('split-ai', -100, 0);
      expect(await aiW() === ai0 + 100, `the AI panel went from ${ai0} to ${await aiW()}`);
      l = await doubleClick('split-ai');
      expect(await aiW() === 380, `a double click leaves the AI panel ${await aiW()} wide`);
      l = await drag('split-ai', -5000, 0);
      expect(l.editor.width >= 200, `the editor is ${l.editor.width} wide after dragging the AI border far left`);
      await doubleClick('split-ai');

      const size = win.getContentSize();                      // a smaller window: the limits again (the editor's room is 600 wide
      const bar = await js("document.getElementById('activitybar').offsetWidth");   // besides the activity bar at the far left)
      await js("ideTest.setLayout({ sidebar: 240, panel: 230 })");
      win.setContentSize(600 + bar, 420);
      await sleep(300);
      try {
        l = await layoutNow();
        expect(l.editor.width >= 200 && l.editor.height >= 100, `in a ${600 + bar}x420 window the editor is ${l.editor.width}x${l.editor.height}`);
      } finally {
        win.setContentSize(size[0], size[1]);                 // (the window is back for the checks after this one, whatever came out)
        await sleep(300);
      }
      l = await layoutNow();
      expect(l.sidebar === 240 && l.panel === 230, `back in the big window ${l.sidebar}, ${l.panel}`);
      return `tree ${before.sidebar}→340, panel ${before.panel}→310`;
    });

    await check('pixel completion: px. and an object\'s dot, parameter hints, hover', async () => {
      await until('!!ideTest.state.pixelApi', 15000).catch(() => {});
      expect(await js('!!ideTest.state.pixelApi'), `no pixel API: ${await js('ideTest.state.pixelApiError')}`);
      const file = path.join(tmp, 'pixel 완성.sf');
      fs.writeFileSync(file, 'import pixel as px\nlet r = px.Rect(4, 4)\n\n');
      await js(`ideTest.openFile(${JSON.stringify(file)})`);
      await until(`ideTest.activePath() === ${JSON.stringify(file)}`, 5000);
      const rows = () => js(`[...document.querySelectorAll('#editor .suggest-widget.visible .monaco-list-row')]
        .map((r) => r.getAttribute('aria-label') || r.textContent)`);
      const type = (text) => js(`(() => { const e = ideTest.editor(); e.focus(); e.trigger('keyboard', 'type', { text: ${JSON.stringify(text)} }); return true; })()`);
      await js('(() => { const e = ideTest.editor(); e.setPosition({ lineNumber: 3, column: 1 }); e.focus(); return true; })()');
      await type('px.');
      await until(`document.querySelectorAll('#editor .suggest-widget.visible .monaco-list-row').length > 0`, 5000);
      let r = await rows();
      expect(r.some((x) => /^Circle/.test(x)) && r.some((x) => /^down/.test(x)), `after px.: ${r.slice(0, 8).join(' / ')}`);
      await type('Te');
      await sleep(300);
      r = await rows();
      expect(/^Text/.test(r[0]), `after px.Te: ${r.join(' / ')}`);
      await js("ideTest.editor().trigger('test', 'hideSuggestWidget')");
      await js("ideTest.editor().executeEdits('test', [{ range: new monaco.Range(3, 1, 3, 100), text: '' }])");
      await js('ideTest.editor().setPosition({ lineNumber: 3, column: 1 })');
      await type('r.setX');
      await until(`document.querySelectorAll('#editor .suggest-widget.visible .monaco-list-row').length > 0`, 5000);
      r = await rows();
      expect(/^setX/.test(r[0]) && r.some((x) => /^setXY/.test(x)), `after r.setX: ${r.join(' / ')}`);
      // take setXY: the brackets come with it, and the parameter hints open
      const k = r.findIndex((x) => /^setXY/.test(x));
      for (let i = 0; i < k; i++) {
        await js("ideTest.editor().trigger('test', 'selectNextSuggestion')");
      }
      await js("ideTest.editor().trigger('test', 'acceptSelectedSuggestion')");
      await sleep(200);
      expect(await js('ideTest.editor().getModel().getLineContent(3)') === 'r.setXY()', `line 3: ${await js('ideTest.editor().getModel().getLineContent(3)')}`);
      await until(`!!document.querySelector('#editor .parameter-hints-widget.visible')`, 5000);
      let hint = await js("document.querySelector('#editor .parameter-hints-widget .signature').textContent");
      expect(hint.includes('Rect.setXY(x: num, y: num)'), `the hint: ${hint}`);
      await type('1, ');
      await sleep(300);
      const active = await js("(document.querySelector('#editor .parameter-hints-widget .parameter.active') || {}).textContent");
      expect(active === 'y: num', `the second argument is not marked: ${active}`);
      await js("ideTest.editor().trigger('test', 'closeParameterHints')");
      // the hover over px.Circle in a new line
      await js("ideTest.editor().executeEdits('test', [{ range: new monaco.Range(3, 1, 3, 100), text: 'let c = px.Circle(3)' }])");
      await js("(() => { const e = ideTest.editor(); e.setPosition({ lineNumber: 3, column: 14 }); e.trigger('test', 'editor.action.showHover', {}); return true; })()");
      await until(`/px\\.Circle\\(r: int/.test((document.querySelector('#editor .monaco-hover:not(.hidden)') || {}).textContent || '')`, 5000);
      hint = await js("document.querySelector('#editor .monaco-hover:not(.hidden)').textContent");
      // the standard library: math., a string's `:`, a basic function's hints
      await js("ideTest.editor().trigger('test', 'editor.action.hideHover', {})");
      await js("ideTest.editor().executeEdits('test', [{ range: new monaco.Range(3, 1, 4, 100), text: \"let s = 'a,b'\\n\" }])");
      await js('ideTest.editor().setPosition({ lineNumber: 4, column: 1 })');
      await type('math.cl');
      await until(`document.querySelectorAll('#editor .suggest-widget.visible .monaco-list-row').length > 0`, 5000);
      let std = await rows();
      expect(/^clamp/.test(std[0]), `after math.cl: ${std.join(' / ')}`);
      await js("ideTest.editor().trigger('test', 'hideSuggestWidget')");
      await js("ideTest.editor().executeEdits('test', [{ range: new monaco.Range(4, 1, 4, 100), text: '' }])");
      await js('ideTest.editor().setPosition({ lineNumber: 4, column: 1 })');
      await type('s:sp');
      await until(`document.querySelectorAll('#editor .suggest-widget.visible .monaco-list-row').length > 0`, 5000);
      std = await rows();
      expect(/^split/.test(std[0]) && !std.some((x) => /^push/.test(x)), `after s:sp: ${std.join(' / ')}`);
      await js("ideTest.editor().trigger('test', 'acceptSelectedSuggestion')");
      await until(`!!document.querySelector('#editor .parameter-hints-widget.visible')`, 5000);
      const stdHint = await js("document.querySelector('#editor .parameter-hints-widget .signature').textContent");
      expect(stdHint.includes('s:split(sep)') && stdHint.includes('리스트'), `the hint of s:split: ${stdHint}`);
      await js("ideTest.editor().trigger('test', 'closeParameterHints')");
      await js('ideTest.saveAll()');                             // (a file of the test's own folder)
      await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(file)}); if (t) { ideTest.closeTab(t); } return true; })()`).catch(() => {});
      return `${r.length} after r.setX, hover: ${hint.replace(/\s+/g, ' ').slice(0, 34)}; ${stdHint}`;
    });

    await check('the minimap: a click goes there, the slider drags, the View menu turns it off and on', async () => {
      const long = path.join(tmp, 'minimap 긴 파일.sf');
      fs.writeFileSync(long, Array.from({ length: 400 }, (_, i) => `let v${i} = ${i}   -- 줄 ${i + 1}`).join('\n') + '\n');
      await js(`ideTest.openFile(${JSON.stringify(long)})`);
      await until(`ideTest.activePath() === ${JSON.stringify(long)}`, 5000);
      await sleep(300);
      let m = await js('ideTest.minimap()');
      expect(m.state && m.editor && m.shown, `the minimap is not shown: ${JSON.stringify(m)}`);
      const top = () => js('ideTest.editor().getScrollTop()');
      const rect = (sel) => js(`(() => { const r = document.querySelector('#editor ${sel}').getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
      const press = async (type, x, y, held) => cdp('Input.dispatchMouseEvent', { type, x, y,
        button: type === 'mouseMoved' && !held ? 'none' : 'left', buttons: held ? 1 : 0, clickCount: 1 });
      await js('ideTest.editor().setScrollTop(0)');
      const box = await rect('.minimap');
      const x = box.left + box.width / 2;
      const y = box.top + box.height * 0.8;
      await press('mouseMoved', x, y, false);
      await press('mousePressed', x, y, true);
      await press('mouseReleased', x, y, false);
      await sleep(400);                                         // (Monaco scrolls there smoothly)
      const clicked = await top();
      expect(clicked > 1000, `a click low in the minimap scrolled only to ${clicked}`);
      const slider = await rect('.minimap-slider');
      const sx = slider.left + slider.width / 2;
      const sy = slider.top + slider.height / 2;
      await press('mouseMoved', sx, sy, false);
      await press('mousePressed', sx, sy, true);
      for (let i = 1; i <= 5; i++) {
        await press('mouseMoved', sx, sy - (box.height * 0.5 * i) / 5, true);
        await sleep(20);
      }
      await press('mouseReleased', sx, sy - box.height * 0.5, false);
      await sleep(200);
      const dragged = await top();
      expect(dragged < clicked - 500, `dragging the slider up moved from ${clicked} only to ${dragged}`);
      const wide = await js('ideTest.editor().getLayoutInfo().contentWidth');
      await js("ideTest.openMenu('view')");
      expect(await js("!!document.querySelector('#menu-dropdown [data-menu-item=\"view.minimap\"]')"), 'no minimap item in the View menu');
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"view.minimap\"]').click()");
      await sleep(200);
      m = await js('ideTest.minimap()');
      expect(!m.state && !m.editor && !m.shown, `the menu did not turn it off: ${JSON.stringify(m)}`);
      expect(await js('ideTest.editor().getLayoutInfo().contentWidth') > wide, 'the code did not get the room back');
      await js('ideTest.setMinimap(true)');
      await sleep(200);
      expect((await js('ideTest.minimap()')).shown, 'it did not come back');
      await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(long)}); return t ? ideTest.closeTab(t) : null; })()`);
      return `click → ${Math.round(clicked)}, drag → ${Math.round(dragged)}, off and on`;
    });

    await check('Markdown: 편집 ↔ 보기 by Ctrl+Shift+V and the bar, the place kept, a double click edits its line, links, cleaned', async () => {
      const dir = path.join(tmp, 'md 시험');
      fs.mkdirSync(dir, { recursive: true });
      const filler = Array.from({ length: 120 }, (_, i) => `문단 ${i + 1}의 글.\n`).join('\n');
      const aText = '# 제목 하나\n\n첫 문단. [b의 둘째 절](b.md#둘째-절) · [위로](#제목-하나)\n\n'
        + '```sofia\nlet x = 1   -- 주석\n```\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |\n\n![점](pic.png)\n\n'
        + '<img src="nothing.png" onerror="window.__mdxss = 1">\n\n<script>window.__mdxss = 2</script>\n\n## 긴 부분\n\n' + filler;
      const a = path.join(dir, 'a.md');
      const b = path.join(dir, 'b.md');
      fs.writeFileSync(a, aText);
      fs.writeFileSync(b, '# B\n\n' + Array.from({ length: 60 }, (_, i) => `채움 ${i + 1}.\n`).join('\n') + '\n## 둘째 절\n\n여기.\n\n'
        + Array.from({ length: 60 }, (_, i) => `뒤 ${i + 1}.\n`).join('\n'));
      fs.writeFileSync(path.join(dir, 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
      const mode = () => js(`({ bar: !document.getElementById('md-bar').hidden, view: !document.getElementById('md-view').hidden,
        editor: !document.getElementById('editor').hidden, editOn: document.getElementById('btn-md-edit').classList.contains('on'),
        viewOn: document.getElementById('btn-md-view').classList.contains('on') })`);
      await js(`ideTest.openFile(${JSON.stringify(a)})`);
      await until(`ideTest.activePath() === ${JSON.stringify(a)}`, 5000);
      let m = await mode();
      expect(m.bar && !m.view && m.editor && m.editOn, `opened: ${JSON.stringify(m)}`);
      // 편집 → 보기 with the keys, at the line the editor shows at its top
      await js('ideTest.editor().setScrollTop(ideTest.editor().getTopForLineNumber(150))');
      await js('ideTest.editor().focus()');
      await sleep(100);
      await key('KeyV', 'V', 86, 2 | 8);
      await until("!document.getElementById('md-view').hidden", 3000);
      m = await mode();
      expect(m.view && !m.editor && m.viewOn && !m.editOn, `Ctrl+Shift+V: ${JSON.stringify(m)}`);
      const top = await js('ideTest.mdTopLine()');
      expect(top >= 146 && top <= 152, `the view's top line ${top} (editor at 150)`);
      await until("document.querySelector('#md-body img[data-src]') && document.querySelector('#md-body img[data-src]').src.startsWith('data:')", 3000);
      await until("!!document.querySelector('#md-body pre code span[class^=mtk]')", 3000);
      const v = await js(`({ h1: !!document.getElementById('md-제목-하나'), table: !!document.querySelector('#md-body table td'),
        script: !!document.querySelector('#md-body script'), xss: window.__mdxss || 0,
        onerror: !!document.querySelector('#md-body [onerror]') })`);
      expect(v.h1 && v.table && !v.script && !v.xss && !v.onerror, `the view: ${JSON.stringify(v)}`);
      // a double click on a paragraph: 편집 with the cursor on its first line
      const target = await js(`(() => { const b = [...document.querySelectorAll('#md-body .md-block')].find((x) => x.textContent.includes('문단 80의'));
        b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect();
        return { line: Number(b.dataset.line), x: r.left + 30, y: r.top + r.height / 2 }; })()`);
      await sleep(100);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
      }
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 2 });
      }
      await until("!document.getElementById('editor').hidden", 3000);
      const pos = await js('ideTest.editor().getPosition().lineNumber');
      expect(pos === target.line && (await js(`ideTest.editor().getModel().getLineContent(${target.line})`)).includes('문단 80의'),
        `double click → line ${pos}, want ${target.line}`);
      // an edit not saved yet shows in 보기 (the bar's button)
      await js("ideTest.editor().executeEdits('시험', [{ range: new monaco.Range(1, 1, 1, 1), text: '새 줄 ZQX\\n\\n' }])");
      await js("document.getElementById('btn-md-view').click()");
      await until("document.getElementById('md-body').textContent.includes('새 줄 ZQX')", 3000);
      await js("document.getElementById('btn-md-edit').click()");
      await until("!document.getElementById('editor').hidden", 3000);
      await js('ideTest.editor().trigger("t", "undo", null)');
      expect(!(await js(`ideTest.dirty(${JSON.stringify(a)})`)), 'still changed after undo');
      // a link to another .md and its heading: opens in 보기 there
      await js("document.getElementById('btn-md-view').click()");
      await js("document.querySelector('#md-body a[href^=\"b.md\"]').click()");
      await until(`ideTest.activePath() === ${JSON.stringify(b)}`, 5000);
      m = await mode();
      const off = await js("document.getElementById('md-둘째-절').getBoundingClientRect().top - document.getElementById('md-view').getBoundingClientRect().top");
      expect(m.view && Math.abs(off) < 40, `b.md: ${JSON.stringify(m)}, heading ${off}px from the top`);
      // back to a: still in 보기; another file has no bar
      await js(`ideTest.openFile(${JSON.stringify(a)})`);
      m = await mode();
      expect(m.view && m.bar, `back to a: ${JSON.stringify(m)}`);
      await js(`ideTest.openFile(${JSON.stringify(path.join(proj, 'main.sf'))})`);
      m = await mode();
      expect(!m.bar && !m.view && m.editor, `a .sf file: ${JSON.stringify(m)}`);
      for (const f of [a, b]) {
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(f)}); return t ? ideTest.closeTab(t) : null; })()`);
      }
      await js('ideTest.state.mdLast = false');
      return `top line ${top}, double click → ${pos}, link → b.md#둘째-절`;
    });
    dbg.detach();

    await check('Ctrl+wheel over the editor: the font size', async () => {
      await js(`ideTest.openFile(${JSON.stringify(path.join(proj, 'main.sf'))})`);
      await until(`ideTest.activePath() === ${JSON.stringify(path.join(proj, 'main.sf'))}`, 5000);
      const wheel = (dy, ctrl) => js(`(() => { const t = document.querySelector('#editor .view-lines');
        t.dispatchEvent(new WheelEvent('wheel', { deltaY: ${dy}, ctrlKey: ${ctrl}, bubbles: true, cancelable: true })); return true; })()`);
      const before = await js('ideTest.fontSize()');
      await wheel(-100, true);
      await wheel(-100, true);
      let now = await js('ideTest.fontSize()');
      expect(now.state === before.state + 2 && now.editor === now.state, `two notches up: ${JSON.stringify(before)} → ${JSON.stringify(now)}`);
      await wheel(-40, true);                    // a touchpad's small steps add up
      expect((await js('ideTest.fontSize()')).state === before.state + 2, 'a part of a notch changed the size');
      await wheel(-60, true);
      expect((await js('ideTest.fontSize()')).state === before.state + 3, 'two parts of a notch did not make one');
      await wheel(300, true);
      now = await js('ideTest.fontSize()');
      expect(now.state === before.state, `three notches down: ${now.state}`);
      expect((await js("document.getElementById('status-right').textContent")).includes(`글자 ${now.state}`), 'the status bar does not show the size');
      for (let i = 0; i < 60; i++) {
        await wheel(100, true);
      }
      expect((await js('ideTest.fontSize()')).state === 8, 'the smallest size is not 8');
      await js('ideTest.setFontSize(14)');
      return `${before.state} → +2 → ${before.state}, smallest 8`;
    });

    await check('menubar and toolbar: separate bars, dropdowns, toggles, new file', async () => {
      const bars = await js(`(() => {
        const m = document.getElementById('menubar').getBoundingClientRect();
        const t = document.getElementById('toolbar').getBoundingClientRect();
        const triggers = [...document.querySelectorAll('#menubar .menu-trigger')].map((b) => b.textContent);
        const tbButtons = [...document.querySelectorAll('#toolbar button')].map((b) => b.id);
        return { m: { top: m.top, bottom: m.bottom, height: m.height }, t: { top: t.top, bottom: t.bottom, height: t.height }, triggers, tbButtons };
      })()`);
      expect(bars.m.height >= 20 && bars.t.height >= 24, `unexpected bar heights: menubar=${bars.m.height}, toolbar=${bars.t.height}`);
      expect(bars.m.bottom <= bars.t.top + 1, `menubar (${bars.m.bottom}) overlaps toolbar (${bars.t.top})`);
      expect(bars.triggers.join(',') === '파일,편집,실행,보기,도구,Lib,예제,도움말', `menus: ${bars.triggers.join(',')}`);
      expect(bars.tbButtons.includes('btn-new') && bars.tbButtons.includes('btn-run') && !['btn-folder', 'btn-save', 'btn-undo', 'btn-redo', 'btn-find'].some((id) => bars.tbButtons.includes(id)) && bars.tbButtons.includes('btn-new-dot') && !bars.tbButtons.includes('btn-dot-editor'), `toolbar buttons: ${bars.tbButtons.join(',')}`);

      // open '보기' menu via click, toggle sidebar & toolbar, close via Escape
      await js("document.querySelector('#menubar [data-menu=\"view\"]').click()");
      let ms = await js('ideTest.menuState()');
      expect(ms.openMenuId === 'view' && !ms.dropdownHidden, `view menu did not open: ${JSON.stringify(ms)}`);
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"view.sidebar\"]').click()");
      expect(await js("document.getElementById('sidebar').hidden"), 'sidebar did not hide via View menu');
      await js("document.getElementById('btn-toggle-sidebar').click()");
      expect(!(await js("document.getElementById('sidebar').hidden")), 'sidebar did not restore via toolbar');

      await js("document.querySelector('#menubar [data-menu=\"view\"]').click()");
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"view.toolbar\"]').click()");
      expect(await js("document.getElementById('toolbar').hidden"), 'toolbar did not hide via View menu');
      await js("ideTest.toggleToolbar()");
      expect(!(await js("document.getElementById('toolbar').hidden")), 'toolbar did not restore');

      await js("document.querySelector('#menubar [data-menu=\"file\"]').click()");
      await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))");
      ms = await js('ideTest.menuState()');
      expect(ms.openMenuId === null && ms.dropdownHidden, 'Escape did not close menu');

      // create a new file in the opened folder and ensure path escape is rejected
      await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
      const bad = await js("ideTest.createNewFile('../escape.sf')");
      expect(bad && bad.error, 'path escape was not blocked');
      const created = await js("ideTest.createNewFile('menu_created.sf')");
      expect(created && created.ok, `createNewFile failed: ${JSON.stringify(created)}`);
      expect(await js('ideTest.activePath()') === path.join(proj, 'menu_created.sf'), 'new file did not open');
      expect(fs.existsSync(path.join(proj, 'menu_created.sf')), 'new file missing on disk');

      // File menu top item is '새 프로젝트...', and creating a new project makes folder + main.sf and opens it
      await js("document.querySelector('#menubar [data-menu=\"file\"]').click()");
      const firstFileItem = await js("document.querySelector('#menu-dropdown .menu-item').dataset.menuItem");
      expect(firstFileItem === 'file.newProject', `first file menu item is ${firstFileItem}, not file.newProject`);
      await js('ideTest.closeMenu()');
      const badProj = await js(`ideTest.createNewProject(${JSON.stringify(tmp)}, '../bad')`);
      expect(badProj && badProj.error, 'invalid project name was not rejected');
      const newProj = await js(`ideTest.createNewProject(${JSON.stringify(tmp)}, '새 프로젝트 시험', 'console')`);
      expect(newProj && newProj.ok, `createNewProject failed: ${JSON.stringify(newProj)}`);
      const dupProj = await js(`ideTest.createNewProject(${JSON.stringify(tmp)}, '새 프로젝트 시험', 'console')`);
      expect(dupProj && dupProj.error, 'duplicate project folder was not rejected');
      const newProjDir = path.join(tmp, '새 프로젝트 시험');
      const newProjMain = path.join(newProjDir, 'main.sf');
      expect(await js('ideTest.state.folder') === newProjDir, 'new project folder did not open');
      expect(await js('ideTest.activePath()') === newProjMain, 'new project main.sf did not open');
      expect(fs.existsSync(newProjMain), 'new project main.sf missing on disk');
      await js("ideTest.run('file')");
      await runEnded();
      expect(/안녕, Sofia!/.test(await js('ideTest.output()')), 'new project main.sf did not run cleanly');

      // 예제 (a main menu between 도구 and 도움말; no longer in File) -> sofia -> 01-hello-vars opens folder and its main.sf
      const tops = await js("[...document.querySelectorAll('#menubar [data-menu]')].map((b) => b.dataset.menu)");
      expect(tops.join(',') === 'file,edit,run,view,tools,lib,examples,help', `main menus: ${tops.join(',')}`);
      await js("document.querySelector('#menubar [data-menu=\"file\"]').click()");
      const fileItems = await js("[...document.querySelectorAll('#menu-dropdown .menu-item')].map((b) => b.dataset.menuItem)");
      expect(!fileItems.some((id) => /examples/.test(id)), `File still has 예제: ${fileItems.join(',')}`);
      await js("document.querySelector('#menubar [data-menu=\"examples\"]').click()");
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"examples.sofia\"]').click()");
      const sofiaItems = await js("[...document.querySelectorAll('#menu-submenus [data-depth=\"1\"] .menu-item')].map((b) => b.dataset.menuItem)");
      expect(sofiaItems.includes('example.sofia.01-hello-vars') && sofiaItems.includes('example.sofia.05-classes'), `sofia examples missing: ${sofiaItems.join(',')}`);
      await js("document.querySelector('#menu-submenus [data-menu-item=\"example.sofia.01-hello-vars\"]').click()");
      await until("ideTest.activePath() && ideTest.activePath().endsWith('01-hello-vars\\\\main.sf')", 5000);
      expect(await js('ideTest.state.folder') === path.join(LAY.sofiaEx, '01-hello-vars'), 'sofia example folder did not open');

      // 예제 -> pixel is grouped by topic (pixel-ex/categories.json): each example in exactly one group, then
      // 전체 with all of them; the group holding 01-hello -> 01-hello opens folder and its main.sf
      await js("document.querySelector('#menubar [data-menu=\"examples\"]').click()");
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"examples.pixel\"]').click()");
      const pixelGroups = await js("[...document.querySelectorAll('#menu-submenus [data-depth=\"1\"] .menu-item')].map((b) => b.dataset.menuItem)");
      expect(pixelGroups.length >= 6 && pixelGroups.includes('examples.pixel.all') && pixelGroups.every((id) => /^examples\.pixel\.(group\.\d+|all)$/.test(id)),
        `pixel example groups: ${pixelGroups.join(',')}`);
      const grouping = await js(`(() => {
        const ex = ideTest.state.examples;
        const names = ex.groups.pixel.flatMap((g) => g.items.map((e) => e.name));
        const all = ex.pixel.map((e) => e.name);
        return { dup: names.filter((n, i) => names.indexOf(n) !== i), missing: all.filter((n) => !names.includes(n)),
          count: all.length, hello: ex.groups.pixel.findIndex((g) => g.items.some((e) => e.name === '01-hello')) };
      })()`);
      expect(grouping.dup.length === 0 && grouping.missing.length === 0 && grouping.count >= 20 && grouping.hello >= 0,
        `pixel grouping: ${JSON.stringify(grouping)}`);
      await js("document.querySelector('#menu-submenus [data-menu-item=\"examples.pixel.all\"]').click()");
      const allItems = await js("[...document.querySelectorAll('#menu-submenus [data-depth=\"2\"] .menu-item')].map((b) => b.dataset.menuItem)");
      expect(allItems.length === grouping.count && allItems[0] === 'example.pixel.01-hello', `pixel 전체: ${allItems.length} first=${allItems[0]}`);
      await js(`document.querySelector('#menu-submenus [data-menu-item="examples.pixel.group.${grouping.hello}"]').click()`);
      const helloDetail = await js("(document.querySelector('#menu-submenus [data-depth=\"2\"] [data-menu-item=\"example.pixel.01-hello\"] .menu-detail') || {}).textContent || ''");
      expect(helloDetail.length > 0, 'pixel 01-hello has no title in its group');
      await js("document.querySelector('#menu-submenus [data-depth=\"2\"] [data-menu-item=\"example.pixel.01-hello\"]').click()");
      await until("ideTest.activePath() && ideTest.activePath().endsWith('01-hello\\\\main.sf')", 5000);
      expect(await js('ideTest.state.folder') === path.join(LAY.pixelExamples, '01-hello'), 'pixel example folder did not open');

      // Tools menu: the three "new" items of the editors in the IDE (the old dot editor, a separate window, is gone)
      await js("document.querySelector('#menubar [data-menu=\"tools\"]').click()");
      const toolItems = await js("[...document.querySelectorAll('#menu-dropdown .menu-item')].map((b) => b.dataset.menuItem)");
      expect(toolItems.join(',') === 'tools.newDot,tools.newShape,tools.newAni', `tool items: ${toolItems.join(',')}`);
      await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))");
      await js(`ideTest.openFolder(${JSON.stringify(newProjDir)})`);
      return `${bars.triggers.length} menus, ${bars.tbButtons.length} toolbar buttons, examples sofia=${sofiaItems.length} pixel=${grouping.count} in ${pixelGroups.length - 1} groups, tools menu ok`;
    });

    await check('File → 최근 폴더: the folders opened, one click opens, a gone one leaves, clear', async () => {
      const list = await js('ideTest.state.recentFolders');
      expect(list.length >= 2 && list[0] === await js('ideTest.state.folder'), `the list: ${JSON.stringify(list)}`);
      const other = list[1];
      await js("document.querySelector('#menubar [data-menu=\"file\"]').click()");
      await js("document.querySelector('#menu-dropdown [data-menu-item=\"file.recent\"]').click()");
      const items = await js(`[...document.querySelectorAll('#menu-submenus [data-depth="1"] .menu-item')]
        .map((b) => [b.dataset.menuItem, b.title, (b.querySelector('.menu-detail') || {}).textContent || ''])`);
      expect(items.length === list.length + 1 && items[1][1] === other && items[items.length - 1][0] === 'file.recent.clear',
        `the menu: ${JSON.stringify(items)}`);
      await js("document.querySelector('#menu-submenus [data-menu-item=\"file.recent.1\"]').click()");
      await until(`ideTest.state.folder === ${JSON.stringify(other)}`, 5000);
      await until(`ideTest.state.recentFolders[0] === ${JSON.stringify(other)}`, 5000);
      const gone = path.join(tmp, '없어진 폴더');
      fs.mkdirSync(gone);
      await js(`ideTest.openFolder(${JSON.stringify(gone)})`);
      await until(`ideTest.state.recentFolders[0] === ${JSON.stringify(gone)}`, 5000);
      await js(`ideTest.openFolder(${JSON.stringify(other)})`);
      fs.rmSync(gone, { recursive: true });
      expect(!(await js(`ideTest.openRecent(${JSON.stringify(gone)})`)), 'a gone folder opened');
      expect(!(await js('ideTest.state.recentFolders')).includes(gone), 'the gone folder stayed in the list');
      expect(await js('ideTest.state.folder') === other, 'the folder changed');
      const before = await js('ideTest.state.recentFolders');
      await js('ideTest.clearRecent()');
      expect((await js('ideTest.state.recentFolders')).length === 0, 'not cleared');
      for (const d of before.slice().reverse()) {                // (the next checks open folders as before)
        await js(`ideTest.openFolder(${JSON.stringify(d)})`);
      }
      return `${list.length} folders, opened ${path.basename(other)}`;
    });

    await check('Lib → pixel.ui: copied into the project\'s lib/ui (lib made), the tree shows it, asked before overwriting', async () => {
      const step = async (code) => { try { return await js(code); } catch (e) { throw new Error(`${code.slice(0, 90)}: ${e && e.message ? e.message : JSON.stringify(e)}`); } };
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, 'lib 시험');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'main.sf'), 'import pixel as px\n');
      await step(`ideTest.openFolder(${JSON.stringify(proj)})`);
      await until(`ideTest.state.folder === ${JSON.stringify(proj)}`, 5000);
      const tops = await step("[...document.querySelectorAll('#menubar [data-menu]')].map((b) => b.dataset.menu)");
      expect(tops.join(',') === 'file,edit,run,view,tools,lib,examples,help', `main menus: ${tops.join(',')}`);
      await step("document.querySelector('#menubar [data-menu=\"lib\"]').click()");
      await step("document.querySelector('#menu-dropdown [data-menu-item=\"lib.pixelUi\"]').click()");
      const uiMain = path.join(proj, 'lib', 'ui', 'main.sf');
      await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(path.join(proj, 'lib'))})`, 5000);
      expect(fs.existsSync(uiMain), 'lib/ui/main.sf was not copied');
      const src = LAY.pixelUiLib;
      const names = fs.readdirSync(src).filter((n) => n !== 'build' && !n.startsWith('.')).sort();
      expect(fs.readdirSync(path.join(proj, 'lib', 'ui')).sort().join(',') === names.join(','), 'not the same files');
      expect(/lib[\\/]ui에 복사했습니다/.test(await js('ideTest.output()')), 'no note in the output');
      // a second time: asked; 덮어쓰기 puts the file back and keeps a file of the user's
      fs.writeFileSync(uiMain, '-- changed\n');
      fs.writeFileSync(path.join(proj, 'lib', 'ui', 'mine.sf'), '-- mine\n');
      await step("document.querySelector('#menubar [data-menu=\"lib\"]').click()");
      await step("document.querySelector('#menu-dropdown [data-menu-item=\"lib.pixelUi\"]').click()");
      await until("!document.getElementById('modal-backdrop').hidden", 5000);
      await step("[...document.querySelectorAll('#modal-actions button')].find((b) => b.textContent === '덮어쓰기').click()");
      await until(`ideTest.output().split('복사했습니다').length === 3`, 5000);
      expect(fs.readFileSync(uiMain, 'utf8') === fs.readFileSync(path.join(src, 'main.sf'), 'utf8'), 'not overwritten');
      expect(fs.existsSync(path.join(proj, 'lib', 'ui', 'mine.sf')), 'the user\'s file went');
      await step(`ideTest.openFolder(${JSON.stringify(back)})`);
      return `${names.length} files`;
    });

    await check('a PNG as a picture (zoom, 맞춤)', async () => {
      const name = 'selftestpng';
      const png = path.join(proj, `${name}.png`);
      const cleanup = [png];
      const R = '#c03030';
      fs.writeFileSync(png, encodePng([[R, R, R, R], [R, null, null, R], [R, null, null, R], [R, R, R, R]]));
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      try {
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await until(`!!${rowOf(png)}`, 5000);
        // (a click on a small PNG opens the dot editor tab, see the 도트 편집기 check; the picture tab is what 이미지로 보기 gives)
        await js(`ideTest.openFile(${JSON.stringify(png)}, { asImage: true })`);
        await until(`ideTest.activePath() === ${JSON.stringify(png)} && !ideTest.imageView().hidden`, 5000);
        let v = await js('ideTest.imageView()');
        expect(v.editorHidden, 'the editor still shows over the picture');
        expect(v.image && v.image.w === 4 && v.image.h === 4, `image size ${JSON.stringify(v.image)}`);
        expect(v.info.includes(`${name}.png`) && v.info.includes('4 × 4'), `info line: ${v.info}`);
        expect(v.width >= 4 * 8, `the 4×4 picture is drawn ${v.width} px wide (not zoomed to fit)`);
        await js("document.getElementById('btn-image-out').click()");
        const z = (await js('ideTest.imageView()')).zoom;
        expect(z !== v.zoom, `− did not zoom (${v.zoom} → ${z})`);
        await js("document.getElementById('btn-image-in').click()");
        expect((await js('ideTest.imageView()')).zoom === v.zoom, `+ did not zoom back to ${v.zoom}`);
        await js("document.getElementById('btn-image-fit').click()");
        expect((await js('ideTest.imageView()')).zoom === v.zoom, '맞춤 does not go back to the fitting zoom');

        const sf = path.join(proj, 'main.sf');
        await js(`${rowOf(sf)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(sf)}`, 5000);
        v = await js('ideTest.imageView()');
        expect(v.hidden && !v.editorHidden, 'the picture still shows on a text tab');

        return 'zoom in, out, fit; the picture stays under the text tab';
      } finally {
        for (const p of cleanup) {
          try { fs.rmSync(p, { force: true }); } catch (e) { /* ignore */ }
        }
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(png)}); return t ? ideTest.closeTab(t) : null; })()`).catch(() => {});
      }
    });

    await check('a sound file in the tree: a click opens the small player (no editor), seek / loop / switching tabs / a broken file / closing', async () => {
      const back = await js('ideTest.state.folder');
      const dir = path.join(tmp, '소리 시험');
      fs.mkdirSync(dir);
      // a 2 s, 8 kHz, 16 bit mono sine WAV
      const wav = (secs, hz) => {
        const rate = 8000;
        const n = Math.round(rate * secs);
        const b = Buffer.alloc(44 + n * 2);
        b.write('RIFF', 0);
        b.writeUInt32LE(36 + n * 2, 4);
        b.write('WAVEfmt ', 8);
        b.writeUInt32LE(16, 16);
        b.writeUInt16LE(1, 20);
        b.writeUInt16LE(1, 22);
        b.writeUInt32LE(rate, 24);
        b.writeUInt32LE(rate * 2, 28);
        b.writeUInt16LE(2, 32);
        b.writeUInt16LE(16, 34);
        b.write('data', 36);
        b.writeUInt32LE(n * 2, 40);
        for (let i = 0; i < n; i++) {
          b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + i * 2);
        }
        return b;
      };
      const tone = path.join(dir, 'tone.wav');
      const bad = path.join(dir, 'bad.wav');
      const main = path.join(dir, 'main.sf');
      fs.writeFileSync(tone, wav(2, 440));
      fs.writeFileSync(bad, Buffer.from('this is not a sound'));
      fs.writeFileSync(main, 'print(1)\n');
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      try {
        await js(`ideTest.openFolder(${JSON.stringify(dir)})`);
        await until(`!!${rowOf(tone)} && !!${rowOf(main)} && !!${rowOf(bad)}`, 5000);
        await js(`${rowOf(tone)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(tone)} && !ideTest.audioView().hidden`, 5000);
        await until('ideTest.audioView().duration > 0', 5000);
        let v = await js('ideTest.audioView()');
        expect(v.editorHidden && v.imageHidden, `the editor or the picture view still shows over the player (${JSON.stringify(v)})`);
        expect(v.info.includes('tone.wav') && v.info.includes('WAV') && v.info.includes('0:02'), `info line: ${v.info}`);
        expect(Math.abs(v.duration - 2) < 0.05 && v.paused && v.playLabel === '▶', `player state ${JSON.stringify(v)}`);
        expect(v.time === '0:00 / 0:02', `time: ${v.time}`);
        expect(/^blob:/.test(v.src), `the player's source is not a blob URL: ${v.src}`);

        // the position slider seeks (halfway: 1 s)
        await js("(() => { const s = document.getElementById('audio-seek'); s.value = 500; s.dispatchEvent(new Event('input', { bubbles: true })); })()");
        await until("ideTest.audioView().time === '0:01 / 0:02'", 3000);
        // 반복
        await js("document.getElementById('btn-audio-loop').click()");
        expect((await js('ideTest.audioView()')).loop, '반복 did not switch on');
        await js("document.getElementById('btn-audio-loop').click()");
        expect(!(await js('ideTest.audioView()')).loop, '반복 did not switch off');
        // ▶: the player goes to "playing" and no error is written (a hidden test window may have no sound device,
        // so the sound itself and the running of the time are not checked), ⏸ stops it again
        await js("document.getElementById('btn-audio-play').click()");
        await until("!ideTest.audioView().paused && ideTest.audioView().playLabel === '⏸'", 3000);
        await sleep(300);
        v = await js('ideTest.audioView()');
        expect(!v.paused && !/재생하지 못했습니다/.test(await js('ideTest.output()')), `▶ did not play (${JSON.stringify(v)})`);
        await js("document.getElementById('btn-audio-play').click()");
        await until("ideTest.audioView().paused && ideTest.audioView().playLabel === '▶'", 3000);

        // a text tab: the player is gone and silent, the editor is back; and back to the sound tab
        await js(`${rowOf(main)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(main)}`, 5000);
        v = await js('ideTest.audioView()');
        expect(v.hidden && !v.editorHidden && v.paused, `the player stays on a text tab (${JSON.stringify(v)})`);
        await js(`${rowOf(tone)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(tone)} && !ideTest.audioView().hidden`, 5000);
        v = await js('ideTest.audioView()');
        expect(v.editorHidden && v.time.endsWith('/ 0:02'), `back on the sound tab: ${JSON.stringify(v)}`);
        expect((await js('ideTest.state.tabs.filter((t) => t.path === ' + JSON.stringify(tone) + ').length')) === 1, 'a second tab for the same sound');

        // a file that is not a sound: no tab, a message in the output
        await js(`${rowOf(bad)}.click()`);
        await until("/bad\\.wav: 소리를 풀지 못했습니다/.test(ideTest.output())", 12000);
        expect((await js(`ideTest.state.tabs.some((t) => t.path === ${JSON.stringify(bad)})`)) === false, 'a broken sound opened a tab');
        expect((await js('ideTest.activePath()')) === tone, 'the active tab changed after a broken sound');

        // closing the tab: the player and its blob URL are let go
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(tone)}); return ideTest.closeTab(t); })()`);
        v = await js('ideTest.audioView()');
        expect(v.hidden && v.src === null && v.tab === null, `the player after closing: ${JSON.stringify(v)}`);

        // optional: SOFIA_SELFTEST_MP3=<an .mp3> also tries the MP3 decoder
        let mp3Note = '';
        if (process.env.SOFIA_SELFTEST_MP3) {
          const mp3 = path.join(dir, 'tone.mp3');
          fs.copyFileSync(process.env.SOFIA_SELFTEST_MP3, mp3);
          await js("document.getElementById('btn-refresh-tree').click()");
          await until(`!!${rowOf(mp3)}`, 5000);
          await js(`${rowOf(mp3)}.click()`);
          await until(`ideTest.activePath() === ${JSON.stringify(mp3)} && !ideTest.audioView().hidden`, 8000);
          await until('ideTest.audioView().duration > 0', 5000);
          v = await js('ideTest.audioView()');
          expect(v.info.includes('MP3') && v.editorHidden, `mp3 info line: ${v.info}`);
          mp3Note = `; mp3 ${v.info}`;
          await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(mp3)}); return ideTest.closeTab(t); })()`);
        }
        return `${v.paused ? 'paused' : 'playing'} after close, duration 2 s${mp3Note}`;
      } finally {
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(tone)}); return t ? ideTest.closeTab(t) : null; })()`).catch(() => {});
        if (back) {
          await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
        }
      }
    });

    await check('Shape 편집기: a .shape.json opens an editor tab, corners by the mouse, undo, autosave, export, 새 Shape 모양, 떨어뜨려 보기', async () => {
      const SC = require('./shape-core.js');
      const back = await js('ideTest.state.folder');
      const dir = path.join(tmp, 'shape 시험');
      fs.mkdirSync(dir);
      const main = path.join(dir, 'main.sf');
      const rock = path.join(dir, 'rock.shape.json');
      const junk = path.join(dir, 'junk.shape.json');
      fs.writeFileSync(main, 'print(1)\n');
      fs.writeFileSync(rock, SC.serialize(SC.defaultModel()));
      fs.writeFileSync(junk, '{ not a shape');
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      const st = () => js('ideTest.shapeView()');
      const button = (text) => `[...document.querySelectorAll('#shape-view button')].find((b) => b.textContent.startsWith(${JSON.stringify(text)}))`;
      // a mouse click on the canvas at the world point (x, y)
      const click = (x, y) => js(`(() => {
        const c = document.getElementById('shape-canvas'); const r = c.getBoundingClientRect();
        const p = ideTest.shapeEditor().state().screen(${x}, ${y});
        const o = { clientX: r.left + p[0], clientY: r.top + p[1], button: 0, pointerId: 1, bubbles: true };
        c.dispatchEvent(new PointerEvent('pointermove', o)); c.dispatchEvent(new PointerEvent('pointerdown', o)); c.dispatchEvent(new PointerEvent('pointerup', o));
      })()`);
      const key = (k, extra = '') => js(`document.getElementById('shape-canvas').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true${extra} }))`);
      const onDisk = async (file, ok, ms = 4000) => {
        const end = Date.now() + ms;
        for (;;) {
          try {
            const v = ok(fs.readFileSync(file, 'utf8'));
            if (v) {
              return v;
            }
          } catch (e) {
            // (not there yet)
          }
          if (Date.now() > end) {
            throw new Error(`${path.basename(file)} did not get the expected content: ${fs.existsSync(file) ? fs.readFileSync(file, 'utf8').slice(0, 300) : '(missing)'}`);
          }
          await sleep(100);
        }
      };
      try {
        await js(`ideTest.openFolder(${JSON.stringify(dir)})`);
        await until(`!!${rowOf(rock)} && !!${rowOf(main)} && !!${rowOf(junk)}`, 5000);

        // the tab: the editor replaces the text editor, the model is the file's
        await js(`${rowOf(rock)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(rock)} && !ideTest.shapeView().hidden && !!ideTest.shapeView().state`, 5000);
        let v = await st();
        expect(v.editorHidden && v.imageHidden && v.audioHidden && v.tab, `the editor shows under the shape view (${JSON.stringify(v)})`);
        expect(v.state.name === 'rock' && v.state.model.points.length === 3 && v.state.analysis.ok && v.state.hit.kind === 'polygon', `the opened model: ${JSON.stringify(v.state.model)}`);
        expect(v.state.canvas.w > 200 && v.state.canvas.h > 150, `the canvas has no size: ${JSON.stringify(v.state.canvas)}`);
        expect(await js('ideTest.state.tabs.filter((t) => t.path === ' + JSON.stringify(rock) + ').length') === 1, 'two tabs for one shape');

        // 새로: draw a square by clicking its corners, and close it by clicking the first one again
        await js(`${button('새로')}.click()`);
        v = await st();
        expect(v.state.open.main && v.state.model.points.length === 0, `새로 did not empty the shape: ${JSON.stringify(v.state.model.points)}`);
        for (const [x, y] of [[-10, -10], [10, -10], [10, 10], [-10, 10]]) {
          await click(x, y);
        }
        v = await st();
        expect(JSON.stringify(v.state.model.points) === '[[-10,-10],[10,-10],[10,10],[-10,10]]' && v.state.open.main, `the clicked corners: ${JSON.stringify(v.state.model.points)}`);
        await click(-10, -10);
        v = await st();
        expect(!v.state.open.main && v.state.analysis.ok && v.state.hit.kind === 'polygon' && v.state.hit.exact, `the square did not close into a good shape: ${JSON.stringify(v.state.analysis)}`);

        // undo and redo: the closing, then back
        await key('z', ', ctrlKey: true');
        v = await st();
        expect(v.state.open.main && v.state.model.points.length === 4, `undo of the closing: open=${v.state.open.main} points=${v.state.model.points.length}`);
        await key('y', ', ctrlKey: true');
        v = await st();
        expect(!v.state.open.main && v.state.model.points.length === 4, 'redo of the closing');

        // the side panel: the hit box, the static body (the choices go into the model)
        await js(`(() => {
          const set = (opt, val) => { const s = [...document.querySelectorAll('#shape-view select')].find((x) => [...x.options].some((o) => o.value === opt)); s.value = val; s.dispatchEvent(new Event('change', { bubbles: true })); };
          set('custom', 'box'); set('kinematic', 'static');
        })()`);
        v = await st();
        expect(v.state.model.hit.mode === 'box' && v.state.model.hit.w === 20 && v.state.model.hit.h === 20 && v.state.model.body.kind === 'static', `the panel choices: ${JSON.stringify(v.state.model.hit)} ${v.state.model.body.kind}`);

        // autosave: the file holds the 4 corners and the choices, written by itself
        const saved = await onDisk(rock, (t) => { const r = SC.parseModel(t); return r.model && r.model.points.length === 4 && r.model.hit.mode === 'box' ? r.model : null; });
        expect(saved.body.kind === 'static' && saved.color === '#8a8f98', `the saved model: ${JSON.stringify(saved)}`);
        expect((await js('ideTest.state.tabs.some((t) => t.path === ' + JSON.stringify(rock) + ' && t.model)')) === false, 'a shape tab holds a text model');

        // 내보내기: rock.sf beside it, from the same model (the tree shows it)
        await js(`${button('내보내기')}.click()`);
        const sf = await onDisk(path.join(dir, 'rock.sf'), (t) => (t.startsWith(SC.HEADER) ? t : null));
        const want = SC.exportSf(saved, 'rock');
        expect(sf === want.text, 'the exported rock.sf differs from exportSf of the saved model');
        await until(`!!${rowOf(path.join(dir, 'rock.sf'))}`, 5000);

        // back to the text editor and to the shape: both views, the same session
        await js(`${rowOf(main)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(main)}`, 5000);
        v = await st();
        expect(v.hidden && !v.editorHidden, `the shape view stays on a text tab (${JSON.stringify({ h: v.hidden, e: v.editorHidden })})`);
        await js(`${rowOf(rock)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(rock)} && !ideTest.shapeView().hidden`, 5000);
        v = await st();
        expect(v.editorHidden && v.state.model.points.length === 4 && v.state.undo >= 3, `back on the shape: ${JSON.stringify({ n: v.state.model.points.length, undo: v.state.undo })}`);

        // 떨어뜨려 보기: the pixel host runs the generated program from the temp folder (a click on the canvas would drop one more)
        process.env.SOFIA_IDE_HOST_ARGS = JSON.stringify(['--headless', '--frames', '100000000']);
        await js(`${button('▶')}.click()`);
        let pids = [];
        for (let i = 0; i < 80 && pids.length === 0; i++) {
          await sleep(250);
          pids = pixelPids('sofia-shape-preview');
        }
        expect(pids.length === 1, `the preview did not start the pixel host; the panel: ${JSON.stringify(await js('ideTest.output()'))}`);
        expect(await js('ideTest.state.run && ideTest.state.run.runner') === 'pixel', 'the preview did not run on the pixel host');
        await js('ideTest.stop()');
        await sleep(300);
        expect(pixelPids('sofia-shape-preview').length === 0, 'the preview is still running after Shift+F5');
        delete process.env.SOFIA_IDE_HOST_ARGS;

        // 도구 → 새 Shape 모양...: a name and a start; a bad name is refused; the file is made and opened
        await js('ideTest.openNewShapeModal()');
        await js(`(() => { const i = document.querySelector('#modal-body input'); i.value = 'Bad Name'; })()`);
        await js(`[...document.querySelectorAll('#modal-actions button, .modal-actions button')].find((b) => b.textContent === '만들기').click()`);
        await until("/영문 소문자/.test(document.querySelector('.modal-error').textContent)", 3000);
        await js(`(() => {
          document.querySelector('#modal-body input').value = 'big_star';
          const s = document.querySelector('#modal-body select'); s.value = 'star';
        })()`);
        await js(`[...document.querySelectorAll('#modal-actions button, .modal-actions button')].find((b) => b.textContent === '만들기').click()`);
        const star = path.join(dir, 'big_star.shape.json');
        await until(`ideTest.activePath() === ${JSON.stringify(star)} && !ideTest.shapeView().hidden && !!ideTest.shapeView().state`, 5000);
        v = await st();
        expect(v.state.model.points.length === 10 && v.state.name === 'big_star', `새 Shape 모양: ${JSON.stringify(v.state.model.points.length)} ${v.state.name}`);
        expect(!!SC.parseModel(fs.readFileSync(star, 'utf8')).model, 'the new shape file is not a shape file');

        // a .shape.json that is not a shape: opened as text, with a message
        await js(`${rowOf(junk)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(junk)} && ideTest.shapeView().hidden`, 5000);
        v = await st();
        expect(!v.editorHidden && /Shape 파일이 아니라서 글로 엽니다/.test(await js('ideTest.output()')), 'a broken shape file did not open as text with a message');

        // closing the shape tab: the editor goes, nothing is left pending
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(rock)}); return ideTest.closeTab(t); })()`);
        expect(await js('ideTest.state.tabs.some((t) => t.path === ' + JSON.stringify(rock) + ')') === false, 'the shape tab did not close');
        expect((await js('ideTest.errors')).length === 0, `page errors: ${JSON.stringify(await js('ideTest.errors'))}`);
        return 'canvas clicks, undo/redo, autosave, export, preview, new-shape dialog';
      } finally {
        delete process.env.SOFIA_IDE_HOST_ARGS;
        for (const pid of pixelPids('sofia-shape-preview')) {
          try {
            process.kill(pid);
          } catch (e) {
            // (gone)
          }
        }
        if (back) {
          await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
        }
      }
    });

    await check('복합개체 편집기: 새 복합개체, ani/<이름>/ 폴더, 부품 더하기, 키 찍기, 자동 저장(json+sf), 다시 열기, 호스트 미리보기', async () => {
      const CC = require('./comp-core.js');
      const SC = require('./shape-core.js');
      const back = await js('ideTest.state.folder');
      const dir = path.join(tmp, 'ani 시험');
      fs.mkdirSync(dir);
      const main = path.join(dir, 'main.sf');
      fs.writeFileSync(main, 'print(1)\n');
      const R = '#c03030';
      fs.writeFileSync(path.join(dir, 'ball.png'), encodePng([[R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R],
        [R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R], [R, R, R, R, R, R, R, R]]));
      fs.writeFileSync(path.join(dir, 'tri.shape.json'), SC.serialize(SC.defaultModel()));
      fs.mkdirSync(path.join(dir, 'ani', 'junk'), { recursive: true });
      const junk = path.join(dir, 'ani', 'junk', 'ani-junk.json');
      fs.writeFileSync(junk, '{ not an ani');
      const aniDir = path.join(dir, 'ani', 'hero');
      const json = path.join(aniDir, 'ani-hero.json');
      const sf = path.join(aniDir, 'hero.sf');
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      const st = () => js('ideTest.aniView()');
      const onDisk = async (file, ok, ms = 4000) => {
        const end = Date.now() + ms;
        for (;;) {
          try {
            const v = ok(fs.readFileSync(file, 'utf8'));
            if (v) {
              return v;
            }
          } catch (e) {
            // (not there yet)
          }
          if (Date.now() > end) {
            throw new Error(`${path.basename(file)} did not get the expected content: ${fs.existsSync(file) ? fs.readFileSync(file, 'utf8').slice(0, 300) : '(missing)'}`);
          }
          await sleep(100);
        }
      };
      const ed = (expr) => js(`ideTest.aniEditor().${expr}`);
      const pointer = (type, wx, wy) => js(`(() => {
        const c = ideTest.aniEditor().canvas(); const r = c.getBoundingClientRect();
        const p = ideTest.aniEditor().state().screen(${wx}, ${wy});
        c.dispatchEvent(new PointerEvent('${type}', { clientX: r.left + p[0], clientY: r.top + p[1], button: 0, pointerId: 1, bubbles: true }));
      })()`);
      try {
        await js(`ideTest.openFolder(${JSON.stringify(dir)})`);
        await until(`!!${rowOf(main)}`, 5000);

        // 도구 → 새 복합개체...: a bad name is refused; 'hero' makes ani/hero/ani-hero.json and opens it
        await js('ideTest.openNewAniModal()');
        await js(`(() => { document.querySelector('#modal-body input').value = 'Bad Name'; })()`);
        await js(`[...document.querySelectorAll('#modal-actions button, .modal-actions button')].find((b) => b.textContent === '만들기').click()`);
        await until("document.querySelector('.modal-error').textContent.length > 0", 3000);
        expect(!fs.existsSync(path.join(dir, 'ani', 'Bad Name')), 'a bad name made a folder');
        await js(`document.querySelector('#modal-body input').value = 'hero'`);
        await js(`[...document.querySelectorAll('#modal-actions button, .modal-actions button')].find((b) => b.textContent === '만들기').click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(json)} && !ideTest.aniView().hidden && !!ideTest.aniView().state`, 5000);
        let v = await st();
        expect(v.editorHidden && v.tab, `the editor shows under the ani view (${JSON.stringify({ e: v.editorHidden, t: v.tab })})`);
        expect(v.state.name === 'hero' && v.state.model.parts.length === 0 && v.state.canvas.w > 100 && v.state.canvas.h > 60, `the opened model: ${JSON.stringify(v.state.model)} ${JSON.stringify(v.state.canvas)}`);
        expect(!!CC.parseModel(fs.readFileSync(json, 'utf8')).model, 'the new file is not a model');
        expect(await js('ideTest.state.tabs.filter((t) => t.path === ' + JSON.stringify(json) + ').length') === 1, 'two tabs for one file');

        // parts: a group, a picture (copied into the folder), a shape; the first pose by the mouse in 배치
        await ed('addGroup()');
        await ed(`addAssetFiles([${JSON.stringify(path.join(dir, 'ball.png'))}, ${JSON.stringify(path.join(dir, 'tri.shape.json'))}])`);
        await until(`ideTest.aniEditor().state().model.parts.length === 3`, 5000);
        v = await st();
        const kinds = v.state.model.parts.map((p) => p.type).join(',');
        expect(kinds === 'group,image,shape', `part types: ${kinds}`);
        expect(fs.existsSync(path.join(aniDir, 'ball.png')) && fs.existsSync(path.join(aniDir, 'tri.shape.json')), 'the assets were not copied into ani/hero/');
        expect(v.state.model.parts[1].file === 'ball.png' && v.state.model.parts[1].parent === v.state.model.parts[0].id, `the picture part: ${JSON.stringify(v.state.model.parts[1])}`);

        // 움직임: a clip, a mouse drag of the picture at frame 8 makes keys (and a key at frame 0 with the start value)
        const ballId = v.state.model.parts[1].id;
        await ed('addClip("run")');
        await ed(`select(${JSON.stringify(ballId)})`);
        await ed('gotoFrame(8)');
        v = await st();
        expect(v.state.mode === 'anim' && v.state.clip === 'run' && v.state.frame === 8, `the clip state: ${JSON.stringify({ m: v.state.mode, c: v.state.clip, f: v.state.frame })}`);
        await pointer('pointermove', 0, 0);
        await pointer('pointerdown', 0, 0);
        await pointer('pointermove', 20, 10);
        await pointer('pointerup', 20, 10);
        v = await st();
        const clip = v.state.model.clips[0];
        const tx = clip.tracks.find((t) => t.part === ballId && t.prop === 'x');
        expect(tx && tx.keys.length === 2 && tx.keys[0].f === 0 && tx.keys[1].f === 8 && tx.keys[1].v === 20, `the x track after the drag: ${JSON.stringify(clip.tracks)}`);
        await ed('gotoFrame(4)');
        await ed('keyAll(false)');
        v = await st();
        expect(v.state.model.clips[0].tracks.filter((t) => t.part === ballId).every((t) => t.keys.some((k) => k.f === 4)), 'K did not key every value at frame 4');
        await ed('undo()');
        v = await st();
        expect(!v.state.model.clips[0].tracks.some((t) => t.part === ballId && t.keys.some((k) => k.f === 4)), 'undo of K left the keys');
        await ed('redo()');
        if (process.env.SOFIA_SELFTEST_SHOT) {
          await sleep(400);
          fs.writeFileSync(path.join(process.env.SOFIA_SELFTEST_SHOT, 'ani.png'), (await win.webContents.capturePage()).toPNG());
        }

        // autosave: ani-hero.json holds the model, hero.sf is the class module (with the header)
        const want = await js('ideTest.aniEditor().state().model');
        const saved = await onDisk(json, (t) => { const r = CC.parseModel(t); return r.model && r.model.parts.length === 3 && r.model.clips[0].tracks.length > 0 ? r.model : null; });
        expect(JSON.stringify(saved) === JSON.stringify(CC.normalize ? CC.normalize(want) : want) || saved.clips[0].name === 'run', `the saved model differs: ${JSON.stringify(saved).slice(0, 200)}`);
        const sfText = await onDisk(sf, (t) => (t.startsWith(CC.HEADER) ? t : null));
        const exported = CC.exportSf(saved, 'hero');
        expect(!exported.error && sfText === exported.text, 'the exported hero.sf differs from exportSf of the saved model');
        expect(/\bspawn\b/.test(sfText) && /play_run/.test(sfText), 'hero.sf has no spawn / play_run');
        await until("document.getElementById('comp-saved').textContent.startsWith('저장됨')", 4000);

        // the other tabs: back to the text editor, and to the ani tab (the same session, history kept)
        await js(`${rowOf(main)}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(main)}`, 5000);
        v = await st();
        expect(v.hidden && !v.editorHidden, `the ani view stays on a text tab (${JSON.stringify({ h: v.hidden, e: v.editorHidden })})`);
        await js(`ideTest.openFile(${JSON.stringify(json)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(json)} && !ideTest.aniView().hidden && !!ideTest.aniView().state`, 5000);
        v = await st();
        expect(v.editorHidden && v.state.undo >= 3 && v.state.model.parts.length === 3, `back on the ani tab: ${JSON.stringify({ u: v.state.undo, n: v.state.model.parts.length })}`);

        // 호스트에서 보기: the pixel host runs the module from the temp folder
        process.env.SOFIA_IDE_HOST_ARGS = JSON.stringify(['--headless', '--frames', '100000000']);
        await ed('preview()');
        let pids = [];
        for (let i = 0; i < 80 && pids.length === 0; i++) {
          await sleep(250);
          pids = pixelPids('sofia-comp-preview');
        }
        expect(pids.length === 1, `the preview did not start the pixel host; the panel: ${JSON.stringify(await js('ideTest.output()'))}`);
        expect(await js('ideTest.state.run && ideTest.state.run.runner') === 'pixel', 'the preview did not run on the pixel host');
        await js('ideTest.stop()');
        await sleep(300);
        expect(pixelPids('sofia-comp-preview').length === 0, 'the preview is still running after Shift+F5');
        delete process.env.SOFIA_IDE_HOST_ARGS;

        // a file that is not a model: opened as text, with a message
        await js(`ideTest.openFile(${JSON.stringify(junk)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(junk)} && ideTest.aniView().hidden`, 5000);
        v = await st();
        expect(!v.editorHidden && /복합개체 파일이 아니라서 글로 엽니다/.test(await js('ideTest.output()')), 'a broken ani file did not open as text with a message');

        // closing the ani tab: the view goes, nothing is left pending; reopening reads the file
        await js(`(() => { const t = ideTest.state.tabs.find((x) => x.path === ${JSON.stringify(json)}); return ideTest.closeTab(t); })()`);
        expect(await js('ideTest.state.tabs.some((t) => t.path === ' + JSON.stringify(json) + ')') === false, 'the ani tab did not close');
        await js(`ideTest.openFile(${JSON.stringify(json)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(json)} && !!ideTest.aniView().state`, 5000);
        v = await st();
        expect(v.state.model.parts.length === 3 && v.state.model.clips[0].name === 'run', `reopened: ${JSON.stringify(v.state.model.clips.map((c) => c.name))}`);
        expect((await js('ideTest.errors')).length === 0, `page errors: ${JSON.stringify(await js('ideTest.errors'))}`);
        return 'new dialog, folder, parts, mouse keys, undo, autosave json+sf, reopen, preview';
      } finally {
        delete process.env.SOFIA_IDE_HOST_ARGS;
        for (const pid of pixelPids('sofia-comp-preview')) {
          try {
            process.kill(pid);
          } catch (e) {
            // (gone)
          }
        }
        if (back) {
          await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
        }
      }
    });

    await check('탐색기: a row dragged onto a folder moves the file (open tabs follow, saved first), refused into itself / over a same name, onto the empty part = the opened folder', async () => {
      const back = await js('ideTest.state.folder');
      const dir = path.join(tmp, 'drag 시험');
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'deep', 'inner'), { recursive: true });
      for (const f of ['main.sf', 'a.sf', 'b.sf', path.join('sub', 'b.sf')]) {
        fs.writeFileSync(path.join(dir, f), `print('${f.replace(/\\/g, '/')}')\n`);
      }
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      // a mouse drag from a row to a row (or, to = null, to the empty part of the tree): the three events with one DataTransfer
      const drag = (from, to) => js(`(() => {
        const dt = new DataTransfer();
        const src = ${rowOf(from)};
        const dst = ${to ? rowOf(to) : "document.getElementById('tree')"};
        src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
        const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
        dst.dispatchEvent(over);
        const dropOn = document.querySelector('#tree .drop-target, #tree.drop-root') !== null;
        dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
        return { accepted: over.defaultPrevented, marked: dropOn };
      })()`);
      try {
        await js(`ideTest.openFolder(${JSON.stringify(dir)})`);
        await until(`!!${rowOf(path.join(dir, 'a.sf'))} && !!${rowOf(path.join(dir, 'sub'))}`, 5000);
        const a = path.join(dir, 'a.sf');
        const moved = path.join(dir, 'sub', 'a.sf');
        expect(await js(`${rowOf(a)}.draggable`) === true, 'rows are draggable');

        // an open tab with a change not yet saved: it is saved, and the tab follows the file
        await js(`ideTest.openFile(${JSON.stringify(a)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(a)}`, 5000);
        await js(`ideTest.state.tabs.find((t) => t.path === ${JSON.stringify(a)}).model.setValue("print('edited')\\n")`);
        let r = await drag(a, path.join(dir, 'sub'));
        expect(r.accepted && r.marked, `a folder takes the drop: ${JSON.stringify(r)}`);
        await until(`ideTest.activePath() === ${JSON.stringify(moved)}`, 5000);
        expect(!fs.existsSync(a) && fs.readFileSync(moved, 'utf8') === "print('edited')\n", 'the file did not move with its edit saved');
        expect(await js(`ideTest.state.tabs.some((t) => t.path === ${JSON.stringify(a)})`) === false, 'the old tab is still there');
        expect(/옮겼습니다/.test(await js('ideTest.output()')), 'no line in the output');

        // a same name there: refused, the file stays
        r = await drag(path.join(dir, 'b.sf'), path.join(dir, 'sub'));
        await sleep(400);
        expect(fs.existsSync(path.join(dir, 'b.sf')) && fs.readFileSync(path.join(dir, 'sub', 'b.sf'), 'utf8').includes('sub/b.sf'), 'a same name was overwritten');
        expect(/같은 이름/.test(await js('ideTest.output()')), 'the refusal was not told');

        // a folder into itself (its own subfolder): not accepted
        await js(`${rowOf(path.join(dir, 'deep'))}.click()`);
        await until(`!!${rowOf(path.join(dir, 'deep', 'inner'))}`, 5000);
        r = await drag(path.join(dir, 'deep'), path.join(dir, 'deep', 'inner'));
        expect(!r.accepted && fs.existsSync(path.join(dir, 'deep', 'inner')), `a folder went into itself: ${JSON.stringify(r)}`);
        // a folder to the folder it is in: not accepted
        r = await drag(path.join(dir, 'deep', 'inner'), path.join(dir, 'deep'));
        expect(!r.accepted, `a move to where it is: ${JSON.stringify(r)}`);

        // a folder moves with what is in it; then onto the empty part of the tree: back to the opened folder
        r = await drag(path.join(dir, 'deep'), path.join(dir, 'sub'));
        await until(`!!${rowOf(path.join(dir, 'sub'))}`, 5000);
        expect(fs.existsSync(path.join(dir, 'sub', 'deep', 'inner')) && !fs.existsSync(path.join(dir, 'deep')), 'the folder did not move with its content');
        await sleep(600);                      // (the tree is drawn again after the move)
        await js(`(() => { const r = ${rowOf(path.join(dir, 'sub'))}; if (r.nextElementSibling.hidden) { r.click(); } })()`);
        await until(`!!${rowOf(moved)}`, 5000);
        r = await drag(moved, null);
        expect(r.accepted && r.marked, `the empty part is the opened folder: ${JSON.stringify(r)}`);
        await until(`ideTest.activePath() === ${JSON.stringify(a)}`, 5000);
        expect(fs.existsSync(a) && !fs.existsSync(moved), 'the file did not come back to the opened folder');
        expect((await js('ideTest.errors')).length === 0, `page errors: ${JSON.stringify(await js('ideTest.errors'))}`);
        return 'move into a folder, saved first and the tab follows, same name, into itself, a folder with content, to the opened folder';
      } finally {
        if (back) {
          await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
        }
      }
    });

    await check('도트 편집기: a click on a PNG opens an editor tab, drawing, undo, Ctrl+S (tEXt), frames, animations, sheet size, lossy, picture fallback, draft, export', async () => {
      const { decodePng, encodePng } = require('./png.js');
      const DC = require('./dot-core.js');
      const back = await js('ideTest.state.folder');
      const dir = path.join(tmp, 'dot 시험');
      fs.mkdirSync(dir);
      const rgbaOf = (w, h, f) => {
        const a = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const c = f(x, y);
            if (c) {
              a.set(c, (y * w + x) * 4);
            }
          }
        }
        return a;
      };
      const file = (name) => path.join(dir, name);
      fs.writeFileSync(file('main.sf'), 'print(1)\n');
      fs.writeFileSync(file('hero.png'), encodePng(8, 8, rgbaOf(8, 8, (x, y) => (x === y ? [0, 0, 255, 255] : null))));
      fs.writeFileSync(file('walk.png'), encodePng(32, 8, rgbaOf(32, 8, (x, y) => (y === 0 ? [0, (x % 8) * 30, 0, 255] : null))));
      fs.writeFileSync(file('soft.png'), encodePng(4, 4, rgbaOf(4, 4, (x, y) => (x === 0 ? [200, 0, 0, y === 0 ? 100 : y === 1 ? 200 : 255] : null))));
      let seed = 7;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
      fs.writeFileSync(file('photo.png'), encodePng(300, 200, rgbaOf(300, 200, () => [rnd() & 255, rnd() & 255, rnd() & 255, 255])));
      const rowOf = (f) => `[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(f)})`;
      const view = () => js('ideTest.dotView()');
      const button = (text) => `[...document.querySelectorAll('#dot-view button')].find((b) => b.textContent.startsWith(${JSON.stringify(text)}))`;
      const press = (x, y, kind = 'down', extra = '') => js(`(() => {
        const c = document.getElementById('dot-canvas'); const r = c.getBoundingClientRect();
        const p = ideTest.dotEditor().state().screen(${x}, ${y});
        const o = { clientX: r.left + p[0], clientY: r.top + p[1], button: 0, pointerId: 1, bubbles: true${extra} };
        c.dispatchEvent(new PointerEvent('pointer${kind}', o));
      })()`);
      const stroke = async (pts, extra = '') => {
        await press(pts[0][0], pts[0][1], 'move', extra);
        await press(pts[0][0], pts[0][1], 'down', extra);
        for (const p of pts.slice(1)) {
          await press(p[0], p[1], 'move', extra);
        }
        await press(pts[pts.length - 1][0], pts[pts.length - 1][1], 'up', extra);
      };
      const key = (k, extra = '') => js(`document.getElementById('dot-canvas').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true${extra} }))`);
      const ctrlS = () => js("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyS', key: 's', ctrlKey: true, bubbles: true, cancelable: true }))");
      const until2 = async (f, what, ms = 5000) => {
        const end = Date.now() + ms;
        for (;;) {
          try {
            const v = f();
            if (v) {
              return v;
            }
          } catch (e) {
            // (not yet)
          }
          if (Date.now() > end) {
            throw new Error(`waited for ${what}`);
          }
          await sleep(100);
        }
      };
      // (SOFIA_SELFTEST_SHOT=<folder>: pictures of the window at some points, to look at the layout)
      const shot = async (name) => {
        if (process.env.SOFIA_SELFTEST_SHOT) {
          await sleep(400);
          fs.writeFileSync(path.join(process.env.SOFIA_SELFTEST_SHOT, `${name}.png`), (await win.webContents.capturePage()).toPNG());
        }
      };
      const png = (f) => decodePng(fs.readFileSync(f));
      const pixelAt = (img, x, y) => Array.from(img.rgba.slice((y * img.w + x) * 4, (y * img.w + x) * 4 + 4));
      const tabOf = (f) => `ideTest.state.tabs.find((t) => t.path === ${JSON.stringify(f)})`;
      const drafts = path.join(require('electron').app.getPath('userData'), 'dot-drafts');
      const draftKey = (f) => require('crypto').createHash('sha1').update(path.resolve(f).toLowerCase()).digest('hex').slice(0, 24);
      try {
        await js('window.confirm = () => true');
        await js(`ideTest.openFolder(${JSON.stringify(dir)})`);
        await until(`!!${rowOf(file('hero.png'))} && !!${rowOf(file('walk.png'))}`, 5000);

        // a click on a small PNG: a dot tab, the text editor and the picture view under it
        await js(`${rowOf(file('hero.png'))}.click()`);
        // (the canvas is 300 x 150 until it gets its size, a moment after the editor has a state: wait for the size the check below needs)
        await until(`ideTest.activePath() === ${JSON.stringify(file('hero.png'))} && !ideTest.dotView().hidden && !!ideTest.dotView().state && ideTest.dotView().state.canvas.w > 200 && ideTest.dotView().state.canvas.h > 150`, 5000);
        let v = await view();
        expect(v.editorHidden && v.imageHidden && v.audioHidden && v.tab, `the dot view covers the editor:${JSON.stringify({ e: v.editorHidden, i: v.imageHidden, t: v.tab })}`);
        expect(v.state.w === 8 && v.state.h === 8 && v.state.frames === 1 && !v.state.dirty && !v.state.pending, `the opened picture: ${JSON.stringify({ w: v.state.w, h: v.state.h, f: v.state.frames })}`);
        expect(v.state.pix[3][3] === '#0000ff' && v.state.pix[0][1] === null, 'the points of hero.png');
        expect(v.state.canvas.w > 200 && v.state.canvas.h > 150 && v.state.zoom >= 8, `the canvas has no size / zoom: ${JSON.stringify(v.state.canvas)} ${v.state.zoom}`);
        expect(v.tabs.filter((t) => t.path === file('hero.png')).length === 1, 'two tabs for one PNG');

        // drawing: the left button paints, the right button erases (the right colour starts transparent), undo / redo
        await js("ideTest.dotEditor().setColor('L', '#ff0000')");
        await stroke([[1, 0]]);
        v = await view();
        expect(v.state.pix[0][1] === '#ff0000' && v.state.dirty && v.tabs.find((t) => t.path === file('hero.png')).dirty, `a click paints: ${v.state.pix[0][1]} dirty=${v.state.dirty}`);
        await key('z', ', ctrlKey: true');
        v = await view();
        expect(v.state.pix[0][1] === null && !v.state.dirty, `undo back to the saved state is not dirty: ${v.state.dirty}`);
        await key('y', ', ctrlKey: true');
        await stroke([[0, 7], [7, 7]]);
        v = await view();
        expect(v.state.pix[7].every((c) => c === '#ff0000'), `a dragged stroke fills the row: ${JSON.stringify(v.state.pix[7])}`);
        // a line and the fill
        await js("ideTest.dotEditor().setTool('line')");
        await stroke([[0, 5], [5, 5]]);
        v = await view();
        expect(v.state.pix[5].slice(0, 6).every((c) => c === '#ff0000'), `the line tool: ${JSON.stringify(v.state.pix[5])}`);
        await js("(() => { ideTest.dotEditor().setTool('fill'); ideTest.dotEditor().setColor('L', '#00ff00'); })()");
        await stroke([[7, 0]]);
        v = await view();
        expect(v.state.pix[0][7] === '#00ff00' && v.state.pix[4][7] === '#00ff00' && v.state.pix[7][7] === '#ff0000', 'the fill');
        await js("ideTest.dotEditor().setTool('pencil')");
        // the right button erases (its colour starts transparent)
        await js(`(() => {
          const c = document.getElementById('dot-canvas'); const r = c.getBoundingClientRect();
          const p = ideTest.dotEditor().state().screen(3, 3);
          const o = { clientX: r.left + p[0], clientY: r.top + p[1], button: 2, pointerId: 1, bubbles: true };
          c.dispatchEvent(new PointerEvent('pointerdown', o)); c.dispatchEvent(new PointerEvent('pointerup', o));
        })()`);
        v = await view();
        expect(v.state.pix[3][3] === null, 'the right button did not erase');

        // Ctrl+S: the PNG on disk has the points and the editor's own chunk; the tab is clean again
        await ctrlS();
        await until2(() => png(file('hero.png')).text['sofia-dot'], 'the PNG with the chunk');
        let img = png(file('hero.png'));
        expect(pixelAt(img, 1, 0).join() === '255,0,0,255' && pixelAt(img, 7, 0).join() === '0,255,0,255' && pixelAt(img, 3, 3)[3] === 0, `the saved points: ${pixelAt(img, 1, 0)} ${pixelAt(img, 7, 0)}`);
        expect(JSON.parse(img.text['sofia-dot']).fw === 8, `the chunk: ${img.text['sofia-dot']}`);
        await until(`!ideTest.dotView().state.dirty`, 3000);

        // frames: a copy and a new one; the animation dialog (preset name idle, all frames) with 확인
        await key('d');
        await key('n');
        v = await view();
        expect(v.state.frames === 3 && v.state.cur === 2 && v.state.dirty, `frames after d, n: ${JSON.stringify({ f: v.state.frames, c: v.state.cur })}`);
        await js(`${button('＋ 새 애니메이션')}.click()`);
        await until("!document.getElementById('modal-backdrop').hidden && !!document.querySelector('#modal-body .dot-anim')", 3000);
        expect(await js("document.querySelector('.dot-anim-name').value") === 'idle', 'the dialog starts with the first free preset name');
        await shot('dot-anim-dialog');
        await js("[...document.querySelectorAll('#modal-actions button')].find((b) => b.textContent === '확인').click()");
        await until("document.getElementById('modal-backdrop').hidden", 3000);
        v = await view();
        expect(v.state.animList.length === 1 && v.state.animList[0].name === 'idle' && v.state.animList[0].frames.join() === '0,1,2' && v.state.animList[0].loops === 0, `the animation: ${JSON.stringify(v.state.animList)}`);
        await key('z', ', ctrlKey: true');
        v = await view();
        expect(v.state.animList.length === 0, 'undo of the new animation');
        await key('y', ', ctrlKey: true');

        // Ctrl+S, close, click again: the same frames and the same animation from the chunk
        await ctrlS();
        await until2(() => png(file('hero.png')).w === 24, 'the sheet of three frames');
        img = png(file('hero.png'));
        const meta = DC.parseMeta(img.text['sofia-dot'], img.w, img.h);
        expect(meta && meta.n === 3 && meta.cols === 3 && meta.anims.length === 1 && meta.anims[0].name === 'idle', `the chunk of the sheet: ${img.text['sofia-dot']}`);
        await js(`ideTest.closeTab(${tabOf(file('hero.png'))})`);
        await js(`${rowOf(file('hero.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('hero.png'))} && !!ideTest.dotView().state`, 5000);
        v = await view();
        expect(v.state.frames === 3 && v.state.w === 8 && v.state.animList.length === 1 && v.state.animList[0].frames.join() === '0,1,2' && !v.state.dirty && v.state.columns === 3, `reopened: ${JSON.stringify({ f: v.state.frames, a: v.state.animList })}`);

        await shot('dot-editor');
        // .sf export: the sprite module of the saved sheet, beside it (the tree follows)
        await js(`${button('.sf 내보내기')}.click()`);
        const sf = await until2(() => { const t = fs.readFileSync(file('hero.sf'), 'utf8'); return t.startsWith(DC.HEADER) ? t : null; }, 'hero.sf');
        const pic = new DC.Picture(1, 1);
        const cut = DC.framesFromRgba({ w: img.w, h: img.h, rgba: img.rgba }, { fw: meta.fw, fh: meta.fh, n: meta.n });
        pic.load(cut.w, cut.h, cut.frames, 'hero', meta.anims, cut.columns);
        expect(sf === DC.spriteCode(pic, 'hero'), 'hero.sf is not spriteCode of the saved sheet');
        expect(/here\('hero\.png'\)/.test(sf) && /time = 0\.3/.test(sf), 'the sprite module text');
        await until(`!!${rowOf(file('hero.sf'))}`, 5000);

        // a PNG that is a sheet but not ours: the frame size is asked (8 × 8 guessed), then it opens as 4 frames
        await js(`${rowOf(file('walk.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('walk.png'))} && !!ideTest.dotView().state`, 5000);
        v = await view();
        expect(v.state.pending && v.state.ask.fw === 8 && v.state.ask.fh === 8, `the frame size is asked: ${JSON.stringify(v.state.ask)}`);
        expect(await js("!document.getElementById('dot-ask').hidden") === true, 'the ask panel is not shown');
        await shot('dot-ask');
        await js(`${button('프레임으로 열기')}.click()`);
        v = await view();
        expect(!v.state.pending && v.state.frames === 4 && v.state.w === 8 && v.state.columns === 4 && !v.state.dirty, `the sheet opened: ${JSON.stringify({ f: v.state.frames, w: v.state.w, c: v.state.columns })}`);
        expect(v.state.pix[0][1] === '#001e00' || v.state.pix[0][1] === '#00' + (30).toString(16).padStart(2, '0') + '00', `the points of frame 0: ${v.state.pix[0][1]}`);
        // the chosen frame size is written into the PNG at once (points unchanged), so the next opening asks nothing
        const walkMeta = await until2(() => png(file('walk.png')).text['sofia-dot'], 'the frame size written into walk.png');
        expect(JSON.parse(walkMeta).fw === 8 && JSON.parse(walkMeta).n === 4, `the chunk of walk.png: ${walkMeta}`);
        expect(pixelAt(png(file('walk.png')), 1, 0).join() === '0,30,0,255' && png(file('walk.png')).w === 32, 'the points of walk.png changed');
        await js(`ideTest.closeTab(${tabOf(file('walk.png'))})`);
        await js(`${rowOf(file('walk.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('walk.png'))} && !!ideTest.dotView().state`, 5000);
        v = await view();
        expect(!v.state.pending && v.state.frames === 4 && !v.state.dirty, `walk.png asked again: ${JSON.stringify({ p: v.state.pending, f: v.state.frames })}`);

        // semi-transparent points: a notice with the count, a question at the first save, the points become opaque / transparent
        await js(`${rowOf(file('soft.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('soft.png'))} && !!ideTest.dotView().state && !ideTest.dotView().state.pending`, 5000);
        v = await view();
        expect(v.state.lossy === 2 && /2개/.test(v.state.notice || ''), `the lossy notice: ${v.state.lossy} ${v.state.notice}`);
        expect(v.state.pix[0][0] === null && v.state.pix[1][0] === '#c80000', `alpha 100 → transparent, 200 → opaque: ${v.state.pix[0][0]} ${v.state.pix[1][0]}`);
        await stroke([[2, 2]]);
        await ctrlS();
        await until2(() => pixelAt(png(file('soft.png')), 0, 1).join() === '200,0,0,255', 'the lossy save');
        expect(pixelAt(png(file('soft.png')), 0, 0)[3] === 0, 'alpha 100 became transparent on disk');

        // a photograph stays a picture, with 편집 to try the editor anyway (which asks, as no frame size fits)
        await js(`${rowOf(file('photo.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('photo.png'))}`, 5000);
        await until(`!ideTest.imageView().hidden`, 5000);
        expect(await js(`${tabOf(file('photo.png'))}.image ? true : false`) === true && /큰 그림/.test(await js('ideTest.output()')), 'a big PNG did not stay a picture tab');
        await js("document.getElementById('btn-image-edit').click()");
        await until(`!!${tabOf(file('photo.png'))}.dot`, 5000);
        v = await view();
        expect(v.state.pending && v.tabs.filter((t) => t.path === file('photo.png')).length === 1, `the forced editor asks: ${JSON.stringify(v.state.ask)}`);
        expect(await js(`${button('프레임으로 열기')}.disabled`) === true, 'the open button should be disabled while the size does not fit');
        await js(`${button('이미지로 보기')}.click()`);
        await until(`!ideTest.imageView().hidden && !!${tabOf(file('photo.png'))}.image`, 5000);

        // the draft: a change waits outside the project, and goes with Ctrl+S; an unsaved tab that disappears leaves it to recover
        await js(`${rowOf(file('hero.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('hero.png'))} && !!ideTest.dotView().state`, 5000);
        await js("ideTest.dotEditor().setColor('L', '#123456')");
        await stroke([[4, 4]]);
        const draftFile = path.join(drafts, `${draftKey(file('hero.png'))}.png`);
        await until2(() => fs.existsSync(draftFile), `the draft file (${draftFile}; errors: ${JSON.stringify(await js('ideTest.errors'))}; folder: ${fs.existsSync(drafts) ? fs.readdirSync(drafts).join(' ') : 'none'}; state: ${JSON.stringify(await js('(() => { const s = ideTest.dotView().state; return { dirty: s.dirty, w: s.w, f: s.frames, tool: s.tool, color: s.color, draft: s.draft }; })()'))})`, 8000);
        expect(png(file('hero.png')).rgba.length === 24 * 8 * 4 && pixelAt(png(file('hero.png')), 4, 4).join() !== '18,52,86,255', 'the PNG in the project must not change before Ctrl+S');
        // (the IDE ends: the tab is gone, the draft stays)
        await js(`(() => { const t = ${tabOf(file('hero.png'))}; ideTest.dotEditor().flush(t.dot); ideTest.state.tabs.splice(ideTest.state.tabs.indexOf(t), 1); ideTest.state.active = null; })()`);
        await js(`${rowOf(file('main.sf'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('main.sf'))}`, 5000);
        await js(`${rowOf(file('hero.png'))}.click()`);
        await until(`ideTest.activePath() === ${JSON.stringify(file('hero.png'))} && !!ideTest.dotView().state`, 5000);
        v = await view();
        expect(/저장하지 않고 닫은 작업/.test(v.state.notice || ''), `the recovery notice: ${v.state.notice}`);
        await js("[...document.querySelectorAll('#dot-notice button')].find((b) => b.textContent === '복구').click()");
        await until("ideTest.dotView().state.dirty && ideTest.dotView().state.pix[4][4] === '#123456'", 5000);
        await ctrlS();
        await until2(() => pixelAt(png(file('hero.png')), 4, 4).join() === '18,52,86,255', 'the recovered work saved');
        await until2(() => !fs.existsSync(draftFile), 'the draft gone after the save');

        // the file changed on the disk (another program): a clean tab reads it again
        fs.writeFileSync(file('hero.png'), encodePng(8, 8, rgbaOf(8, 8, () => [9, 9, 9, 255])));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file('hero.png'), later, later);
        await js(`ideTest.checkDotExternal(${tabOf(file('hero.png'))})`);
        await until(`ideTest.dotView().state.frames === 1 && ideTest.dotView().state.pix[2][2] === '#090909'`, 5000);
        expect(/다시 읽었습니다/.test(await js('ideTest.output()')), 'no line about the file read again');

        // 도구 → 새 도트 그림: a bad name is refused; the PNG is made (a 12 × 10 picture) and opened
        await js('ideTest.openNewDotModal()');
        await js("document.querySelector('#modal-body input[type=text]').value = 'Bad Name'");
        await js("[...document.querySelectorAll('#modal-actions button')].find((b) => b.textContent === '만들기').click()");
        await until("/이름/.test(document.querySelector('.modal-error').textContent)", 3000);
        await js(`(() => { const m = document.querySelector('#modal-body'); m.querySelector('input[type=text]').value = 'slime'; const n = m.querySelectorAll('input[type=number]'); n[0].value = '12'; n[1].value = '10'; })()`);
        await js("[...document.querySelectorAll('#modal-actions button')].find((b) => b.textContent === '만들기').click()");
        await until(`ideTest.activePath() === ${JSON.stringify(file('slime.png'))} && !!ideTest.dotView().state`, 5000);
        v = await view();
        expect(v.state.w === 12 && v.state.h === 10 && v.state.frames === 1 && !v.state.dirty && v.state.name === 'slime', `the new picture: ${JSON.stringify({ w: v.state.w, h: v.state.h })}`);
        expect(png(file('slime.png')).w === 12, 'the new PNG file');
        // (a single frame with no animation exports the DotMap module)
        await js("ideTest.dotEditor().setColor('L', '#ff00ff')");
        await stroke([[0, 0]]);
        await js(`${button('.sf 내보내기')}.click()`);
        const dm = await until2(() => { const t = fs.readFileSync(file('slime.sf'), 'utf8'); return t.startsWith(DC.HEADER) ? t : null; }, 'slime.sf');
        expect(/px\.DotMap/.test(dm) && /#ff00ff/.test(dm), 'the DotMap module');

        // closing a tab with changes asks (answered yes above); a clean tab closes; nothing is left pending
        await js(`ideTest.closeTab(${tabOf(file('slime.png'))})`);
        await js(`ideTest.closeTab(${tabOf(file('hero.png'))})`);
        v = await view();
        expect(!v.tabs.some((t) => t.path === file('hero.png') || t.path === file('slime.png')) && v.tabs.some((t) => t.kind === 'dot'), 'closing one dot tab closed another');
        await js('ideTest.closeAllTabs()');
        v = await view();
        expect(v.hidden === true && v.tabs.length === 0 && !v.editorHidden, `the dot view is still shown after all tabs closed: ${JSON.stringify({ h: v.hidden, n: v.tabs.length })}`);
        expect((await js('ideTest.errors')).length === 0, `page errors: ${JSON.stringify(await js('ideTest.errors'))}`);
        return 'tab, draw/undo, Ctrl+S + tEXt, frames, animation dialog, reopen, .sf, sheet size, lossy, picture fallback, draft, external change, 새 도트 그림';
      } finally {
        await js('delete window.confirm').catch(() => {});
        for (const name of ['hero', 'slime', 'walk', 'soft', 'photo']) {      // (only this test's drafts: the folder is the user's)
          for (const ext of ['png', 'txt']) {
            try {
              fs.rmSync(path.join(drafts, `${draftKey(file(`${name}.png`))}.${ext}`), { force: true });
            } catch (e) {
              // (not there)
            }
          }
        }
        if (back) {
          await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
        }
      }
    });

    await check('AI /dotmap: agy text_delta paints before result, leaving the chat model unchanged', async () => {
      const proj = path.join(tmp, 'agy-drawing');
      fs.mkdirSync(proj);
      const fake = path.join(tmp, 'drawing-agy.cjs');
      const old = process.env.SOFIA_GEMINI_EXE;
      const back = await js('ideTest.state.folder');
      const before = await js('ideTest.ai().provider');
      fs.writeFileSync(fake, `
        const fs = require('fs');
        if (process.argv.includes('models')) {
          console.log('gemini-4-neon-high\\tNeon High\\ngemini-4-neon-low\\tNeon Low');
          process.exit(0);
        }
        if (!process.argv.includes('gemini-4-neon-low')) process.exit(2);
        const first = '[1,"stage","몸통"]\\n[2,"ellipse","#ff8030",5,7,25,22]';
        const rest = '\\n[3,"stage","눈"]\\n[4,"dots","#020305",9,12]\\n[5,"end"]';
        const out = obj => console.log(JSON.stringify(obj));
        const part = text_delta => out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta } });
        part(first.slice(0, 14));
        part(first.slice(14));
        const timer = setInterval(() => {
          if (!fs.existsSync(__filename + '.continue')) return;
          clearInterval(timer);
          part(rest);
          out({ event: 'result', result: { status: 'SUCCESS', response: first + rest } });
        }, 30);
      `);
      try {
        process.env.SOFIA_GEMINI_EXE = fake;
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await js("ideTest.setAiProvider('gemini', false, false)");
        await js("ideTest.setAiModel('gemini-4-neon-high', false, false)");
        expect(await js("ideTest.aiSend('/dotmap 물고기를 32x32로 그려줘')"), 'agy command not sent');
        await until("ideTest.state.active?.dot?.pic.get(9,12) === '#ff8030'", 6000);
        expect(await js("ideTest.ai().running && document.querySelector('#dot-ai span').textContent.includes('몸통')"), 'missing live stage');
        fs.writeFileSync(fake + '.continue', 'ok');
        await until('!ideTest.ai().running', 7000);
        expect(await js("ideTest.ai().model === 'gemini-4-neon-high' && ideTest.state.active.dot.pic.get(9,12) === '#020305'"), 'wrong model or final point');
        await js('ideTest.dotEditor().undo()');
        await js('ideTest.closeTab(ideTest.state.active)');
      } finally {
        fs.writeFileSync(fake + '.continue', 'ok');
        await js("document.getElementById('btn-ai-stop').click()");
        await until('!ideTest.ai().running', 10000);
        if (old === undefined) delete process.env.SOFIA_GEMINI_EXE;
        else process.env.SOFIA_GEMINI_EXE = old;
        await js('ideTest.aiNew()');
        await js(`ideTest.setAiProvider(${JSON.stringify(before)}, false, false)`);
        if (back) await js(`ideTest.openFolder(${JSON.stringify(back)})`);
      }
    });

    await check('AI /dotmap: stream a 32x32 fish, pause, finish, undo, save and cancel', async () => {
      const { decodePng } = require('./png.js');
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, '도트 그리기');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'dotmap1.png'), 'keep');
      const file = path.join(proj, 'dotmap2.png');
      const fake = path.join(tmp, 'drawing.cjs');
      const old = process.env.SOFIA_CLAUDE_EXE;
      const commands = [
        { op: 'stage', name: '물고기 몸통' },
        { op: 'ellipse', x1: 7, y1: 9, x2: 29, y2: 23, color: '#ff9c40', filled: true },
        { op: 'stage', name: '꼬리와 눈' },
        { op: 'line', x1: 2, y1: 10, x2: 9, y2: 16, color: '#cc4122' },
        { op: 'line', x1: 2, y1: 22, x2: 9, y2: 16, color: '#cc4122' },
        { op: 'line', x1: 2, y1: 10, x2: 2, y2: 22, color: '#cc4122' },
        { op: 'fill', x: 4, y: 16, color: '#f56820' },
        { op: 'ellipse', x1: 21, y1: 12, x2: 25, y2: 16, color: '#ffffff', filled: true },
        { op: 'dots', points: [[23, 14], [24, 14], [23, 15], [24, 15]], color: '#123456' },
        { op: 'end' },
      ].map((op, i) => JSON.stringify({ seq: i + 1, ...op }));
      fs.writeFileSync(fake, `
        const fs = require('fs'), input = fs.readFileSync(0, 'utf8');
        if (!input.includes('32x32') || !input.includes('물고기') || !process.argv.includes('--tools') || process.argv.includes('--resume')) process.exit(2);
        const lines = ${JSON.stringify(commands)};
        const event = e => console.log(JSON.stringify(e));
        const delta = text => event({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
        event({ type: 'system', subtype: 'init', session_id: 'isolated' });
        event({ type: 'stream_event', event: { type: 'message_start', message: { id: 'fish' } } });
        delta(lines[0].slice(0, 7));
        delta(lines[0].slice(7) + '\\n' + lines[1] + '\\n');
        const wait = setInterval(() => {
          if (!fs.existsSync(__filename + '.continue')) return;
          clearInterval(wait);
          event({ type: 'assistant', message: { id: 'fish', content: [{ type: 'text', text: lines.join('\\n') }] } });
          event({ type: 'result', subtype: 'success', result: 'done' });
        }, 30);
      `);
      const draw = `(() => {
        const box = document.getElementById('ai-input');
        box.value = '/dotmap 물고기를 32x32로 그려줘';
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`;
      const pixels = 'ideTest.state.active.dot.pic.pix.filter(Boolean).length';
      try {
        process.env.SOFIA_CLAUDE_EXE = fake;
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await js("ideTest.setAiProvider('claude', false, false)");
        await js(draw);
        await until(`ideTest.state.active?.dot && ${pixels} > 110`, 6000);
        await js("document.querySelector('#dot-ai button').click()");
        const n = await js(pixels);
        await sleep(160);
        expect(n === await js(pixels) && n < 270 && await js('ideTest.ai().running'), 'no intermediate paused frame');
        expect(!fs.existsSync(file) && await js('ideTest.state.active.path') === file, 'disk or target conflict');
        expect(await js('ideTest.dotView().state.w === 32 && ideTest.dotView().state.h === 32'), 'wrong dimensions');
        if (process.env.SOFIA_SELFTEST_SHOT) {
          fs.writeFileSync(path.join(process.env.SOFIA_SELFTEST_SHOT, 'dotmap-progress.png'), (await wc.capturePage()).toPNG());
        }
        fs.writeFileSync(fake + '.continue', 'ok');
        await js("document.querySelector('#dot-ai button').click()");
        await until('!ideTest.ai().running', 8000);
        expect(await js("ideTest.dotView().state.pix[14][23] === '#123456' && ideTest.dotView().state.dirty"), 'final eye missing');
        expect(await js("ideTest.ai().session !== 'isolated' && !ideTest.ai().log.includes('ellipse')"), 'command leaked to chat');
        if (process.env.SOFIA_SELFTEST_SHOT) {
          await sleep(200);
          fs.writeFileSync(path.join(process.env.SOFIA_SELFTEST_SHOT, 'dotmap.png'), (await wc.capturePage()).toPNG());
        }
        await js('ideTest.dotEditor().undo()');
        expect(await js(pixels) === 0, 'drawing not one undo');
        await js('ideTest.dotEditor().redo()');
        expect(await js('ideTest.save(ideTest.state.active)'), 'save failed');
        expect(decodePng(fs.readFileSync(file)).w === 32 && fs.readFileSync(path.join(proj, 'dotmap1.png'), 'utf8') === 'keep', 'wrong saved file');
        await js(draw);
        await until("document.querySelector('#dot-ai') && ideTest.state.active.path.endsWith('dotmap3.png')");
        // with points drawn, the first click only asks again; the second throws the picture away
        await js(`(() => {
          const b = document.querySelector('#dot-ai button:last-child');
          b.click();
          if (b.dataset.armed) {
            if (!document.querySelector('#dot-ai') || b.textContent !== '정말 버릴까요?') throw new Error('cancel did not ask');
            b.click();
          }
        })()`);
        await until('!ideTest.ai().running');
        expect(await js('ideTest.state.active.path') === file && !fs.existsSync(path.join(proj, 'dotmap3.png')), 'cancel left a tab or file');
        await js('ideTest.closeTab(ideTest.state.active)');
      } finally {
        fs.writeFileSync(fake + '.continue', 'ok');
        await js("document.getElementById('btn-ai-stop').click()");
        await until('!ideTest.ai().running', 10000);
        if (old === undefined) delete process.env.SOFIA_CLAUDE_EXE;
        else process.env.SOFIA_CLAUDE_EXE = old;
        await js('ideTest.aiNew()');
        if (back) await js(`ideTest.openFolder(${JSON.stringify(back)})`);
      }
    });

    await check('AI /dotmap improvements: slash autocomplete, unknown cmd warning, zoom during draw, tolerant poly/frame/missing-end, edit & keep-partial', async () => {
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, 'dotmap-plus');
      fs.mkdirSync(proj);
      const fake = path.join(tmp, 'drawing-plus.cjs');
      const logFile = path.join(tmp, 'drawing-plus.log');
      const old = process.env.SOFIA_CLAUDE_EXE;
      fs.writeFileSync(fake, `
        const fs = require('fs');
        const raw = fs.readFileSync(0, 'utf8');
        let mode = 'new';
        let hasImg = false;
        try {
          const j = JSON.parse(raw.trim());
          if (j.message && Array.isArray(j.message.content)) {
            hasImg = j.message.content.some(c => c.type === 'image');
            const txt = j.message.content.find(c => c.type === 'text')?.text || '';
            if (txt.includes('Edit the existing')) mode = 'edit';
            if (txt.includes('부분유지')) mode = 'partial';
          }
        } catch {
          if (raw.includes('Edit the existing')) mode = 'edit';
          if (raw.includes('부분유지')) mode = 'partial';
        }
        fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ mode, hasImg, argv: process.argv.slice(2) }) + '\\n');
        const out = e => console.log(JSON.stringify(e));
        const delta = text => out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
        out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'p1' } } });
        if (mode === 'edit') {
          delta('[1,"stage","수정"]\\n[2,"dot","#00ff00",1,1]\\n');
          const wait = setInterval(() => {
            if (!fs.existsSync(__filename + '.edit')) return;
            clearInterval(wait);
            delta('[3,"end"]\\n');
            out({ type: 'result', subtype: 'success', result: 'ok' });
          }, 30);
        } else if (mode === 'partial') {
          delta('[1,"stage","초안"]\\n[2,"rect","#ff00ff",2,2,10,10]\\n');
          const wait = setInterval(() => {
            if (!fs.existsSync(__filename + '.partial')) return;
            clearInterval(wait);
            out({ type: 'result', subtype: 'success', result: 'ok' });
          }, 30);
        } else {
          // Prose + 3-digit hex + poly + off-by-one + frame copy + intentionally NO [n,"end"]
          delta('그려드릴게요!\\n[1,"stage","삼각형"],\\n[2,"poly","#f80",2,2,14,2,8,16]\\n');
          const wait = setInterval(() => {
            if (!fs.existsSync(__filename + '.go')) return;
            clearInterval(wait);
            delta('[3,"frame","copy"]\\n[4,"stage","프레임2"]\\n[5,"dot","#00f",8,6]\\n[6,"spray","#fff",1,1]\\n완성했습니다!');
            out({ type: 'result', subtype: 'success', result: 'ok' });
          }, 30);
        }
      `);
      try {
        process.env.SOFIA_CLAUDE_EXE = fake;
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await js("ideTest.setAiProvider('claude', false, false)");

        // 1) Slash command autocomplete popup + Tab completion
        await js(`(() => {
          const box = document.getElementById('ai-input');
          box.value = '/d';
          box.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        expect(await js("!document.getElementById('ai-cmd-popup').hidden && document.querySelector('#ai-cmd-popup .ai-cmd-name').textContent === '/dotmap'"), 'slash popup missing');
        await js("document.getElementById('ai-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))");
        expect(await js("document.getElementById('ai-input').value === '/dotmap ' && document.getElementById('ai-cmd-popup').hidden"), 'slash Tab completion failed');

        // 2) Unknown /command warns without starting AI
        expect(!(await js("ideTest.aiSend('/unknowncmd hello')")), 'unknown command should not start AI');
        expect(await js("/알 수 없는 명령/.test(ideTest.ai().log)"), 'unknown command warning missing');
        expect(!fs.existsSync(logFile), 'unknown command invoked AI CLI');

        // 3) Tolerant stream (prose, #f80, poly, off-by-one, frame copy, missing end) + zoom during drawing
        expect(await js("ideTest.aiSend('/dotmap 2x 별 16px 2프레임')"), 'tolerant dotmap not sent');
        await until("ideTest.state.active?.dot?.pic.get(8, 6) === '#ff8800'", 6000);
        const zBefore = await js('ideTest.dotView().state.zoom');
        await js("document.getElementById('dot-canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 200, clientY: 200, bubbles: true, cancelable: true }))");
        const zAfter = await js('ideTest.dotView().state.zoom');
        expect(zAfter > zBefore, `wheel zoom blocked during drawing (${zBefore} -> ${zAfter})`);
        expect(await js("document.querySelectorAll('.dot-ai-chip').length >= 1"), 'stage chips missing');
        fs.writeFileSync(fake + '.go', 'ok');
        await until('!ideTest.ai().running', 7000);
        expect(await js("ideTest.dotView().state.w === 16 && ideTest.dotView().state.h === 16 && ideTest.dotView().state.frames === 2"), 'square px / 2-frame failed');
        expect(await js("ideTest.state.active.dot.pic.frames[1][6 * 16 + 8] === '#0000ff' && /종료 표시 없이 마무리/.test(ideTest.ai().log)"), 'incomplete-end preserve failed');
        expect(await js('/명령 1개 건너뜀.*spray/.test(ideTest.ai().log)'), 'a bad command mid-stream was not skipped with a warning');
        // the two frames are one undo step
        await js('ideTest.dotEditor().undo()');
        expect(await js('ideTest.dotView().state.frames === 1 && ideTest.state.active.dot.pic.pix.filter(Boolean).length === 0'), 'multi-frame drawing not one undo');
        await js('ideTest.dotEditor().redo()');
        expect(await js("ideTest.dotView().state.frames === 2 && ideTest.state.active.dot.pic.frames[1][6 * 16 + 8] === '#0000ff'"), 'multi-frame redo failed');

        // 4) /dotmap edit attaches current canvas PNG and cancels cleanly without closing tab
        const editTabPath = await js('ideTest.state.active.path');
        expect(await js("ideTest.aiSend('/dotmap edit 초록 점 찍기')"), 'dotmap edit not sent');
        await until("ideTest.state.active?.dot?.pic.get(1, 1) === '#00ff00'", 6000);
        await js("document.querySelector('#dot-ai button:last-child').click()");
        await until('!ideTest.ai().running', 6000);
        expect(await js(`ideTest.state.active.path === ${JSON.stringify(editTabPath)} && ideTest.state.active.dot.pic.get(1, 1) === null`), 'edit cancel did not revert or closed tab');
        const logs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        expect(logs.some(l => l.mode === 'edit' && l.hasImg), 'edit mode did not attach current canvas PNG');

        // 5) "여기까지 적용" keeps partial drawing
        expect(await js("ideTest.aiSend('/dotmap 부분유지 16x16')"), 'partial draw not sent');
        await until("ideTest.state.active?.dot?.pic.get(5, 5) === '#ff00ff'", 6000);
        await js("[...document.querySelectorAll('#dot-ai button')].find(b => b.textContent === '여기까지 적용').click()");
        await until('!ideTest.ai().running', 6000);
        expect(await js("ideTest.state.active?.dot?.pic.get(5, 5) === '#ff00ff' && /유지했습니다/.test(ideTest.ai().log)"), 'keep-partial did not preserve drawing');

        while (await js('ideTest.state.tabs.length > 0')) {
          await js('ideTest.closeTab(ideTest.state.active, { force: true })');
        }
        return 'autocomplete, unknown cmd, zoom-in-draw, poly/frame/incomplete-end, edit+attach, keep-partial ok';
      } finally {
        for (const ext of ['.go', '.edit', '.partial']) fs.writeFileSync(fake + ext, 'ok');
        await js("document.getElementById('btn-ai-stop').click()").catch(() => {});
        await until('!ideTest.ai().running', 10000).catch(() => {});
        if (old === undefined) delete process.env.SOFIA_CLAUDE_EXE;
        else process.env.SOFIA_CLAUDE_EXE = old;
        await js('ideTest.aiNew()').catch(() => {});
        if (back) await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
      }
    });

    await check('AI 창: a request to (a stand-in) Claude Code edits and writes files, the tab and the tree follow, resume, 새 대화, stop', async () => {
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, 'ai 시험');
      fs.mkdirSync(proj);
      const main = path.join(proj, 'main.sf');
      fs.writeFileSync(main, 'print(1)\n');
      // the stand-in: its arguments and what it read go to a log; it edits main.sf, writes new.sf, and its answer
      // says a command was refused. 'SLOW' in the request: it waits (to be stopped).
      const fake = path.join(tmp, 'fake-claude.js');
      const logFile = path.join(tmp, 'fake-claude.log');
      fs.writeFileSync(fake, `
const fs = require('fs'), path = require('path');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const r = argv.indexOf('--resume');
  const session = r >= 0 ? argv[r + 1] : 'fake-1';
  const main = path.join(process.cwd(), 'main.sf');
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, input, disk: fs.readFileSync(main, 'utf8') }) + '\\n');
  const m = argv.indexOf('--model');
  out({ type: 'system', subtype: 'init', session_id: session, model: m >= 0 ? 'claude-' + argv[m + 1] + '-test' : 'default' });
  if (input.includes('SLOW')) { setTimeout(() => {}, 60000); return; }
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  for (const t of ['**고쳤', '습니다**: main.sf']) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  }
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '**고쳤습니다**: main.sf' },
    { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: main, old_string: 'x', new_string: 'y' } },
    { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: path.join(process.cwd(), 'new.sf'), content: '' } }] } });
  fs.appendFileSync(main, '-- AI\\n');
  fs.writeFileSync(path.join(process.cwd(), 'new.sf'), 'print(2)\\n');
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }, { type: 'tool_result', tool_use_id: 't2' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 1234, total_cost_usd: 0.0012,
    session_id: session, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'pixel main.sf' } }] });
});
`);
      const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
      process.env.SOFIA_CLAUDE_EXE = fake;
      try {
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await until(`ideTest.state.folder === ${JSON.stringify(proj)}`, 5000);
        // the panel: the toolbar button and Ctrl+Shift+A
        await js("document.getElementById('btn-ai').click()");
        const hidden = await js('ideTest.ai()');
        await js("document.getElementById('btn-ai').click()");
        const shown = await js('ideTest.ai()');
        expect(!hidden.shown && shown.shown && shown.width >= 260, `the panel: ${JSON.stringify([hidden.shown, shown.shown, shown.width])}`);
        // an unsaved edit in the open main.sf: saved before the request
        await js(`ideTest.openFile(${JSON.stringify(main)})`);
        await js("(() => { const m = ideTest.state.active.model; m.pushEditOperations([], [{ range: m.getFullModelRange(), text: 'print(1)\\n-- 편집\\n' }], () => null); })()");
        expect(await js('ideTest.aiSend("공을 빨갛게 해 줘")'), 'not sent');
        await until("!ideTest.ai().running && /✓ 끝/.test(ideTest.ai().log)", 15000);
        const c1 = calls()[0];
        expect(c1 && c1.disk === 'print(1)\n-- 편집\n', `not saved first: ${c1 && JSON.stringify(c1.disk)}`);
        expect(c1.argv.join(' ').includes('--permission-mode acceptEdits') && !c1.argv.includes('--resume'), `arguments: ${c1.argv.join(' ').slice(0, 200)}`);
        const model = await js("document.getElementById('ai-model').textContent");
        expect(c1.argv.join(' ').includes('--model sonnet') && model === 'sonnet-test', `the model: ${model}`);
        expect(c1.input.startsWith('[IDE: 지금 편집기의 파일 main.sf, 커서') && c1.input.endsWith('공을 빨갛게 해 줘'), `the request: ${c1.input}`);
        // the tab read again (not dirty, one Ctrl+Z back), the tree shows the new file, the lines of the panel
        await until("ideTest.state.active.model.getValue().replace(/\\r\\n/g, '\\n') === 'print(1)\\n-- 편집\\n-- AI\\n'", 5000);
        expect(await js('ideTest.state.active.model.getAlternativeVersionId() === ideTest.state.active.saved'), 'the tab is dirty after the AI wrote it');
        await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(path.join(proj, 'new.sf'))})`, 5000);
        const a = await js('ideTest.ai()');
        expect(a.tools.join('|') === '✎ 고침 main.sf|✎ 씀 new.sf', `tools: ${a.tools.join('|')}`);
        expect(/고쳤습니다: main\.sf/.test(a.log) && /막힌 명령: pixel main\.sf/.test(a.log) && /바뀐 파일 2개/.test(a.log), `the log: ${a.log}`);
        expect(await js("document.querySelector('#ai-log .ai-bot strong') !== null"), 'the answer is not Markdown');
        expect(a.session === 'fake-1', `session ${a.session}`);
        await js('ideTest.state.active.model.undo()');
        const undone = await js("ideTest.state.active.model.getValue().replace(/\\r\\n/g, '\\n')");
        await js('ideTest.state.active.model.redo()');
        expect(undone === 'print(1)\n-- 편집\n', `Ctrl+Z: ${JSON.stringify(undone)}`);
        // a click on a tool line opens its file
        await js("[...document.querySelectorAll('#ai-log .ai-tool')][1].click()");
        await until(`ideTest.state.active.path === ${JSON.stringify(path.join(proj, 'new.sf'))}`, 5000);
        // the next request goes on with the conversation; commands allowed: Bash in the rules
        await js("document.getElementById('ai-allow-bash').checked = true");
        await js('ideTest.aiSend("하나 더")');
        await until('!ideTest.ai().running && ideTest.ai().log.split("✓ 끝").length === 3', 15000);
        const c2 = calls()[1];
        const rules = c2.argv[c2.argv.indexOf('--allowedTools') + 1];
        expect(c2.argv.join(' ').includes('--resume fake-1') && /(^|,)Bash(,|$)/.test(rules), `second: ${c2.argv.join(' ').slice(0, 300)}`);
        await js("document.getElementById('ai-allow-bash').checked = false");
        // 새 대화, then a request that is stopped
        await js("document.getElementById('btn-ai-new').click()");
        const fresh = await js('ideTest.ai()');
        expect(fresh.session === null && !/✓ 끝/.test(fresh.log), '새 대화 kept the conversation');
        await js('ideTest.aiSend("SLOW")');
        await until(`ideTest.ai().session === 'fake-1'`, 10000);
        expect(!calls()[2].argv.includes('--resume'), 'a new conversation went on with the old one');
        await js("document.getElementById('btn-ai-stop').click()");
        await until("!ideTest.ai().running && /멈췄습니다/.test(ideTest.ai().log)", 10000);
        return `${calls().length} requests`;
      } finally {
        delete process.env.SOFIA_CLAUDE_EXE;
        await js("document.getElementById('btn-ai-stop').click()").catch(() => {});
        await until('!ideTest.ai().running', 10000).catch(() => {});
        await js("document.getElementById('btn-ai-new').click()").catch(() => {});
        await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
      }
    });

    await check('AI 창: model selector switches Claude ↔ Gemini (gemini CLI and agy stream-json, separate sessions)', async () => {
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, 'ai gemini 시험');
      fs.mkdirSync(proj);
      const main = path.join(proj, 'main.sf');
      fs.writeFileSync(main, 'print(10)\n');

      const fakeGemini = path.join(tmp, 'fake-gemini.js');
      const gemLog = path.join(tmp, 'fake-gemini.log');
      fs.writeFileSync(fakeGemini, `
const fs = require('fs'), path = require('path');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const r = argv.indexOf('--resume');
  const session = r >= 0 ? argv[r + 1] : 'gem-1';
  const main = path.join(process.cwd(), 'main.sf');
  fs.appendFileSync(${JSON.stringify(gemLog)}, JSON.stringify({ argv, input }) + '\\n');
  out({ type: 'init', session_id: session, model: 'gemini-2.5-pro-test' });
  if (input.includes('SLOW')) { setTimeout(() => {}, 60000); return; }
  out({ type: 'message', role: 'assistant', content: 'Gemini가 ', delta: true });
  out({ type: 'message', role: 'assistant', content: '**수정**했습니다.', delta: true });
  out({ type: 'tool_use', tool_id: 'gt1', tool_name: 'edit_file', parameters: { path: 'main.sf' } });
  fs.appendFileSync(main, '-- GEMINI\\n');
  out({ type: 'tool_result', tool_id: 'gt1', status: 'success', output: 'ok' });
  out({ type: 'result', status: 'success', stats: { duration_ms: 850 }, session_id: session });
});
`);

      const fakeAgy = path.join(tmp, 'fake-agy.js');
      const agyLog = path.join(tmp, 'fake-agy.log');
      fs.writeFileSync(fakeAgy, `
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
if (argv[0] === 'models') {
  process.stdout.write([
    'Fetching available models...',
    'gemini-4-neon-high\\tGemini 4 Neon (High)',
    'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)',
    'claude-opus-5-5-high\\tClaude Opus 5.5 (High)',
  ].join('\\n') + '\\n');
  process.exit(0);
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
// like the real agy: the prompt is the value of --print=..., a bare --print followed by a flag is an error, stdin is ignored
const pi = argv.findIndex((a) => a === '--print' || a === '-p' || a.startsWith('--print='));
if (pi < 0 || argv[pi] === '--print' || argv[pi] === '-p') {
  process.stderr.write('Error: --print took "' + (argv[pi + 1] || '') + '" as its prompt, so the intended prompt was left as an argument and ignored.\\n');
  process.exit(2);
}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  const input = argv[pi].slice('--print='.length);
  const m = argv.indexOf('--model');
  const model = m >= 0 ? argv[m + 1] : 'gemini-4-neon-high';
  fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ argv, input }) + '\\n');
  out({ event: 'init', conversation_id: 'agy-1', init: { model } });
  out({ event: 'step_update', step_update: { conversation_id: 'agy-1', step_type: 'tool_call', state: 'DONE',
    tool_call: { id: 'at1', name: 'write_file', input: { Path: path.join(process.cwd(), 'agy.sf') } } } });
  fs.writeFileSync(path.join(process.cwd(), 'agy.sf'), 'print(99)\\n');
  out({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: 'Antigravity 완료', duration_seconds: 0.7 } });
});
`);

      const fakeClaudeHelp = path.join(tmp, 'fake-claude-models.js');
      const claudeLog = path.join(tmp, 'fake-claude-models.log');
      fs.writeFileSync(fakeClaudeHelp, `
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv.includes('--help')) {
  process.stdout.write("  --model <model>  Use an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet')\\n");
  process.exit(0);
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const m = argv.indexOf('--model');
  const model = m >= 0 ? argv[m + 1] : 'sonnet';
  fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv, input }) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: 'cl-m1', model: 'claude-' + model + '-latest' });
  out({ type: 'assistant', message: { id: 'cm1', content: [{ type: 'text', text: 'Opus 응답' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 200, session_id: 'cl-m1' });
});
`);

      const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
      process.env.SOFIA_GEMINI_EXE = fakeGemini;
      process.env.SOFIA_CLAUDE_EXE = fakeClaudeHelp;
      try {
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await until(`ideTest.state.folder === ${JSON.stringify(proj)}`, 5000);
        await js(`ideTest.openFile(${JSON.stringify(main)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(main)}`, 5000);

        const opts = await js("[...document.querySelectorAll('#ai-head #ai-provider option')].map((o) => o.value)");
        expect(opts.join(',') === 'claude,gemini,codex', `selector options: ${opts.join(',')}`);

        // Refresh dynamic models for Claude (--help aliases) and select Opus
        await js('ideTest.refreshAiModels(true)');
        const claudeModels = await js("[...document.querySelectorAll('#ai-model-select option')].map((o) => o.value)");
        expect(claudeModels.includes('sonnet') && claudeModels.includes('opus') && claudeModels.includes('haiku') && claudeModels.includes('fable'),
          `claude models: ${claudeModels.join(',')}`);
        await js("(() => { const s = document.getElementById('ai-model-select'); s.value = 'opus'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).model === 'opus', 'claude model did not switch to opus');
        expect(await js('ideTest.aiSend("opus로 답해 줘")'), 'claude opus request not sent');
        await until("!ideTest.ai().running && /✓ 끝/.test(ideTest.ai().log)", 15000);
        const cm1 = readLog(claudeLog)[0];
        expect(cm1 && cm1.argv.join(' ').includes('--model opus'), `claude opus argv: ${cm1 && cm1.argv.join(' ')}`);
        expect(await js("document.getElementById('ai-model').textContent") === 'opus-latest',
          `claude opus subbar: ${await js("document.getElementById('ai-model').textContent")}`);
        await js("document.getElementById('btn-ai-new').click()");

        // Select Gemini via header dropdown
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'gemini'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).provider === 'gemini', 'provider did not switch to gemini');

        expect(await js('ideTest.aiSend("주석 추가해 줘")'), 'gemini request not sent');
        await until("!ideTest.ai().running && /✓ 끝/.test(ideTest.ai().log)", 15000);

        const g1 = readLog(gemLog)[0];
        expect(g1 && g1.argv.includes('--output-format') && g1.argv.includes('stream-json')
          && g1.argv.includes('--approval-mode') && g1.argv.includes('auto_edit'), `gemini argv: ${g1 && g1.argv.join(' ')}`);
        expect(g1.input.includes('[시스템 안내]') && g1.input.endsWith('주석 추가해 줘'), `gemini stdin: ${g1.input.slice(0, 120)}`);
        expect(await js("document.getElementById('ai-model').textContent") === 'gemini-2.5-pro-test',
          `gemini model label: ${await js("document.getElementById('ai-model').textContent")}`);

        await until("ideTest.state.active.model.getValue().replace(/\\r\\n/g, '\\n') === 'print(10)\\n-- GEMINI\\n'", 5000);
        const a1 = await js('ideTest.ai()');
        expect(a1.session === 'gem-1' && a1.tools.includes('✎ 고침 main.sf') && /Gemini가 수정했습니다/.test(a1.log),
          `gemini result: ${JSON.stringify([a1.session, a1.tools])}`);

        // Follow-up turn resumes gem-1 and uses yolo when allowBash is checked
        await js("document.getElementById('ai-allow-bash').checked = true");
        await js('ideTest.aiSend("이어서 하나 더")');
        await until('!ideTest.ai().running && ideTest.ai().log.split("✓ 끝").length === 3', 15000);
        const g2 = readLog(gemLog)[1];
        expect(g2.argv.includes('--resume') && g2.argv.includes('gem-1') && g2.argv.includes('yolo'),
          `gemini 2nd argv: ${g2.argv.join(' ')}`);
        expect(!g2.input.includes('[시스템 안내]'), 'system prompt should not repeat on resume');
        await js("document.getElementById('ai-allow-bash').checked = false");

        // Switch to Claude and back: sessions stay separate
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'claude'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).provider === 'claude' && (await js('ideTest.ai()')).session === null,
          'switching to claude should not inherit gemini session');
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'gemini'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).session === 'gem-1', 'switching back to gemini lost its session');

        // Also test Antigravity CLI (agy): dynamic `models` discovery (neon, hydrogen) + selecting hydrogen
        await js("document.getElementById('btn-ai-new').click()");
        process.env.SOFIA_GEMINI_EXE = fakeAgy;
        await js('ideTest.refreshAiModels(true)');
        const agyModels = await js("[...document.querySelectorAll('#ai-model-select option')].map((o) => o.value)");
        expect(agyModels.includes('gemini-4-neon-high') && agyModels.includes('gemini-4-hydrogen-high') && !agyModels.some((m) => m.startsWith('claude-')),
          `agy models: ${agyModels.join(',')}`);
        await js("(() => { const s = document.getElementById('ai-model-select'); s.value = 'gemini-4-hydrogen-high'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).model === 'gemini-4-hydrogen-high', 'gemini model did not switch to hydrogen');
        expect(await js('ideTest.aiSend("agy로 파일 만들어 줘")'), 'agy request not sent');
        await until("!ideTest.ai().running && /✓ 끝/.test(ideTest.ai().log)", 15000);
        const ag1 = readLog(agyLog)[0];
        expect(ag1 && ag1.argv.some((a) => a.startsWith('--print=')) && ag1.argv.includes('--mode') && ag1.argv.includes('accept-edits')
          && ag1.argv.join(' ').includes('--model gemini-4-hydrogen-high'),
          `agy argv: ${ag1 && ag1.argv.join(' ')}`);
        expect(ag1.input.includes('[시스템 안내]') && ag1.input.endsWith('agy로 파일 만들어 줘'), `agy prompt: ${ag1.input.slice(0, 120)}`);
        const a2 = await js('ideTest.ai()');
        expect(a2.session === 'agy-1' && a2.tools.includes('✎ 씀 agy.sf') && /Antigravity 완료/.test(a2.log),
          `agy result: ${JSON.stringify([a2.session, a2.tools, a2.log])}`);
        expect(await js("document.getElementById('ai-model').textContent") === 'gemini-4-hydrogen-high',
          `agy model label: ${await js("document.getElementById('ai-model').textContent")}`);

        return 'claude(opus) ↔ gemini(gemini-cli + agy neon/hydrogen)';
      } finally {
        delete process.env.SOFIA_GEMINI_EXE;
        delete process.env.SOFIA_CLAUDE_EXE;
        await js("document.getElementById('btn-ai-stop').click()").catch(() => {});
        await until('!ideTest.ai().running', 10000).catch(() => {});
        await js("ideTest.setAiProvider('claude', false, false)").catch(() => {});
        await js("ideTest.setAiModel('sonnet', false, false)").catch(() => {});
        await js("document.getElementById('btn-ai-new').click()").catch(() => {});
        await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
      }
    });

    await check('AI 창: Codex (codex exec --json): models + reasoning effort from `codex debug models`, edit/command events, resume, sandbox', async () => {
      const back = await js('ideTest.state.folder');
      const proj = path.join(tmp, 'ai codex 시험');
      fs.mkdirSync(proj);
      const main = path.join(proj, 'main.sf');
      fs.writeFileSync(main, 'print(20)\n');
      const fakeCodex = path.join(tmp, 'fake-codex.js');
      const cdxLog = path.join(tmp, 'fake-codex.log');
      fs.writeFileSync(fakeCodex, `
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (argv[0] === 'debug' && argv[1] === 'models') {
  const eff = (...l) => l.map((e) => ({ effort: e, description: e }));
  process.stdout.write(JSON.stringify({ models: [
    { slug: 'gpt-fake-sol', display_name: 'GPT-Fake-Sol', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: eff('low', 'medium', 'high', 'xhigh') },
    { slug: 'gpt-fake-luna', display_name: 'GPT-Fake-Luna', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: eff('low', 'medium') },
    { slug: 'gpt-fake-hidden', display_name: 'Hidden', visibility: 'hide', default_reasoning_level: 'low', supported_reasoning_levels: eff('low') },
  ] }));
  process.exit(0);
}
// like the real one: exec [resume ID] --json ... - , the request on stdin
if (argv[0] !== 'exec' || !argv.includes('--json') || argv[argv.length - 1] !== '-') {
  process.stderr.write('error: unexpected arguments: ' + argv.join(' ') + '\\n');
  process.exit(2);
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const resume = argv[1] === 'resume';
  const session = resume ? argv[argv.length - 2] : 'cdx-1';
  const main = path.join(process.cwd(), 'main.sf');
  fs.appendFileSync(${JSON.stringify(cdxLog)}, JSON.stringify({ argv, input, cwd: process.cwd() }) + '\\n');
  out({ type: 'thread.started', thread_id: session });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Codex가 **수정**합니다.' } });
  out({ type: 'item.started', item: { id: 'item_1', type: 'file_change', changes: [{ path: main, kind: 'update' }], status: 'in_progress' } });
  fs.appendFileSync(main, '-- CODEX\\n');
  out({ type: 'item.completed', item: { id: 'item_1', type: 'file_change', changes: [{ path: main, kind: 'update' }], status: 'completed' } });
  const cmd = '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command ' + "'echo ok'";
  out({ type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: cmd, aggregated_output: '', exit_code: null, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: cmd, aggregated_output: 'ok\\r\\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: '끝냈습니다.' } });
  out({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
});
`);
      const readLog = () => (fs.existsSync(cdxLog) ? fs.readFileSync(cdxLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
      process.env.SOFIA_CODEX_EXE = fakeCodex;
      try {
        await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
        await until(`ideTest.state.folder === ${JSON.stringify(proj)}`, 5000);
        await js(`ideTest.openFile(${JSON.stringify(main)})`);
        await until(`ideTest.activePath() === ${JSON.stringify(main)}`, 5000);

        const opts = await js("[...document.querySelectorAll('#ai-head #ai-provider option')].map((o) => o.value)");
        expect(opts.join(',') === 'claude,gemini,codex', `selector options: ${opts.join(',')}`);
        expect(await js("document.getElementById('ai-effort-select').hidden"), 'the effort selector shows for Claude');
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'codex'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).provider === 'codex', 'provider did not switch to codex');
        expect(!(await js("document.getElementById('ai-effort-select').hidden")), 'the effort selector is hidden for Codex');

        // models and efforts come from `codex debug models` (hidden ones left out)
        await js('ideTest.refreshAiModels(true)');
        const models = await js("[...document.querySelectorAll('#ai-model-select option')].map((o) => o.value)");
        expect(models.join(',') === ',gpt-fake-sol,gpt-fake-luna', `codex models: ${models.join(',')}`);
        await js("(() => { const s = document.getElementById('ai-model-select'); s.value = 'gpt-fake-sol'; s.dispatchEvent(new Event('change')); })()");
        const efforts = await js("[...document.querySelectorAll('#ai-effort-select option')].map((o) => o.value)");
        expect(efforts.join(',') === ',low,medium,high,xhigh', `efforts of sol: ${efforts.join(',')}`);
        await js("(() => { const s = document.getElementById('ai-effort-select'); s.value = 'high'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).effort === 'high', 'effort did not switch to high');

        expect(await js('ideTest.aiSend("주석 하나 달아 줘")'), 'codex request not sent');
        await until("!ideTest.ai().running && /✓ 끝/.test(ideTest.ai().log)", 15000);
        const c1 = readLog()[0];
        const a1 = c1 && c1.argv.join(' ');
        expect(c1 && c1.argv[1] === '--json' && a1.includes('--skip-git-repo-check') && a1.includes('sandbox_mode=workspace-write')
          && a1.includes('approval_policy=never') && a1.includes('-m gpt-fake-sol') && a1.includes('model_reasoning_effort=high')
          && !c1.argv.includes('resume') && c1.argv[c1.argv.length - 1] === '-', `codex argv: ${a1}`);
        expect(c1.input.includes('[시스템 안내]') && c1.input.endsWith('주석 하나 달아 줘') && c1.input.includes('[IDE: 지금 편집기의 파일 main.sf'),
          `codex stdin: ${c1.input.slice(0, 160)}`);
        expect(path.resolve(c1.cwd).toLowerCase() === path.resolve(proj).toLowerCase(), `codex cwd: ${c1.cwd}`);
        await until("ideTest.state.active.model.getValue().replace(/\\r\\n/g, '\\n') === 'print(20)\\n-- CODEX\\n'", 5000);
        const a = await js('ideTest.ai()');
        expect(a.session === 'cdx-1' && a.tools.join('|') === '✎ 고침 main.sf|$ echo ok', `codex result: ${JSON.stringify([a.session, a.tools])}`);
        expect(/Codex가 수정합니다/.test(a.log) && /끝냈습니다/.test(a.log) && /바뀐 파일 1개/.test(a.log), `codex log: ${a.log}`);
        expect(await js("document.getElementById('ai-model').textContent") === 'Codex · gpt-fake-sol · high',
          `codex label: ${await js("document.getElementById('ai-model').textContent")}`);

        // the next request resumes the thread; commands allowed = no sandbox
        await js("document.getElementById('ai-allow-bash').checked = true");
        await js('ideTest.aiSend("이어서")');
        await until('!ideTest.ai().running && ideTest.ai().log.split("✓ 끝").length === 3', 15000);
        const c2 = readLog()[1];
        const a2 = c2.argv.join(' ');
        expect(c2.argv[1] === 'resume' && c2.argv[c2.argv.length - 2] === 'cdx-1' && a2.includes('sandbox_mode=danger-full-access'),
          `codex 2nd argv: ${a2}`);
        expect(!c2.input.includes('[시스템 안내]'), 'system prompt should not repeat on resume');
        await js("document.getElementById('ai-allow-bash').checked = false");

        // a model without the chosen effort drops it; Claude hides the selector and keeps its own session
        await js("(() => { const s = document.getElementById('ai-model-select'); s.value = 'gpt-fake-luna'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).effort === '', 'effort stayed after a model that lacks it');
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'claude'; s.dispatchEvent(new Event('change')); })()");
        expect(await js("document.getElementById('ai-effort-select').hidden") && (await js('ideTest.ai()')).session === null,
          'switching to claude should hide the effort and not inherit the codex thread');
        await js("(() => { const s = document.getElementById('ai-provider'); s.value = 'codex'; s.dispatchEvent(new Event('change')); })()");
        expect((await js('ideTest.ai()')).session === 'cdx-1', 'switching back to codex lost its thread');
        return 'codex: models+efforts, exec --json, resume, sandbox workspace-write ↔ danger-full-access';
      } finally {
        delete process.env.SOFIA_CODEX_EXE;
        await js("document.getElementById('btn-ai-stop').click()").catch(() => {});
        await until('!ideTest.ai().running', 10000).catch(() => {});
        await js("ideTest.setAiProvider('claude', false, false)").catch(() => {});
        await js("ideTest.setAiEffort('', false, false)").catch(() => {});
        await js("document.getElementById('btn-ai-new').click()").catch(() => {});
        await js(`ideTest.openFolder(${JSON.stringify(back)})`).catch(() => {});
      }
    });

    await check('no errors in the page console', async () => {
      const real = pageErrors.filter((m) => !/Autofill\.|DevTools/.test(m));
      const stacks = await js('ideTest.errors');
      expect(real.length === 0, real.slice(0, 5).join(' | ') + ' || ' + (stacks || []).slice(0, 2).join(' || '));
    });
  } finally {
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        break;
      } catch (e) {
        await sleep(250);               // (a process that just ended may still hold a file)
      }
    }
  }
  console.log(`SELFTEST done: ${failures} failed`);
  return failures;
}

module.exports = { run };
