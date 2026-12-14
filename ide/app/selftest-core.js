// The core IDE's own automatic checks: electron app/core-main.js --selftest   (the window stays hidden)
//
// What the IDE does with no plugin at all: the page starts clean, a console project is made and run (AST and C), input()
// and the end of input, an error goes to its line, a program that imports pixel is not run on a host, a Markdown file with
// a picture shows it, and the editor is not lost behind a Markdown view; the activity bar (files, libraries, hosts), and the plugin
// packages: test packages (core/test/fixtures/plugins) are installed or listed, one of them broken, to see that the IDE starts, lists,
// installs and removes them. A host plugin has its own, bigger checks (the pixel host's: sofia-host/hosts/pixel/ide/app/selftest.js,
// run on this IDE with it installed); these run as a process of their own, so nothing a plugin registered is there to help.
//   One line per check: 'SELFTEST ok NAME' or 'SELFTEST FAIL NAME: why'; the exit code is the number of failures.
'use strict';

const { ipcMain } = require('electron');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// a 1 x 1 PNG (for the picture of a Markdown file)
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// ctx: BUNDLED is the runtime the IDE runs on (the Sofia folder of a developer's copy, resources/runtime of the packed program),
// python the Python the IDE runs it with: the command line the output is compared with uses the same two
async function run(win, { SOFIA_ROOT, BUNDLED, python: idePython, core, installDir }) {
  const LAY = core.resolveLayout(BUNDLED || SOFIA_ROOT);
  const wc = win.webContents;
  const pageErrors = [];
  wc.on('console-message', (e) => {
    if (e.level === 'error') {
      pageErrors.push(`${e.message} (${e.sourceId}:${e.lineNumber})`);
    }
  });
  await new Promise((ok) => ipcMain.once('ide:ready', ok));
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
  const python = idePython || process.env.SOFIA_PYTHON || 'python';
  const cli = (file, cwd) => cp.execFileSync(python, ['-X', 'utf8', LAY.astRunPy, file],
    { cwd, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) }).toString().replace(/\r\n/g, '\n');
  // the program's output in the panel: between the first line (▶) and the last (■ ...)
  const body = async () => {
    const lines = (await js('ideTest.output()')).replace(/\r\n/g, '\n').split('\n');
    const from = lines.findIndex((l) => l.startsWith('▶')) + 1;
    const to = lines.findIndex((l) => l.startsWith('■'));
    return lines.slice(from, to < 0 ? undefined : to).filter((l) => !l.startsWith('(')).join('\n') + '\n';
  };
  const runEnded = () => until("ideTest.state.run === null && /■ /.test(ideTest.output())", 60000);

  let failures = 0;
  const check = async (name, f) => {
    try {
      const note = await f();
      console.log(`SELFTEST ok ${name}${note ? ` (${note})` : ''}`);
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

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia core 시험 '));
  const proj = path.join(tmp, '코어 프로젝트');
  const main = path.join(proj, 'main.sf');
  const open = (file) => js(`ideTest.openFile(${JSON.stringify(file)})`);
  try {
    await check('core: the page starts with no plugin: no pixel tabs, menus, buttons, channels or examples', async () => {
      expect(await js('SofiaIde.plugins.length') === 0, 'a plugin is registered');
      expect(await js('window.sofia.plugin.channels.length') === 0, 'a plugin channel is open');
      const bridge = await js("Object.keys(window.sofia).filter((k) => /^(dot|comp|shape|pixel|readAudio)/.test(k))");
      expect(bridge.length === 0, `the preload has plugin methods: ${bridge}`);
      const hooks = await js("Object.keys(ideTest).filter((k) => /^(dot|ani|shape|image|audio|zoomImage|openNew(Dot|Shape|Ani))/.test(k))");
      expect(hooks.length === 0, `ideTest has plugin hooks: ${hooks}`);
      const menus = await js("[...document.querySelectorAll('#menubar-items .menu-trigger')].map((b) => b.dataset.menu)");
      expect(JSON.stringify(menus) === JSON.stringify(['file', 'edit', 'run', 'view', 'examples', 'help']), `the menus: ${menus}`);
      const parts = await js("['btn-new-dot', 'btn-new-ani', 'image-view', 'audio-view', 'shape-view', 'dot-view', 'comp-view'].filter((id) => document.getElementById(id))");
      expect(parts.length === 0, `the page has pixel parts: ${parts}`);
      const kinds = await js('Object.keys(ideTest.state.examples).filter((k) => Array.isArray(ideTest.state.examples[k]))');
      expect(JSON.stringify(kinds) === '["sofia"]', `the example kinds: ${kinds}`);
      await until('!!ideTest.state.langApi');
      expect(await js("Object.keys(ideTest.state.langApi.modules).includes('math') && !('pixel' in ideTest.state.langApi.modules)"), 'the completion list is not the standard library alone');
      await js(`ideTest.openNewProjectModal(${JSON.stringify(tmp)})`);
      const radios = await js("[...document.querySelectorAll('input[name=\"sofia-project-tpl\"]')].map((r) => r.value)");
      await js('ideTest.closeModal()');
      expect(JSON.stringify(radios) === '["console"]', `the new project kinds: ${radios}`);
      await js("window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD', key: 'D', ctrlKey: true, shiftKey: true, bubbles: true }))");
      await sleep(200);
      expect(await js("document.getElementById('modal-backdrop').hidden"), 'Ctrl+Shift+D opens something');
      expect(await js("window.sofia.pixelApi === undefined && window.sofia.dotOpen === undefined"), 'the page can ask for pixel');
      const refused = await js("window.sofia.plugin.invoke('dot:open', 'x.png').then(() => 'answered', (e) => String(e.message))");
      expect(/not open/.test(refused), `a pixel channel was not refused: ${refused}`);
    });

    await check('core: Help > About shows the SofiaScript runtime version', async () => {
      const version = require('./plugin-remote.js').runtimeVersion(LAY.coreRoot);
      expect(version, 'the runtime version is missing');
      await js(`document.querySelector('[data-menu="help"]').click()`);
      await js(`document.querySelector('[data-menu-item="help.about"]').click()`);
      const lines = await js("[...document.querySelectorAll('#modal-body > div > div')].map((el) => el.textContent)");
      await js('ideTest.closeModal()');
      expect(lines.includes(`SofiaScript v${version}`), `About: ${lines}`);
      return version;
    });

    await check('core: a new console project; F5 (AST) and Ctrl+F5 (C) print what the command line prints', async () => {
      const r = await js(`ideTest.createNewProject(${JSON.stringify(tmp)}, '코어 프로젝트')`);
      expect(r && !r.error, `the project was not made: ${JSON.stringify(r)}`);
      expect(await js('ideTest.state.folder') === proj && await js('ideTest.state.project') === main, 'the folder or main.sf is not open');
      fs.writeFileSync(main, "-- 코어\nprint('합', 1 + 2)\nprint('곱', 6 * 7)\n");
      await open(main);
      await js("ideTest.run('file')");
      await runEnded();
      const want = cli(main, proj);
      expect(await body() === want, `AST ${JSON.stringify((await body()).slice(0, 120))} != CLI ${JSON.stringify(want.slice(0, 120))}`);
      expect(/\[AST/.test(await js('ideTest.output()')), 'not run by the AST interpreter');
      if (!fs.existsSync(LAY.cExe)) {
        return 'AST only: no C build';
      }
      await js("ideTest.run('c')");
      await runEnded();
      expect(/\[C 실행기\]/.test(await js('ideTest.output()')), 'not run by the C runner');
      expect(await body() === want, `C ${JSON.stringify((await body()).slice(0, 120))} differs`);
      return 'AST and C';
    });

    await check('AI: paste, drop, choose, remove and send images through the CLI', async () => {
      const fake = path.join(tmp, 'test-claude.cjs');
      const previous = process.env.SOFIA_CLAUDE_EXE;
      const png = PNG_1X1.toString('base64');
      fs.writeFileSync(fake, `
        const fs = require('fs');
        fs.writeFileSync(__filename + '.json', JSON.stringify({ args: process.argv, input: fs.readFileSync(0, 'utf8') }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
      `);
      try {
        process.env.SOFIA_CLAUDE_EXE = fake;
        await js("ideTest.setAiProvider('claude', false, false)");
        await js(`(() => {
          const box = document.getElementById('ai-input');
          const choose = document.getElementById('ai-image-files');
          const dt = new DataTransfer();
          const bytes = Uint8Array.from(atob('${png}'), c => c.charCodeAt(0));
          dt.items.add(new File([bytes], '그림.png', {type:'image/png'}));
          box.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
          box.dispatchEvent(new DragEvent('drop', {dataTransfer:dt, bubbles:true, cancelable:true}));
          const fileList = new DataTransfer();
          fileList.items.add(new File([bytes], '사진.PNG'));
          choose.files = fileList.files;
          choose.dispatchEvent(new Event('change'));
        })()`);
        await until("document.querySelectorAll('#ai-images img').length === 3", 5000);
        await js("document.querySelector('#ai-images button').click()");
        expect(await js("document.getElementById('ai-input').dispatchEvent(new ClipboardEvent('paste', {clipboardData:new DataTransfer(), bubbles:true, cancelable:true}))"), 'text paste intercepted');
        process.env.SOFIA_CLAUDE_EXE = fake + '.missing';
        expect(!(await js('ideTest.aiSend()')), 'started a missing CLI');
        expect(await js("document.querySelectorAll('#ai-images img').length === 2"), 'lost draft images');
        process.env.SOFIA_CLAUDE_EXE = fake;
        expect(await js('ideTest.aiSend()'), 'image-only request did not start');
        await until('!ideTest.ai().running');
        const { args, input } = JSON.parse(fs.readFileSync(fake + '.json', 'utf8'));
        const content = JSON.parse(input).message.content;
        expect(args[args.indexOf('--input-format') + 1] === 'stream-json', 'wrong CLI input format');
        expect(content.length === 3 && content.slice(0, 2).every((b) => b.type === 'image' && b.source.data === png && b.source.media_type === 'image/png'), 'wrong image blocks');
        expect(content[2].text.includes('첨부한 그림'), 'no image-only prompt');
        expect(await js("document.getElementById('ai-images').hidden && document.querySelectorAll('.ai-sent-images img').length === 2"), 'wrong sent thumbnails');
      } finally {
        if (previous === undefined) {
          delete process.env.SOFIA_CLAUDE_EXE;
        } else {
          process.env.SOFIA_CLAUDE_EXE = previous;
        }
        await js('ideTest.aiNew()');
      }
    });

    await check('core: input() gets a line typed in the input box, then the end of input', async () => {
      const file = path.join(proj, 'ask.sf');
      fs.writeFileSync(file, "let a = input('이름? ')\nprint('안녕', a)\nprint('다음', input())\n");
      await open(file);
      await js("ideTest.run('file')");
      await until("/이름\\? /.test(ideTest.output())");
      await js("ideTest.typeInput('소피아')");
      await until('/안녕 소피아/.test(ideTest.output())');
      await js('window.sofia.eof()');
      await runEnded();
      expect(/다음 nil/.test(await js('ideTest.output()')), 'no "다음 nil"');
    });

    await check('core: an error is marked and the problem goes to its line', async () => {
      const file = path.join(proj, 'oops.sf');
      fs.writeFileSync(file, "print('먼저')\nlet broken = nope + 1\nprint('나중')\n");
      await open(file);
      await js("ideTest.run('file')");
      await runEnded();
      const problems = await js('ideTest.state.problems');
      const p = problems.find((x) => x.file === file);
      expect(p, `no problem in oops.sf: ${JSON.stringify(problems)}`);
      expect(p.line === 1, `the problem is on line ${p.line + 1}, not 2`);
      expect((await js(`ideTest.markers(${JSON.stringify(file)})`)).length >= 1, 'no marker in the editor');
      await open(main);
      await js(`ideTest.goToProblem(${problems.indexOf(p)})`);
      expect(await js('ideTest.activePath()') === file && await js('ideTest.editor().getPosition().lineNumber') === 2, 'the problem did not open its line');
      return `line 2: ${p.message}`;
    });

    await check('core: a program that imports pixel is not run on a host (this IDE has none)', async () => {
      const file = path.join(proj, 'game.sf');
      fs.writeFileSync(file, "import pixel as px\nprint('창은 없다')\n");
      await open(file);
      await js("ideTest.run('file')");
      await runEnded();
      const out = await js('ideTest.output()');
      expect(/\[AST/.test(out) && !/호스트|게임 창/.test(out), `it ran on a host: ${JSON.stringify(out.slice(-200))}`);
      expect(/pixel/.test(out), 'the error does not name the module');
      expect(await js('ideTest.state.run') === null, 'the run did not end');
    });

    await check('core: a Markdown file shows its picture, and the editor is back for a .sf tab; closing all tabs clears the Markdown bar', async () => {
      const png = path.join(proj, 'pic.png');
      const md = path.join(proj, 'doc.md');
      fs.writeFileSync(png, PNG_1X1);
      fs.writeFileSync(md, '# 제목\n\n![그림](pic.png)\n\n끝\n');
      await open(md);
      await js('ideTest.setMdView(true)');
      await until("(() => { const i = document.querySelector('#md-view img'); return !!i && i.src.startsWith('data:image/png') && i.naturalWidth === 1; })()", 10000);
      expect(await js("!document.getElementById('md-view').hidden && document.getElementById('editor').hidden"), 'the Markdown view is not alone');
      await open(main);
      const seen = await js(`(() => ({
        editorHidden: document.getElementById('editor').hidden, mdHidden: document.getElementById('md-view').hidden,
        barHidden: document.getElementById('md-bar').hidden, width: document.getElementById('editor').getBoundingClientRect().width }))()`);
      expect(!seen.editorHidden && seen.mdHidden && seen.barHidden && seen.width > 200, `after a .sf tab: ${JSON.stringify(seen)}`);
      await open(md);
      await js('ideTest.setMdView(true)');
      await js('window.confirm = () => true');
      await js('ideTest.closeAllTabs()');
      const gone = await js(`({ tabs: ideTest.state.tabs.length, bar: document.getElementById('md-bar').hidden,
        view: document.getElementById('md-view').hidden, editor: document.getElementById('editor').hidden })`);
      expect(gone.tabs === 0 && gone.bar && gone.view && !gone.editor, `after closing all: ${JSON.stringify(gone)}`);
    });

    await check('core: a PNG in the tree has no editor of its own here, and is not opened as text', async () => {
      await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
      await until("[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path.endsWith('pic.png'))", 5000);
      const row = await js("(() => { const r = [...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path.endsWith('pic.png')); return { title: r.title }; })()");
      expect(!row.title, `the tree says what a click on a PNG does: ${row.title}`);
      await js("[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path.endsWith('pic.png')).click()");
      await sleep(500);
      expect(await js("ideTest.state.tabs.every((t) => !t.path.endsWith('pic.png'))"), 'a tab was opened for the PNG');
    });

    await check('AI: dropping a tree image attaches a copy and a new chat clears it', async () => {
      await js(`(() => {
        const row = [...document.querySelectorAll('#tree .row')].find(r => r.dataset.path.endsWith('pic.png'));
        const drag = { dataTransfer: new DataTransfer(), bubbles: true, cancelable: true };
        row.dispatchEvent(new DragEvent('dragstart', drag));
        document.getElementById('ai-panel').dispatchEvent(new DragEvent('drop', drag));
        row.dispatchEvent(new DragEvent('dragend', drag));
      })()`);
      await until(`document.querySelector('#ai-images img')?.alt === 'pic.png'`, 5000);
      expect(fs.readFileSync(path.join(proj, 'pic.png')).equals(PNG_1X1), 'source image changed');
      await js('ideTest.aiNew()');
      expect(await js("document.getElementById('ai-images').hidden"), 'image left in new chat');
    });

    await check('core: selecting a file in the tree and pressing F2 renames it inline and updates open tabs', async () => {
      const oldFile = path.join(proj, 'old_name.sf');
      const newFile = path.join(proj, 'new_name.sf');
      fs.writeFileSync(oldFile, "print('rename ok')\n", 'utf8');
      await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
      await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(oldFile)})`, 5000);
      await js(`[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(oldFile)}).click()`);
      await until(`ideTest.activePath() === ${JSON.stringify(oldFile)}`, 5000);
      const isSelected = await js(`[...document.querySelectorAll('#tree .row')].find((r) => r.dataset.path === ${JSON.stringify(oldFile)}).classList.contains('selected')`);
      expect(isSelected, 'clicked tree row did not get .selected');

      // Press F2 -> inline input appears with basename selected before extension, Escape cancels
      await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', code: 'F2', bubbles: true, cancelable: true }))");
      await until("document.querySelector('#tree .tree-rename-input') !== null", 3000);
      const selInfo = await js("(() => { const i = document.querySelector('#tree .tree-rename-input'); return { val: i.value, s: i.selectionStart, e: i.selectionEnd }; })()");
      expect(selInfo.val === 'old_name.sf' && selInfo.s === 0 && selInfo.e === 8, `unexpected rename selection: ${JSON.stringify(selInfo)}`);
      await js("document.querySelector('#tree .tree-rename-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))");
      await until("document.querySelector('#tree .tree-rename-input') === null", 3000);
      expect(fs.existsSync(oldFile), 'Escape should not rename the file');

      // Press F2 again -> type new name and Enter -> renames file on disk, updates tree and open tab
      await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', code: 'F2', bubbles: true, cancelable: true }))");
      await until("document.querySelector('#tree .tree-rename-input') !== null", 3000);
      await js("(() => { const i = document.querySelector('#tree .tree-rename-input'); i.value = 'new_name.sf'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })); })()");
      await until(`ideTest.activePath() === ${JSON.stringify(newFile)}`, 5000);
      expect(!fs.existsSync(oldFile) && fs.existsSync(newFile), 'file was not renamed on disk');
      expect(fs.readFileSync(newFile, 'utf8') === "print('rename ok')\n", 'renamed file contents changed');
      await until(`[...document.querySelectorAll('#tree .row')].some((r) => r.dataset.path === ${JSON.stringify(newFile)} && r.classList.contains('selected'))`, 5000);

      // Duplicate name rejection leaves renamed file intact
      const dupOk = await js(`ideTest.renameInTree(${JSON.stringify(newFile)}, 'main.sf')`);
      expect(!dupOk && fs.existsSync(newFile), 'duplicate rename should fail safely');
      await js('ideTest.closeAllTabs()');
    });

    // ---- the activity bar and the plugin packages. The checks run with the test packages of core/test/fixtures/plugins:
    // demo (installed: a host and a library), broken (installed, but its code throws), extra (listed, not installed)
    const sideShown = () => js(`(() => { const s = ideTest.sideView(); const on = [...document.querySelectorAll('#activitybar .ab-btn.on')].map((b) => b.dataset.view);
      const visible = ['files', 'libs', 'hosts'].filter((v) => !document.getElementById('view-' + v).hidden);
      return { view: s.view, shown: s.shown, sidebarHidden: document.getElementById('sidebar').hidden, on, visible }; })()`);
    const bar = (view) => js(`document.querySelector('#activitybar [data-view="${view}"]').click()`);

    await check('core: the activity bar at the far left has a button for each view of the sidebar; a click shows the view, a click on the shown one folds the sidebar', async () => {
      const views = await js("[...document.querySelectorAll('#activitybar .ab-btn')].map((b) => b.dataset.view)");
      expect(JSON.stringify(views) === '["files","libs","hosts"]', `the buttons: ${views}`);
      const g = await js(`(() => { const r = (id) => document.getElementById(id).getBoundingClientRect(); const a = r('activitybar');
        return { left: a.left, width: a.width, right: a.right, top: a.top, bottom: a.bottom, sidebarLeft: r('sidebar').left, centerLeft: r('center').left,
          statusTop: r('status').top, menuBottom: r('menubar').bottom }; })()`);
      expect(g.left === 0 && Math.abs(g.width - 48) < 0.5, `the bar is at ${g.left}, ${g.width} wide`);
      expect(Math.abs(g.sidebarLeft - g.right) <= 1 && g.centerLeft > g.right, `the sidebar is not right of the bar: ${JSON.stringify(g)}`);
      expect(g.bottom <= g.statusTop + 1 && g.top >= g.menuBottom, `the bar does not fill the height between the toolbar and the status bar: ${JSON.stringify(g)}`);
      let s = await sideShown();
      expect(s.view === 'files' && s.shown && JSON.stringify(s.on) === '["files"]' && JSON.stringify(s.visible) === '["files"]', `at the start: ${JSON.stringify(s)}`);
      await bar('libs');
      s = await sideShown();
      expect(s.view === 'libs' && s.shown && JSON.stringify(s.on) === '["libs"]' && JSON.stringify(s.visible) === '["libs"]', `the library view: ${JSON.stringify(s)}`);
      await bar('hosts');
      s = await sideShown();
      expect(s.view === 'hosts' && JSON.stringify(s.on) === '["hosts"]' && JSON.stringify(s.visible) === '["hosts"]', `the host view: ${JSON.stringify(s)}`);
      await bar('hosts');
      s = await sideShown();
      expect(s.sidebarHidden && !s.shown && s.on.length === 0, `a click on the shown view's button did not fold the sidebar: ${JSON.stringify(s)}`);
      await bar('libs');
      s = await sideShown();
      expect(!s.sidebarHidden && s.view === 'libs' && JSON.stringify(s.on) === '["libs"]', `a button did not open the folded sidebar: ${JSON.stringify(s)}`);
      await js('ideTest.toggleSidebar()');                       // Ctrl+B folds it, and the view stays
      s = await sideShown();
      expect(s.sidebarHidden && s.view === 'libs' && s.on.length === 0, `Ctrl+B: ${JSON.stringify(s)}`);
      await js('ideTest.toggleSidebar()');
      await bar('files');
      s = await sideShown();
      expect(!s.sidebarHidden && s.view === 'files' && JSON.stringify(s.visible) === '["files"]', `back to the files: ${JSON.stringify(s)}`);
      const wide = await js("document.getElementById('editor').getBoundingClientRect().width");
      expect(wide > 200, `the editor is ${wide} wide with the bar`);
    });

    await check('core: an installed plugin that is broken does not stop the start: the Host view says why and it can be removed; a working one is loaded', async () => {
      await bar('hosts');
      await until("document.querySelectorAll('#hosts-body .card[data-plugin]').length >= 3", 8000);
      const cards = await js("[...document.querySelectorAll('#hosts-body .card[data-plugin]')].map((c) => ({ id: c.dataset.plugin, state: c.dataset.state, text: c.textContent }))");
      const by = (id) => cards.find((c) => c.id === id);
      expect(by('demo') && by('demo').state === 'installed' && /Demo 실행기/.test(by('demo').text) && /demo\.kit/.test(by('demo').text), `demo: ${JSON.stringify(by('demo'))}`);
      expect(by('broken') && by('broken').state === 'error' && /고장 난 플러그인입니다/.test(by('broken').text), `broken: ${JSON.stringify(by('broken'))}`);
      expect(by('extra') && by('extra').state === 'available' && /Extra 실행기/.test(by('extra').text), `extra: ${JSON.stringify(by('extra'))}`);
      expect(await js("!document.getElementById('hosts-restart') && !document.querySelector('#activitybar [data-view=\"hosts\"]').classList.contains('attn')"), 'a restart is asked for before anything changed');
      // the host of the working plugin is known to the run core: a program that imports it goes to its runner (whose tool is not there)
      const file = path.join(proj, 'demo.sf');
      fs.writeFileSync(file, "import demo\nprint('on the demo host')\n");
      await open(file);
      await js("ideTest.run('file')");
      await until("/demo-tool/.test(ideTest.output())", 10000);       // (no run starts: the answer is that the tool of the host is missing)
      const out = await js('ideTest.output()');
      expect(/실행 도구를 찾지 못했습니다/.test(out) && !/\[AST/.test(out.split('실행 도구')[1] || ''), `the demo host did not take the program: ${JSON.stringify(out.slice(-300))}`);
    });

    await check('core: install and remove: kept at once, a restart is asked for (and does nothing in the checks); cancelling or removing a broken one needs none', async () => {
      const press = (id, label) => js(`(() => { const b = [...document.querySelectorAll('#hosts-body .card[data-plugin="${id}"] button')].find((x) => x.textContent === ${JSON.stringify(label)});
        if (b) { b.click(); } return !!b; })()`);
      const stateOf = (id) => js(`(() => { const c = document.querySelector('#hosts-body .card[data-plugin="${id}"]'); return c ? c.dataset.state : null; })()`);
      const waitState = (id, want) => until(`(() => { const c = document.querySelector('#hosts-body .card[data-plugin="${id}"]'); return !!c && c.dataset.state === ${JSON.stringify(want)}; })()`, 5000);
      const restartShown = () => js("!!document.getElementById('hosts-restart') && document.querySelector('#activitybar [data-view=\"hosts\"]').classList.contains('attn')");
      expect(await press('extra', '설치'), 'extra has no install button');
      await waitState('extra', 'adding');
      expect(await restartShown(), 'installing did not ask for a restart');
      expect(await js("(async () => { const r = await ideTest.restartIde(); return r.restarting === false && r.test === true; })()"), 'a restart was done in a run of the checks');
      expect(await press('extra', '설치 취소'), 'no cancel button');
      await waitState('extra', 'available');
      expect(!(await restartShown()), 'a cancelled install still asks for a restart');
      expect(await press('demo', '제거'), 'demo has no remove button');
      await waitState('demo', 'removing');
      expect(await restartShown(), 'removing did not ask for a restart');
      expect(await press('demo', '제거 취소'), 'no cancel button for the removal');
      await waitState('demo', 'installed');
      expect(!(await restartShown()), 'a cancelled removal still asks for a restart');
      expect(await press('broken', '제거'), 'broken has no remove button');
      await waitState('broken', 'available');
      expect(!(await restartShown()), 'removing a plugin that was not loaded asks for a restart');
      expect(await stateOf('demo') === 'installed', 'demo changed');
      const refused = await js("window.sofia.packages.install('nope')");
      expect(refused && /설치할 수 있는 플러그인이 아닙니다/.test(refused.error), `an unknown package was taken: ${JSON.stringify(refused)}`);
      await press('broken', '설치');                                // (back as it was, for what follows)
      await waitState('broken', 'error');
    });

    await check('core: the Host view lists the hosts of the catalog (here one served on this PC), downloads one, checks it and installs it; a file that does not match is refused, one that needs a newer sofia-script cannot be installed', async () => {
      const http = require('http');
      const crypto = require('crypto');
      const R = require('./plugin-remote.js');
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const zipOf = (id, version) => R.makeZip([
        { name: `${id}/` },
        { name: `${id}/sofia-plugin.json`, data: JSON.stringify({ id, name: `${id} 호스트`, version, description: '내려받은 시험용 플러그인', main: 'main.js' }) },
        { name: `${id}/main.js`, data: `exports.createPlugin = () => ({ id: '${id}' });\n` },
      ]);
      const good = zipOf('fetched', '1.0.0');
      const bad = Buffer.from(good);
      bad[bad.length - 40] ^= 0xff;                               // (same size, another SHA-256)
      const served = { '/fetched-1.0.0.zip': good, '/tampered-1.0.0.zip': bad, '/later-1.0.0.zip': good, '/demo-9.0.0.zip': good };
      let catalogText = '';
      const server = http.createServer((req, res) => {
        const body = req.url === '/catalog.json' ? Buffer.from(catalogText) : served[req.url];
        res.writeHead(body ? 200 : 404, body ? { 'content-length': body.length } : {});
        res.end(body || '');
      });
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      const base = `http://127.0.0.1:${server.address().port}/`;
      const entry = (id, version, requires = '1.0.0') => ({
        id, name: `${id} 호스트`, version, description: '시험용', platform: R.platformId(), requires: { 'sofia-script': requires },
        url: `${base}${id}-${version}.zip`, sha256: sha(good), size: good.length,
      });
      catalogText = JSON.stringify({ format: 1, packages: [entry('fetched', '1.0.0'), entry('tampered', '1.0.0'), entry('later', '1.0.0', '99.0.0'), entry('demo', '9.0.0')] });
      const remoteCards = () => js("[...document.querySelectorAll('#hosts-body .card[data-remote]')].map((c) => ({ id: c.dataset.remote, action: c.dataset.action, text: c.textContent, disabled: c.querySelector('button').disabled }))");
      const leftovers = () => (fs.existsSync(installDir) ? fs.readdirSync(installDir) : []);
      process.env.SOFIA_PLUGIN_CATALOG = `${base}catalog.json`;
      try {
        await bar('hosts');
        await js('ideTest.refreshHostsView({ refresh: true })');
        await until("document.querySelectorAll('#hosts-body .card[data-remote]').length === 3", 8000);
        let cards = await remoteCards();
        const by = (id) => cards.find((c) => c.id === id);
        expect(by('fetched') && by('fetched').action === 'install' && /내려받아 설치/.test(by('fetched').text) && !by('fetched').disabled, `fetched: ${JSON.stringify(by('fetched'))}`);
        expect(by('later') && by('later').disabled && /99\.0\.0 이상이 필요/.test(by('later').text), `later: ${JSON.stringify(by('later'))}`);
        expect(!by('demo'), 'a package of this PC (a developer\'s folder) is offered for download');
        // a file that is not the catalog's: refused, nothing written
        await js("ideTest.downloadHost('tampered')");
        await until("/SHA-256/.test((document.querySelector('#hosts-body .card[data-remote=\"tampered\"] .card-err') || {}).textContent || '')", 8000);
        expect(leftovers().length === 0, `a refused download left ${leftovers()}`);
        // the right one: unpacked into the plugin folder, installed, taken at the next start
        await js("ideTest.downloadHost('fetched')");
        await until("(() => { const c = document.querySelector('#hosts-body .card[data-plugin=\"fetched\"]'); return !!c && c.dataset.state === 'adding'; })()", 8000);
        expect(fs.existsSync(path.join(installDir, 'fetched', 'sofia-plugin.json')), 'the package is not in the plugin folder');
        expect(JSON.stringify(leftovers()) === '["fetched"]', `the plugin folder holds ${leftovers()}`);
        cards = await remoteCards();
        expect(!by('fetched') && by('tampered'), `after the download the catalog offers ${cards.map((c) => c.id)}`);
        expect(await js("!!document.getElementById('hosts-restart')"), 'no restart is asked for');
        // (back as it was: not installed, the folder stays)
        await js("[...document.querySelectorAll('#hosts-body .card[data-plugin=\"fetched\"] button')].find((b) => b.textContent === '설치 취소').click()");
        await until("(() => { const c = document.querySelector('#hosts-body .card[data-plugin=\"fetched\"]'); return !!c && c.dataset.state === 'available'; })()", 5000);
        return `offered ${cards.length + 1}, fetched installed, tampered refused`;
      } finally {
        delete process.env.SOFIA_PLUGIN_CATALOG;
        await new Promise((ok) => server.close(ok));
      }
    });

    await check('core: the Lib view lists the libraries of the plugins loaded, installs one into the open project, and keeps those of an uninstalled plugin waiting', async () => {
      await bar('libs');
      await js(`ideTest.openFolder(${JSON.stringify(proj)})`);
      const card = (name) => `document.querySelector('#libs-body .card[data-lib="${name}"]')`;
      await until(`!!${card('demo.kit')} && !!${card('extra.tools')}`, 8000);
      expect(await js(`${card('demo.kit')}.dataset.state`) === 'available', 'demo.kit is not offered');
      expect(await js(`${card('extra.tools')}.dataset.state`) === 'needs-plugin' && await js(`/Extra 플러그인/.test(${card('extra.tools')}.textContent)`), 'extra.tools does not wait for its plugin');
      expect(!fs.existsSync(path.join(proj, 'lib', 'demokit')), 'the library is in the project before it was installed');
      const press = (name, label) => js(`(() => { const b = [...${card(name)}.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (b) { b.click(); } return !!b; })()`);
      expect(await press('demo.kit', '설치'), 'demo.kit has no install button');
      await until(`${card('demo.kit')}.dataset.state === 'inproject'`, 8000);
      expect(fs.existsSync(path.join(proj, 'lib', 'demokit', 'kit.txt')), 'lib/demokit/kit.txt was not copied');
      expect(/lib\/demokit/.test(await js('ideTest.output()')) && /import lib\.demokit as kit/.test(await js('ideTest.output()')), 'the output does not say where it is or how to use it');
      // installing again asks first
      expect(await press('demo.kit', '다시 설치'), 'no button to install again');
      await until("!document.getElementById('modal-backdrop').hidden", 5000);
      expect(await js("[...document.querySelectorAll('#modal-actions button')].some((b) => b.textContent === '덮어쓰기')"), 'the overwrite question is not asked');
      await js("[...document.querySelectorAll('#modal-actions button')].find((b) => b.textContent === '덮어쓰기').click()");
      await until("document.getElementById('modal-backdrop').hidden", 5000);
      expect(await js(`${card('demo.kit')}.dataset.state`) === 'inproject', 'the card lost its state');
      // the button of a library that waits for its plugin goes to the Host view
      expect(await press('extra.tools', '플러그인 설치하러 가기'), 'no button to the plugin');
      expect((await sideShown()).view === 'hosts', 'the button did not show the Host view');
      await bar('files');
    });

    await check('core: the toolbar is made of groups, each with a grip: dragging a grip or ←/→ on it moves the group, the order of last time comes back, 툴바 순서 초기화 puts it back; what a plugin puts in the toolbar goes into a group of its own', async () => {
      const order = () => js('ideTest.toolbarOrder()');
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const first = ['file', 'run', 'view', 'ai'];
      expect(same(await order(), first) && same(await js('ideTest.toolbarFirst()'), first), `the first order: ${await order()}`);
      const grips = await js("[...document.querySelectorAll('#toolbar > .tb-group')].map((g) => g.firstElementChild.className + ':' + g.getAttribute('aria-label'))");
      expect(same(grips, ['tb-grip:파일', 'tb-grip:실행', 'tb-grip:보기', 'tb-grip:AI']), `the grips: ${grips}`);
      expect(await js("document.querySelectorAll('#toolbar .tb-sep').length") === 0, 'separator elements are left');
      // ←/→ on a grip
      await js("(() => { const g = document.querySelector('#toolbar > [data-group=file] > .tb-grip'); g.focus(); g.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()");
      expect(same(await order(), ['run', 'file', 'view', 'ai']), `→ on the file grip: ${await order()}`);
      await js("document.querySelector('#toolbar > [data-group=file] > .tb-grip').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))");
      expect(same(await order(), ['run', 'view', 'ai', 'file']), `End on the file grip: ${await order()}`);
      expect(await js("document.activeElement === document.querySelector('#toolbar > [data-group=file] > .tb-grip')"), 'the grip lost the focus');
      // dragging the grip of the AI group to the left of the run group, then the run group past the view group
      const drag = (id, to) => js(`(() => {
        const grip = document.querySelector('#toolbar > [data-group="${id}"] > .tb-grip');
        const r = grip.getBoundingClientRect();
        const t = document.querySelector('#toolbar > [data-group="${to.group}"]').getBoundingClientRect();
        const x = ${to.side === 'left' ? 't.left + 2' : 't.right - 2'};
        const ev = (type, cx) => grip.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, buttons: 1, clientX: cx, clientY: r.top + 5, bubbles: true }));
        ev('pointerdown', r.left + 3);
        const dragging = document.querySelector('#toolbar > [data-group="${id}"]').classList.contains('tb-dragging');
        ev('pointermove', (r.left + x) / 2);
        ev('pointermove', x);
        ev('pointerup', x);
        return dragging && !document.querySelector('#toolbar .tb-dragging') && !document.getElementById('toolbar').classList.contains('tb-arranging');
      })()`);
      expect(await drag('ai', { group: 'run', side: 'left' }), 'the group was not marked while dragged, or still is');
      expect(same(await order(), ['ai', 'run', 'view', 'file']), `the AI group dragged before the run group: ${await order()}`);
      await drag('run', { group: 'view', side: 'right' });
      expect(same(await order(), ['ai', 'view', 'run', 'file']), `the run group dragged past the view group: ${await order()}`);
      expect(await js("document.getElementById('target').previousElementSibling.dataset.group === 'file'"), 'the note at the right is not last');
      // the menu item, and back to the first order
      const resetItem = () => js("(() => { ideTest.openMenu('view'); const b = document.querySelector('#menu-dropdown [data-menu-item=\"view.toolbarReset\"]'); const r = b ? !b.disabled : null; ideTest.closeMenu(); return r; })()");
      expect(await resetItem() === true, 'the reset item is not offered when the order is changed');
      await js('ideTest.resetToolbarOrder()');
      expect(same(await order(), first), `after the reset: ${await order()}`);
      expect(await resetItem() === false, 'the reset item is offered in the first order');
      // the order of last time: ids not there now are passed over, groups not in it keep their first places
      await js("ideTest.arrangeToolbar(['ai', 'plugin:gone', 'view'])");
      expect(same(await order(), ['file', 'run', 'ai', 'view']), `the order of last time: ${await order()}`);
      await js('ideTest.resetToolbarOrder()');
      // a plugin that puts buttons beside the AI button (as pixel 0.1.0 does) and between the groups: they go into its group
      const adopted = await js(`(() => {
        const before = new Set(document.querySelectorAll('#toolbar *'));
        document.getElementById('btn-ai').insertAdjacentHTML('beforebegin', '<button id="btn-fake-1" class="tb-btn">하나</button><button id="btn-fake-2" class="tb-btn">둘</button>');
        document.getElementById('target').insertAdjacentHTML('beforebegin', '<button id="btn-fake-3" class="tb-btn">셋</button>');
        ideTest.adoptToolbarParts({ id: 'fake', name: '가짜' }, before);
        const g = document.querySelector('#toolbar > [data-group="plugin:fake"]');
        return { order: ideTest.toolbarOrder(), label: g && g.getAttribute('aria-label'),
          inside: g ? [...g.children].map((e) => e.id || e.className) : [],
          ai: [...document.querySelector('#toolbar > [data-group=ai]').children].map((e) => e.id || e.className) };
      })()`);
      expect(same(adopted.order, ['file', 'run', 'view', 'plugin:fake', 'ai']), `with the plugin's group: ${adopted.order}`);
      expect(adopted.label === '가짜' && same(adopted.inside, ['tb-grip', 'btn-fake-1', 'btn-fake-2', 'btn-fake-3']), `the plugin's group: ${adopted.label} ${adopted.inside}`);
      expect(same(adopted.ai, ['tb-grip', 'btn-ai']), `the AI group: ${adopted.ai}`);
      expect(await js("ideTest.moveToolbarGroup('plugin:fake', 0) && ideTest.toolbarOrder()[0] === 'plugin:fake'"), 'the plugin group did not move');
      await js("document.querySelector('#toolbar > [data-group=\"plugin:fake\"]').remove()");
      expect(same(await order(), first), `after the fake plugin: ${await order()}`);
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
