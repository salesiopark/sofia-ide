// Sofia IDE, the page: the folder tree, the editor tabs (Monaco), the output and problems panel, the keys.
// Files and runs go through window.sofia (preload.js) to the main process.
/* global window, document, require, monaco, SofiaLanguage */
'use strict';

(function () {
  const S = window.sofia;
  const $ = (id) => document.getElementById(id);
  const LINE_END_PREF = 0;          // monaco.editor.EndOfLinePreference.TextDefined: keep the file's line ends

  const state = {
    folder: null,           // the folder opened
    project: null,          // its main.sf, when it has one
    mdLast: false,          // a .md tab was last left in 보기 (true) or 편집: the next one opens so
    tabs: [],               // { path, model, saved, bom, el, view }
    active: null,
    selectedTreePath: null, // the row currently selected in #tree (for F2 rename & keyboard nav)
    run: null,              // { id, runner, name, rel, rootDir } while a run goes on
    runId: 0,               // the newest run: output of an older one is not shown
    problems: [],           // { file, line, severity, message }
    grammar: null,
    versions: {},
    examples: { sofia: [] },            // by kind: the core's and each plugin's (main.js listExamples)
    showToolbar: true,
    showSidebar: true,
    sideView: 'files',      // the view of the sidebar: files, libs or hosts (the activity bar at the far left)
    showAi: true,           // the AI panel at the right (settings: aiOpen)
    showPanel: true,
    wordWrap: false,
    fontSize: 14,
    minimap: true,
    stdApi: null,                      // the standard library for completion (stdlib-api.json)
    recentFolders: [],                  // the File menu's recent folders, the last opened first (main.js)
    langApi: null,                      // the two together (sofia-complete.js joinApis)
  };
  let editor = null;

  // ---------------------------------------------------------------- output panel

  const MAX_OUTPUT = 400000;
  function appendOutput(text, kind) {
    const out = $('output');
    const atEnd = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;
    const span = document.createElement('span');
    if (kind && kind !== 'stdout') {
      span.className = kind;
    }
    span.textContent = text;
    out.appendChild(span);
    while (out.textContent.length > MAX_OUTPUT && out.firstChild) {
      out.removeChild(out.firstChild);
    }
    if (atEnd) {
      out.scrollTop = out.scrollHeight;
    }
  }

  function clearOutput() {
    $('output').textContent = '';
  }

  function showPanel(name) {
    if (!state.showPanel) {
      setPanelVisible(true);
    }
    for (const b of document.querySelectorAll('#panel-tabs button')) {
      b.classList.toggle('on', b.dataset.tab === name);
    }
    $('output-wrap').hidden = name !== 'output';
    $('problems').hidden = name !== 'problems';
  }

  // ---------------------------------------------------------------- problems and markers

  function rel(file) {
    if (state.folder && (file.startsWith(state.folder + '\\') || file.startsWith(state.folder + '/'))) {
      return file.slice(state.folder.length + 1).split('\\').join('/');
    }
    return file;
  }

  const dirnameOf = (file) => file.slice(0, Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')));

  function markersFor(file) {
    return state.problems.filter((p) => p.file === file).map((p) => ({
      severity: p.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
      message: p.message,
      startLineNumber: p.line + 1,
      startColumn: 1,
      endLineNumber: p.line + 1,
      endColumn: 1000,
      source: 'sofia',
    }));
  }

  function setProblems(list) {
    state.problems = list;
    for (const t of state.tabs) {
      if (t.model) {
        monaco.editor.setModelMarkers(t.model, 'sofia', markersFor(t.path));
      }
    }
    const box = $('problems');
    box.textContent = '';
    list.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = `problem ${p.severity}`;
      row.dataset.index = String(i);
      row.textContent = p.message;
      const where = document.createElement('span');
      where.className = 'where';
      where.textContent = `${rel(p.file)}:${p.line + 1}`;
      row.appendChild(where);
      row.addEventListener('click', () => goToProblem(i));
      box.appendChild(row);
    });
    $('problem-count').textContent = list.length > 0 ? String(list.length) : '';
  }

  async function goToProblem(i) {
    const p = state.problems[i];
    if (p && (await openFile(p.file))) {
      editor.revealLineInCenter(p.line + 1);
      editor.setPosition({ lineNumber: p.line + 1, column: 1 });
      editor.focus();
    }
  }

  // ---------------------------------------------------------------- tabs

  // A tab holds a text file (t.model, Monaco), or what a plugin's tab kind makes of a file (an image t.image, a sound
  // t.audio, a shape t.shape ...: no model). The kinds and the file handlers are the plugins' (below, "the plugins").
  const tabKinds = [];                  // { id, field, show, isDirty?, save?, saveAlways?, onClose?, afterClose?, beforeUnload?, onFocus?, refocus?, status?, reload? }
  const fileHandlers = [];              // { id, test(file, opts), open(file, opts), title? }: the first that claims a file opens it (title: the tree's tip for it)
  const projectTemplates = [{ id: 'console', label: '콘솔 (main.sf)' }];    // the new-project dialog's kinds; the plugins add theirs
  const runNotes = {};                  // a runner's id -> a line the output gets when a run on it begins (a game's window)
  const aiPromptExamples = [];          // what a request to the AI may look like, as the plugins say (the empty AI window shows them)
  const aiCommands = new Map();
  const shortcutHelp = [];              // [key, what it does]: the rows the plugins' shortcuts add to the help (after Ctrl+B / Ctrl+J)
  const hostApis = [];                  // { module, prefix, api }: a host's module for completion, joined to the standard library's
  const editorReadyHooks = [];          // run when the editor has been made (boot): a plugin may read what it needs then
  const testHooks = {};                 // what a plugin adds to window.ideTest (selftest.js)
  const kindOf = (t) => tabKinds.find((k) => t[k.field]) || null;
  const isDirty = (t) => {
    const k = kindOf(t);
    if (k && k.isDirty) {
      return k.isDirty(t);
    }
    return !!t.model && t.model.getAlternativeVersionId() !== t.saved;
  };
  const textTab = () => !!(state.active && state.active.model);
  // every view of the kinds shows tab t (null: hides them all)
  const showKinds = (t) => {
    for (const k of tabKinds) {
      k.show(t);
    }
  };
  function languageOf(file) {
    const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
    return { sf: 'sofia', json: 'json', md: 'markdown', py: 'python', js: 'javascript', txt: 'plaintext' }[ext] || 'plaintext';
  }

  function renderTabs() {
    const bar = $('tabs');
    bar.textContent = '';
    for (const t of state.tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (t === state.active ? ' active' : '') + (isDirty(t) ? ' dirty' : '');
      el.title = t.path;
      const name = document.createElement('span');
      name.textContent = t.path.slice(t.path.lastIndexOf('\\') + 1);
      const close = document.createElement('span');
      close.className = 'close';
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(t);
      });
      el.append(name, close);
      el.addEventListener('click', () => activate(t));
      bar.appendChild(el);
    }
    $('welcome').hidden = state.tabs.length > 0;
    const lowSel = state.selectedTreePath ? state.selectedTreePath.toLowerCase() : null;
    for (const row of document.querySelectorAll('#tree .row')) {
      row.classList.toggle('active', !!state.active && row.dataset.path === state.active.path);
      row.classList.toggle('selected', !!lowSel && row.dataset.path.toLowerCase() === lowSel);
    }
    updateTarget();
  }

  function activate(t) {
    if (state.active && state.active !== t && state.active.model) {
      if (!state.active.mdView) {
        state.active.view = editor.saveViewState();
      }
      mdLeave(state.active);
    }
    state.active = t;
    if (t.model) {
      showKinds(null);
      editor.setModel(t.model);
      if (t.view) {
        editor.restoreViewState(t.view);
      }
      showMd(t);
      if (!t.mdView) {
        editor.focus();
      }
    } else {
      editor.setModel(null);
      showMd(null);
      showKinds(t);                     // the view of the tab's kind covers the editor; the views of the others hide
    }
    renderTabs();
    updateStatus();
  }

  // Opens a file in a tab (or shows its tab). Returns the tab, or null when it could not be read.
  // A plugin's file handler that claims the file opens it (opts.asText: a file the handlers would take opens as text).
  async function openFile(file, opts = {}) {
    for (const h of fileHandlers) {
      if (h.test(file, opts)) {
        return h.open(file, opts);
      }
    }
    const have = state.tabs.find((t) => t.path === file);
    if (have) {
      activate(have);
      return have;
    }
    const r = await S.read(file);
    if (r.error) {
      appendOutput(`${file}: ${r.error}\n`, 'stderr');
      return null;
    }
    const model = monaco.editor.createModel(r.text, languageOf(file), monaco.Uri.file(file));
    if (!/[\r\n]/.test(r.text)) {
      model.setEOL(monaco.editor.EndOfLineSequence.LF);   // a new file: LF, as the Sofia files are
    }
    const t = { path: file, model, saved: model.getAlternativeVersionId(), bom: r.bom, view: null };
    if (MD_RE.test(file)) {
      t.mdView = state.mdLast;           // a Markdown file opens the way the last one was left (edit or view)
    }
    model.onDidChangeContent(() => {
      // the marks of the last run are about the old text
      if (state.problems.some((p) => p.file === file)) {
        monaco.editor.setModelMarkers(model, 'sofia', []);
      }
      renderTabs();
    });
    monaco.editor.setModelMarkers(model, 'sofia', markersFor(file));
    state.tabs.push(t);
    activate(t);
    return t;
  }

  // ---------------------------------------------------------------- Markdown: edit or view (Ctrl+Shift+V)

  // A .md tab shows a bar with 편집 / 보기. 보기 draws the text (unsaved edits too) with marked, cleaned by
  // DOMPurify; Sofia code blocks are coloured as in the editor. Each top-level block knows its first line, so the
  // two keep their place when switched, and a double click in the view edits that block. Links: #heading in the
  // page, http(s) in the browser, a relative path opens in the IDE (a .md in 보기). Pictures are read from disk.
  const MD_RE = /\.(md|markdown)$/i;
  const isMd = (t) => !!(t && t.model && MD_RE.test(t.path));
  const mdShown = { tab: null, version: 0 };     // what #md-body holds now

  function dirOf(file) {
    return file.slice(0, file.lastIndexOf('\\'));
  }

  // path p (/ or \, with . and ..) from the folder dir; a drive path stays as it is
  function resolvePath(dir, p) {
    const parts = (/^[a-zA-Z]:[\\/]/.test(p) ? [] : dir.split('\\')).concat(p.split(/[\\/]+/));
    const out = [];
    for (const seg of parts) {
      if (seg === '' || seg === '.') {
        continue;
      }
      if (seg === '..') {
        if (out.length > 1) {
          out.pop();
        }
      } else {
        out.push(seg);
      }
    }
    return out.join('\\');
  }

  function decodeHref(h) {
    try {
      return decodeURIComponent(h);
    } catch (e) {
      return h;
    }
  }

  // GitHub's heading anchors: lower case, no punctuation, each space a '-' (a repeated one gets -1, -2 ...)
  function slugOf(text, used) {
    const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
    let slug = base;
    for (let n = 1; used.has(slug); n++) {
      slug = `${base}-${n}`;
    }
    used.add(slug);
    return slug;
  }

  // on...= in a tag of the document's own HTML renamed before any parsing: Chromium reports a broken CSP rule for
  // such an attribute as soon as it is parsed, even in DOMPurify's inert document (nothing runs; DOMPurify removes
  // the rest). marked escapes '<' in text and code, so only real tags match.
  function unhandle(html) {
    let out = html;
    for (let was = ''; was !== out;) {
      was = out;
      out = out.replace(/(<[a-zA-Z][^>]*?[\s/])on([a-zA-Z]+\s*=)/g, '$1data-off-on$2');
    }
    return out;
  }

  function renderMd(t) {
    const box = $('md-body');
    const tokens = marked.lexer(t.model.getValue());
    const parts = [];
    let line = 1;
    for (const tok of tokens) {
      if (tok.type !== 'space') {
        const html = DOMPurify.sanitize(unhandle(marked.parser(Object.assign([tok], { links: tokens.links }))));
        parts.push(`<div class="md-block" data-line="${line}">${html}</div>`);
      }
      line += (tok.raw.match(/\n/g) || []).length;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = parts.join('');
    const used = new Set();
    for (const h of tpl.content.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      h.id = `md-${slugOf(h.textContent, used)}`;        // (md-: never the id of a part of the IDE)
    }
    for (const img of tpl.content.querySelectorAll('img[src]')) {
      const src = img.getAttribute('src');
      if (!/^(data:|https?:)/i.test(src)) {
        img.dataset.src = src;                           // (read from disk below, not from the IDE's folder)
        img.removeAttribute('src');
      }
    }
    box.replaceChildren(tpl.content);
    box.style.fontSize = `${state.fontSize}px`;
    mdShown.tab = t;
    mdShown.version = t.model.getAlternativeVersionId();
    for (const img of box.querySelectorAll('img[data-src]')) {
      S.readImage(resolvePath(dirOf(t.path), decodeHref(img.dataset.src.split('#')[0]))).then((r) => {
        if (r && r.dataUrl) {
          img.src = r.dataUrl;
        }
      }).catch(() => { /* (a picture that cannot be read stays empty) */ });
    }
    for (const code of box.querySelectorAll('pre > code')) {
      const m = /language-(\S+)/.exec(code.className);
      if (m && ['sofia', 'sf', 'lua'].includes(m[1].toLowerCase())) {
        monaco.editor.colorize(code.textContent.replace(/\n$/, ''), 'sofia', { tabSize: 4 }).then((html) => {
          code.innerHTML = html;
        });
      }
    }
  }

  // the bar and the view for tab t (null, or not .md: both hidden)
  function showMd(t) {
    const md = isMd(t);
    const viewing = md && !!t.mdView;
    $('md-bar').hidden = !md;
    $('md-view').hidden = !viewing;
    if (!md) {
      $('editor').hidden = false;       // (the editor was hidden under a Markdown view; a plugin's view hides it again when it is shown)
      return;
    }
    $('editor').hidden = viewing;
    $('md-name').textContent = t.path.slice(t.path.lastIndexOf('\\') + 1);
    $('btn-md-edit').classList.toggle('on', !viewing);
    $('btn-md-view').classList.toggle('on', viewing);
    if (viewing) {
      if (mdShown.tab !== t || mdShown.version !== t.model.getAlternativeVersionId()) {
        renderMd(t);
        $('md-view').scrollTop = t.mdScroll || 0;
      }
    } else {
      editor.layout();
    }
  }

  // leaving tab t for another: its place in the view is kept
  function mdLeave(t) {
    if (isMd(t) && t.mdView && mdShown.tab === t) {
      t.mdScroll = $('md-view').scrollTop;
    }
  }

  // the first line of the block at the top of the view
  function mdTopLine() {
    const top = $('md-view').getBoundingClientRect().top;
    for (const b of $('md-body').querySelectorAll('.md-block')) {
      if (b.getBoundingClientRect().bottom > top + 4) {
        return Number(b.dataset.line);
      }
    }
    return 1;
  }

  function mdScrollToLine(line) {
    const view = $('md-view');
    let at = null;
    for (const b of $('md-body').querySelectorAll('.md-block')) {
      if (Number(b.dataset.line) > line) {
        break;
      }
      at = b;
    }
    view.scrollTop = at ? view.scrollTop + at.getBoundingClientRect().top - view.getBoundingClientRect().top - 8 : 0;
  }

  function mdScrollToAnchor(name) {
    const el = document.getElementById(`md-${decodeHref(name).toLowerCase()}`);
    if (el && $('md-body').contains(el)) {
      el.scrollIntoView({ block: 'start' });
      return true;
    }
    return false;
  }

  // on: 보기, off: 편집 (line: the line to put the cursor on). False when the tab is not Markdown.
  function setMdView(on, line = null) {
    const t = state.active;
    if (!isMd(t)) {
      return false;
    }
    state.mdLast = on;
    if (!!t.mdView === on) {
      return true;
    }
    if (on) {
      const ranges = editor.getVisibleRanges();
      const top = ranges.length ? ranges[0].startLineNumber : 1;
      t.view = editor.saveViewState();
      t.mdView = true;
      mdShown.tab = null;                  // (drawn again: the text may have changed)
      showMd(t);
      mdScrollToLine(top);
      $('md-view').focus();
    } else {
      const at = line || mdTopLine();
      t.mdScroll = $('md-view').scrollTop;
      t.mdView = false;
      showMd(t);
      if (line) {
        editor.setPosition({ lineNumber: line, column: 1 });
        editor.revealLineNearTop(line);
      } else {
        editor.setScrollTop(editor.getTopForLineNumber(at));
      }
      editor.focus();
    }
    renderTabs();
    updateStatus();
    return true;
  }

  function toggleMdView() {
    const t = state.active;
    return isMd(t) ? setMdView(!t.mdView) : false;
  }

  async function mdLinkClick(e) {
    const a = e.target.closest('a[href]');
    if (!a) {
      return;
    }
    e.preventDefault();
    const href = a.getAttribute('href');
    if (href.startsWith('#')) {
      mdScrollToAnchor(href.slice(1));
      return;
    }
    if (/^(https?|mailto):/i.test(href)) {
      S.openExternal(href);
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-zA-Z]:[\\/]/.test(href)) {
      return;                                     // (another kind of address: nothing)
    }
    const [p, frag] = href.split('#');
    const file = resolvePath(dirOf(state.active.path), decodeHref(p));
    const t = await openFile(file);
    if (t && frag && isMd(t)) {
      setMdView(true);
      mdScrollToAnchor(frag);
    }
  }

  async function save(t) {
    if (t && t._moving) {
      return false;                     // BUG-16: do not write to old path while moveInTree is moving this tab
    }
    const kind = kindOf(t);
    if (kind && kind.save) {
      return kind.save(t);              // a kind's own saving (the editors write what waits)
    }
    if (!t.model) {
      return true;                      // an image tab: nothing to save
    }
    const r = await S.write(t.path, t.model.getValue(LINE_END_PREF), t.bom);
    if (r.error) {
      appendOutput(`저장하지 못했습니다: ${t.path}: ${r.error}\n`, 'stderr');
      showPanel('output');
      return false;
    }
    t.saved = t.model.getAlternativeVersionId();
    renderTabs();
    return true;
  }

  async function saveAll() {
    for (const t of state.tabs) {
      const kind = kindOf(t);
      if (kind && kind.saveAlways) {
        if (!(await save(t))) {
          return false;
        }
      } else if (isDirty(t) && !(await save(t))) {
        return false;
      }
    }
    return true;
  }

  async function closeTab(t, opts = {}) {
    if (!t || t._closing || !state.tabs.includes(t)) {
      return false;
    }
    const force = !!opts.force;
    if (!force && t._moving) {
      return false;                     // BUG-16: do not close a tab while moveInTree is relocating it
    }
    t._closing = true;
    try {
      const kind = kindOf(t);
      // BUG-06: auto-save editors (saveAlways) flush pending changes BEFORE checking isDirty
      if (!force && kind && kind.saveAlways && kind.save) {
        await kind.save(t);
      }
      if (!state.tabs.includes(t)) {
        return true;
      }
      if (!force && isDirty(t) && !window.confirm(`${t.path}\n\n저장하지 않은 변경이 있습니다. 저장하지 않고 닫을까요?`)) {
        return false;
      }
      if (kind && kind.onClose) {
        await kind.onClose(t);          // (an editor writes what waits, or drops what the user chose to drop)
      }
      const i = state.tabs.indexOf(t);
      if (i >= 0) {
        state.tabs.splice(i, 1);
      }
      if (state.active === t) {
        state.active = null;
        const next = state.tabs[i] || state.tabs[i - 1];
        if (next) {
          activate(next);
        } else {
          editor.setModel(null);
          showMd(null);
          showKinds(null);
        }
      }
      if (mdShown.tab === t) {
        mdShown.tab = null;
      }
      if (t.model) {
        t.model.dispose();
      }
      if (kind && kind.afterClose) {
        kind.afterClose(t);             // (a sound's blob URL is let go)
      }
      renderTabs();
      updateStatus();
      return true;
    } finally {
      t._closing = false;
    }
  }

  // ---------------------------------------------------------------- folder tree

  let treeRenaming = false;

  function selectTreePath(p) {
    state.selectedTreePath = p || null;
    const lowSel = state.selectedTreePath ? state.selectedTreePath.toLowerCase() : null;
    for (const row of document.querySelectorAll('#tree .row')) {
      row.classList.toggle('selected', !!lowSel && row.dataset.path.toLowerCase() === lowSel);
    }
  }

  function findTreeRow(targetPath) {
    if (!targetPath) {
      return null;
    }
    const want = targetPath.toLowerCase();
    return [...document.querySelectorAll('#tree .row')]
      .find((r) => r.offsetParent !== null && r.dataset.path.toLowerCase() === want) || null;
  }

  function getRenameTargetPath() {
    if (!state.folder || !state.showSidebar || state.sideView !== 'files') {
      return null;
    }
    const selRow = findTreeRow(state.selectedTreePath);
    if (selRow) {
      return selRow.dataset.path;
    }
    if (state.active) {
      const actRow = findTreeRow(state.active.path);
      if (actRow) {
        return actRow.dataset.path;
      }
    }
    return null;
  }

  // `open`: the folders (paths) to show opened, for a refresh that keeps what the user had opened
  async function renderDir(dir, box, depth, open = null) {
    const entries = await S.list(dir);
    box.textContent = '';
    if (entries.error) {
      return;
    }
    const lowSel = state.selectedTreePath ? state.selectedTreePath.toLowerCase() : null;
    for (const e of entries) {
      const row = document.createElement('div');
      row.className = 'row'
        + (e.dir && e.name === 'build' ? ' generated' : '')
        + (e.name.endsWith('.sf') ? ' sf' : '')
        + (lowSel && e.path.toLowerCase() === lowSel ? ' selected' : '');
      row.style.paddingLeft = `${6 + depth * 14}px`;
      row.dataset.path = e.path;
      row.draggable = true;                  // (a drag onto a folder moves it: initTreeDrag)
      const twisty = document.createElement('span');
      twisty.className = 'twisty';
      twisty.textContent = e.dir ? '▸' : '';
      row.append(twisty, document.createTextNode(e.name));
      box.appendChild(row);
      if (e.dir) {
        row.dataset.dir = '1';
        const kids = document.createElement('div');
        kids.hidden = true;
        box.appendChild(kids);
        if (open && open.has(e.path)) {
          kids.hidden = false;
          twisty.textContent = '▾';
          await renderDir(e.path, kids, depth + 1, open);
        }
        row.addEventListener('click', async () => {
          if (row.classList.contains('renaming')) {
            return;
          }
          selectTreePath(e.path);
          kids.hidden = !kids.hidden;
          twisty.textContent = kids.hidden ? '▸' : '▾';
          if (!kids.hidden) {
            await renderDir(e.path, kids, depth + 1);
          }
        });
      } else {
        row.addEventListener('click', () => {
          if (row.classList.contains('renaming')) {
            return;
          }
          selectTreePath(e.path);
          openFile(e.path);
        });
        const claimed = fileHandlers.find((h) => h.test(e.name, {}));
        if (claimed && claimed.title) {
          row.title = claimed.title;       // (what a click opens it in, when the handler says)
        }
      }
    }
  }

  // ---- moving and renaming in the tree: shared safe relocation (BUG-14 / BUG-16 / BUG-17)

  async function relocateInTree(from, performFs, labels) {
    // BUG-16: serialize moves/renames to prevent re-entrant path/tab races
    if (state._moving) {
      return false;
    }
    state._moving = true;
    const locked = [];
    const unlockTab = (t) => {
      if (!t || !t._moving) {
        return;
      }
      t._moving = false;
      const kind = kindOf(t);
      if (kind && kind.setMoving) {
        kind.setMoving(t, false);
      }
    };
    const editSeqOf = (t) => {
      const kind = kindOf(t);
      if (kind && kind.editSeq) {
        return kind.editSeq(t);
      }
      return t && t.model ? t.model.getAlternativeVersionId() : 0;
    };
    try {
      const low = (p) => p.toLowerCase();
      const affected = state.tabs.filter((t) => low(t.path) === low(from) || low(t.path).startsWith(`${low(from)}\\`));
      const activePath = state.active && affected.includes(state.active) ? state.active.path : null;
      // BUG-17: only save tabs that actually have pending changes (saveAlways or dirty);
      // never trigger format-conversion writes on unedited interlaced/oversized PNGs during move/rename
      for (const t of affected) {
        if (!state.tabs.includes(t)) {
          continue;
        }
        const kind = kindOf(t);
        if ((kind && kind.saveAlways) || isDirty(t)) {
          if (!(await save(t))) {
            appendOutput(`${labels.aborted}: ${t.path}를 저장하지 못했습니다.\n`, 'stderr');
            showPanel('output');
            return false;
          }
        }
      }
      // BUG-14: check remaining dirty/incomplete tabs and handle user cancel BEFORE mutating disk
      const stillOpen = affected.filter((t) => state.tabs.includes(t));
      const confirmedDiscard = new Set();
      for (const t of stillOpen) {
        if (isDirty(t)) {
          if (!window.confirm(`${t.path}\n\n저장하지 않은 변경이 있습니다. ${labels.confirmDiscard}`)) {
            return false;
          }
          confirmedDiscard.add(t);
        }
      }
      // BUG-16: lock affected tabs before disk rename so auto-save/draft/close cannot race with the old path,
      // and snapshot edit sequence so edits made during await are preserved instead of discarded
      const snapBefore = new Map();
      for (const t of stillOpen) {
        snapBefore.set(t, editSeqOf(t));
        t._moving = true;
        locked.push(t);
        const kind = kindOf(t);
        if (kind && kind.setMoving) {
          kind.setMoving(t, true);
        }
      }
      const r = await performFs();
      if (r.error) {
        appendOutput(`${labels.failed}: ${r.error}\n`, 'stderr');
        showPanel('output');
        return false;
      }
      if (r.unchanged) {
        return true;
      }
      const now = (p) => r.path + p.slice(from.length);
      const reopenPaths = [];
      let keptActiveTab = null;
      for (const t of stillOpen) {
        if (!state.tabs.includes(t)) {
          unlockTab(t);
          continue;
        }
        const oldPath = t.path;
        const newPath = now(oldPath);
        const kind = kindOf(t);
        const editedDuringMove = isDirty(t) && (!confirmedDiscard.has(t) || editSeqOf(t) !== snapBefore.get(t));
        if (editedDuringMove) {
          if (kind && kind.repath) {
            kind.repath(t, newPath);
            t.path = newPath;
            unlockTab(t);
            if (oldPath === activePath) {
              keptActiveTab = t;
            }
          } else if (t.model) {
            t.path = newPath;
            unlockTab(t);
            if (oldPath === activePath) {
              keptActiveTab = t;
            }
          } else {
            unlockTab(t);
            if (window.confirm(`${newPath}\n\n작업 중 변경이 생겼습니다. 변경을 버리고 다시 열까요?`)) {
              await closeTab(t, { force: true });
              reopenPaths.push(oldPath);
            } else {
              t.path = newPath;
              if (oldPath === activePath) {
                keptActiveTab = t;
              }
            }
          }
        } else {
          unlockTab(t);
          await closeTab(t, { force: true });
          reopenPaths.push(oldPath);
        }
      }
      if (state.selectedTreePath && (low(state.selectedTreePath) === low(from) || low(state.selectedTreePath).startsWith(`${low(from)}\\`))) {
        state.selectedTreePath = now(state.selectedTreePath);
      }
      if (state.problems.length) {
        state.problems = state.problems.map((p) => (
          low(p.file) === low(from) || low(p.file).startsWith(`${low(from)}\\`)
            ? Object.assign({}, p, { file: now(p.file) })
            : p
        ));
      }
      await refreshTree({ remapFrom: from, remapTo: r.path });
      for (const p of reopenPaths) {
        if (p !== activePath) {
          await openFile(now(p));
        }
      }
      if (keptActiveTab && state.tabs.includes(keptActiveTab)) {
        activate(keptActiveTab);
      } else if (activePath && reopenPaths.includes(activePath)) {
        await openFile(now(activePath));
      }
      renderTabs();
      updateStatus();
      const note = /\.sf$/i.test(from) || !/\.[^\\/.]+$/.test(from) ? ' (import 경로를 확인하세요)' : '';
      appendOutput(`${labels.done}: ${rel(from)} → ${rel(r.path)}${note}\n`, 'info');
      return true;
    } finally {
      for (const t of locked) {
        unlockTab(t);
      }
      state._moving = false;
    }
  }

  // Moves `from` (a file or folder of the tree) into the folder `toDir`. Tabs of the moved files are saved, closed and
  // opened again at the new place (the active one last, so it stays the active one). → true when it was moved
  function moveInTree(from, toDir) {
    return relocateInTree(from, () => S.movePath(state.folder, from, toDir), {
      aborted: '옮기지 않았습니다',
      confirmDiscard: '저장하지 않고 옮길까요?',
      failed: '옮기지 못했습니다',
      done: '옮겼습니다',
    });
  }

  // Renames `from` (a file or folder of the tree) in-place to `newName`. → true when it was renamed
  function renameInTree(from, newName) {
    return relocateInTree(from, () => S.renamePath(state.folder, from, newName), {
      aborted: '이름을 바꾸지 않았습니다',
      confirmDiscard: '저장하지 않고 이름을 바꿀까요?',
      failed: '이름을 바꾸지 못했습니다',
      done: '이름을 바꿨습니다',
    });
  }

  // Inline F2 rename right on the selected row of #tree (Enter to commit, Escape to cancel, blur to commit)
  function startInlineRename(targetPath = getRenameTargetPath()) {
    if (treeRenaming || state._moving || !targetPath) {
      return false;
    }
    const row = findTreeRow(targetPath);
    if (!row) {
      return false;
    }
    selectTreePath(targetPath);
    row.scrollIntoView({ block: 'nearest' });

    const oldName = targetPath.slice(Math.max(targetPath.lastIndexOf('\\'), targetPath.lastIndexOf('/')) + 1);
    const twisty = row.querySelector('.twisty');
    const isDir = row.dataset.dir === '1';

    treeRenaming = true;
    row.draggable = false;
    row.classList.add('renaming');
    row.textContent = '';
    if (twisty) {
      row.appendChild(twisty);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tree-rename-input';
    input.value = oldName;
    input.setAttribute('aria-label', '새 파일 이름');
    row.appendChild(input);

    let done = false;
    const finish = (commit) => {
      if (done) {
        return;
      }
      done = true;
      const nextName = input.value.trim();
      row.textContent = '';
      if (twisty) {
        row.appendChild(twisty);
      }
      row.appendChild(document.createTextNode(oldName));
      row.classList.remove('renaming');
      row.draggable = true;
      treeRenaming = false;
      if (commit && nextName && nextName !== oldName) {
        renameInTree(targetPath, nextName);
      }
    };

    input.addEventListener('click', (ev) => ev.stopPropagation());
    input.addEventListener('mousedown', (ev) => ev.stopPropagation());
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      } else if (ev.key === 'Enter' && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        finish(true);
      }
    });
    input.addEventListener('blur', () => finish(true));

    input.focus();
    const dot = !isDir ? oldName.lastIndexOf('.') : -1;
    input.setSelectionRange(0, dot > 0 ? dot : oldName.length);
    return true;
  }

  function initTreeKeys() {
    const tree = $('tree');
    tree.tabIndex = 0;
    tree.addEventListener('keydown', (ev) => {
      if (treeRenaming) {
        return;
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        const rows = [...tree.querySelectorAll('.row')].filter((r) => r.offsetParent !== null);
        if (!rows.length) {
          return;
        }
        ev.preventDefault();
        const curIdx = state.selectedTreePath
          ? rows.findIndex((r) => r.dataset.path.toLowerCase() === state.selectedTreePath.toLowerCase())
          : -1;
        const nextIdx = curIdx < 0
          ? (ev.key === 'ArrowDown' ? 0 : rows.length - 1)
          : Math.max(0, Math.min(rows.length - 1, curIdx + (ev.key === 'ArrowDown' ? 1 : -1)));
        selectTreePath(rows[nextIdx].dataset.path);
        rows[nextIdx].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter' && state.selectedTreePath) {
        const row = findTreeRow(state.selectedTreePath);
        if (row) {
          ev.preventDefault();
          row.click();
        }
      }
    });
  }

  function initTreeDrag() {
    const tree = $('tree');
    let dragPath = null;
    let marked = null;
    const low = (p) => p.toLowerCase();
    const clear = () => {
      if (marked) {
        marked.classList.remove('drop-target');
      }
      tree.classList.remove('drop-root');
      marked = null;
    };
    // the folder a drop at this event lands in
    const dirAt = (ev) => {
      const row = ev.target.closest ? ev.target.closest('.row') : null;
      if (!row) {
        return state.folder;
      }
      return row.dataset.dir ? row.dataset.path : dirnameOf(row.dataset.path);
    };
    const allowed = (dir) => !!dragPath && !!dir && low(dir) !== low(dirnameOf(dragPath)) && low(dir) !== low(dragPath)
      && !low(dir).startsWith(`${low(dragPath)}\\`);
    tree.addEventListener('dragstart', (ev) => {
      const row = ev.target.closest ? ev.target.closest('.row') : null;
      if (!row || !ev.dataTransfer) {
        return;
      }
      dragPath = row.dataset.path;
      ev.dataTransfer.setData('text/plain', dragPath);
      ev.dataTransfer.effectAllowed = 'copyMove';
    });
    tree.addEventListener('dragend', () => {
      dragPath = null;
      clear();
    });
    // Only trust a path from our own tree drag, never plain text from another app.
    const panel = $('ai-panel');
    panel.addEventListener('dragover', (e) => {
      if (dragPath || e.dataTransfer.types.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        panel.classList.add('image-drop');
      }
    });
    panel.addEventListener('dragleave', (e) => {
      if (!panel.contains(e.relatedTarget)) {
        panel.classList.remove('image-drop');
      }
    });
    panel.addEventListener('drop', (e) => {
      panel.classList.remove('image-drop');
      if (dragPath || e.dataTransfer.files.length) {
        e.preventDefault();
        addAiImages(dragPath ? [dragPath] : e.dataTransfer.files);
      }
    });
    tree.addEventListener('dragover', (ev) => {
      if (!dragPath) {
        return;
      }
      const dir = dirAt(ev);
      clear();
      if (!allowed(dir)) {
        ev.dataTransfer.dropEffect = 'none';
        return;
      }
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      if (low(dir) === low(state.folder)) {
        tree.classList.add('drop-root');
      } else {
        marked = [...tree.querySelectorAll('.row[data-dir]')].find((r) => low(r.dataset.path) === low(dir)) || null;
        if (marked) {
          marked.classList.add('drop-target');
        }
      }
    });
    tree.addEventListener('dragleave', (ev) => {
      if (!ev.relatedTarget || !tree.contains(ev.relatedTarget)) {
        clear();
      }
    });
    tree.addEventListener('drop', (ev) => {
      if (!dragPath) {
        return;
      }
      ev.preventDefault();
      const dir = dirAt(ev);
      const from = dragPath;
      const ok = allowed(dir);
      dragPath = null;
      clear();
      if (ok) {
        moveInTree(from, dir);
      }
    });
  }

  async function openFolder(dir) {
    const entries = await S.list(dir);
    if (entries.error) {
      appendOutput(`${dir}: ${entries.error}\n`, 'stderr');
      return false;
    }
    if (state.folder && state.folder !== dir) {
      if (ai.command) stopAi();
      clearAiImages();
    }
    state.folder = dir;
    state.project = entries.some((e) => !e.dir && e.name === 'main.sf') ? `${dir}\\main.sf` : null;
    $('folder-name').textContent = dir.slice(dir.lastIndexOf('\\') + 1);
    $('folder-name').title = dir;
    state.selectedTreePath = null;
    await renderDir(dir, $('tree'), 0);
    S.folderOpened(dir).then((list) => {
      if (Array.isArray(list)) {
        state.recentFolders = list;
      }
    });
    updateTarget();
    if (state.sideView === 'libs') {
      refreshLibsView();                 // (what the open project has of the libraries)
    }
    return true;
  }

  // File → 최근 폴더: open it at once. A folder that is gone leaves the list (with a line in the output panel).
  async function openRecent(dir) {
    if (await openFolder(dir)) {
      return true;
    }
    state.recentFolders = await S.recentFolders({ remove: dir });
    appendOutput(`최근 폴더 목록에서 뺐습니다: ${dir}\n`, 'info');
    showPanel('output');
    return false;
  }

  async function clearRecent() {
    state.recentFolders = await S.recentFolders({ clear: true });
  }

  // a recent folder in the menu: its name, and the folder it is in (long ones shortened at the front)
  function recentItems() {
    if (!state.recentFolders.length) {
      return [{ id: 'file.recent.empty', label: '(없음)', enabled: false }];
    }
    const items = state.recentFolders.map((dir, i) => {
      const cut = dir.lastIndexOf('\\');
      const parent = cut > 0 ? dir.slice(0, cut) : '';
      return {
        id: `file.recent.${i}`,
        label: cut >= 0 ? dir.slice(cut + 1) || dir : dir,
        detail: parent.length > 48 ? `…${parent.slice(-47)}` : parent,
        title: dir,
        checked: !!state.folder && state.folder.toLowerCase() === dir.toLowerCase(),
        action: () => openRecent(dir),
      };
    });
    return [...items, { sep: true }, { id: 'file.recent.clear', label: '최근 목록 지우기', action: clearRecent }];
  }

  async function pickFolder() {
    const dir = await S.pickFolder();
    if (dir) {
      await openFolder(dir);
    }
  }

  async function closeAllTabs() {
    if (state._moving) {
      return;                           // BUG-16: do not close tabs while moveInTree is running
    }
    for (const t of [...state.tabs]) {
      const kind = kindOf(t);
      if (kind && kind.saveAlways && kind.save) {
        await kind.save(t);
      }
    }
    for (const t of state.tabs) {          // (ask first: a cancel leaves every tab as it was)
      if (isDirty(t) && !window.confirm(`${t.path}\n\n저장하지 않은 변경이 있습니다. 저장하지 않고 닫을까요?`)) {
        return;
      }
    }
    for (const t of [...state.tabs]) {
      const i = state.tabs.indexOf(t);
      if (i >= 0) {
        state.tabs.splice(i, 1);
      }
      if (t.model) {
        t.model.dispose();
      }
      const kind = kindOf(t);
      if (kind && kind.onClose) {
        await kind.onClose(t);
      }
      if (kind && kind.afterClose) {
        kind.afterClose(t);
      }
    }
    state.active = null;
    mdShown.tab = null;
    if (editor) {
      editor.setModel(null);
    }
    showMd(null);
    showKinds(null);
    renderTabs();
    updateStatus();
  }

  async function refreshTree(opts = null) {
    if (!state.folder) {
      return;
    }
    const entries = await S.list(state.folder);
    if (!entries.error) {
      state.project = entries.some((e) => !e.dir && e.name === 'main.sf') ? `${state.folder}\\main.sf` : null;
      // the folders the user had opened stay open (remapped if a folder was renamed/moved), and the scroll stays
      const low = (p) => p.toLowerCase();
      const remapFrom = opts && opts.remapFrom ? opts.remapFrom : null;
      const remapTo = opts && opts.remapTo ? opts.remapTo : null;
      const open = new Set([...document.querySelectorAll('#tree .row[data-dir]')]
        .filter((r) => r.nextElementSibling && !r.nextElementSibling.hidden)
        .map((r) => {
          const p = r.dataset.path;
          if (remapFrom && remapTo && (low(p) === low(remapFrom) || low(p).startsWith(`${low(remapFrom)}\\`))) {
            return remapTo + p.slice(remapFrom.length);
          }
          return p;
        }));
      const scroll = $('tree').scrollTop;
      await renderDir(state.folder, $('tree'), 0, open);
      $('tree').scrollTop = scroll;
      renderTabs();
      updateTarget();
    }
  }

  async function createNewFile(name) {
    if (!state.folder) {
      return { error: '먼저 프로젝트 폴더를 열어 주세요.' };
    }
    const r = await S.createFile(state.folder, name);
    if (r.error) {
      return r;
    }
    await refreshTree();
    await openFile(r.path);
    return r;
  }

  async function createNewProject(parentDir, name, template = 'console') {
    const r = await S.createProject(parentDir, name, template);
    if (r.error) {
      return r;
    }
    await openFolder(r.dir);
    await openFile(r.file);
    return r;
  }

  // Lib menu: a library into the open folder's lib/ (made when missing), asked first when it is there already
  async function copyLib(name, overwrite = false) {
    if (!state.folder) {
      appendOutput('먼저 프로젝트 폴더를 열어 주세요.\n', 'info');
      return { error: 'no folder' };
    }
    const r = await S.copyLib(state.folder, name, overwrite);
    if (r.exists) {
      const body = document.createElement('div');
      body.textContent = `${rel(r.exists)} 폴더가 이미 있습니다. ${name}의 파일로 덮어쓸까요? (같은 이름의 파일은 바뀌고, 따로 만든 파일은 그대로 남습니다)`;
      openModal({
        title: `Lib: ${name}`,
        bodyEl: body,
        actions: [
          { label: '덮어쓰기', primary: true, onClick: () => { closeModal(); copyLib(name, true); } },
          { label: '취소', onClick: closeModal },
        ],
      });
      return r;
    }
    if (r.error) {
      appendOutput(`${r.error}\n`, 'stderr');
      return r;
    }
    await refreshTree();
    appendOutput(`📦 ${name}을(를) ${rel(r.dest)}에 복사했습니다(파일 ${r.files}개). 쓰는 법: ${r.use}\n`, 'info');
    if (state.sideView === 'libs') {
      refreshLibsView();                 // (the Lib view says the project has it now)
    }
    return r;
  }

  async function openExample(ex) {
    if (!ex || !ex.dir || !ex.file) {
      return false;
    }
    const ok = await openFolder(ex.dir);
    if (!ok) {
      return false;
    }
    await openFile(ex.file);
    return true;
  }

  async function loadExamples() {
    try {
      const list = await S.listExamples();
      if (list && Array.isArray(list.sofia)) {
        state.examples = list;
      }
    } catch (e) {
      // keep previous list
    }
  }

  // The kinds of examples the 예제 menu has: sofia, then the plugins' (pixel), as main.js listed them
  const exampleKinds = () => Object.keys(state.examples).filter((k) => Array.isArray(state.examples[k]));

  // 예제 → sofia / pixel: the topic groups of the kind's categories.json (main.js groupExamples), each a submenu,
  // then 전체 with every example in number order; the flat list when the kind has no groups.
  function exampleItems(kind) {
    const list = state.examples[kind];
    if (list.length === 0) {
      return [{ id: `example.${kind}.empty`, label: '(예제 없음)', enabled: false }];
    }
    const leaf = (ex) => ({
      id: `example.${kind}.${ex.name}`,
      label: ex.label,
      detail: ex.detail,
      action: () => openExample(ex),
    });
    const groups = state.examples.groups && state.examples.groups[kind];
    if (!Array.isArray(groups) || groups.length === 0) {
      return list.map(leaf);
    }
    return [
      ...groups.map((g, i) => ({
        id: `examples.${kind}.group.${i}`,
        label: g.name,
        detail: String(g.items.length),
        submenu: () => g.items.map(leaf),
      })),
      { sep: true },
      { id: `examples.${kind}.all`, label: '전체 (번호 순)', detail: String(list.length), submenu: () => list.map(leaf) },
    ];
  }

  // ---------------------------------------------------------------- runs

  function updateTarget() {
    const parts = [];
    const hasSf = !!(state.active && state.active.path.endsWith('.sf'));
    if (hasSf) {
      parts.push(`F5: ${rel(state.active.path)}`);
    }
    if (state.project) {
      parts.push(`F6: ${rel(state.project)}`);
    }
    $('target').textContent = parts.join('   ');
    $('btn-new').disabled = !state.folder;
    $('btn-run').disabled = !hasSf;
    $('btn-c').disabled = !hasSf;
    $('btn-project').disabled = !state.project;
  }

  function setRunning(on) {
    $('btn-stop').disabled = !on;
    $('input').disabled = !on;
    $('btn-eof').disabled = !on;
    $('status').classList.toggle('running', on);
    updateStatus();
  }

  // kind: 'file' (F5), 'c' (Ctrl+F5: the C runner), 'project' (F6: the folder's main.sf)
  async function run(kind) {
    const file = kind === 'project' ? state.project : state.active && state.active.path;
    if (!file || !file.endsWith('.sf')) {
      appendOutput(kind === 'project' ? '이 폴더에는 main.sf가 없습니다.\n' : '실행할 .sf 파일을 열어 주세요.\n', 'info');
      return null;
    }
    if (!(await saveAll())) {
      return null;                      // a file could not be saved: no run
    }
    const info = await S.run({ file, runner: kind === 'c' ? 'c' : null });
    if (info.error) {
      appendOutput(info.error + '\n', 'stderr');
      showPanel('output');
      return null;
    }
    return info;
  }

  S.onBegin((info) => {
    state.runId = info.id;
    state.run = info;
    clearOutput();
    setProblems([]);
    showPanel('output');
    appendOutput(`▶ ${info.rel}  [${info.name}]  (${new Date().toLocaleTimeString()})\n`, 'info');
    if (runNotes[info.runner]) {
      appendOutput(runNotes[info.runner], 'info');
    }
    setRunning(true);
  });

  S.onOutput((d) => {
    if (d.id === state.runId) {
      appendOutput(d.text, d.stream);
    }
  });

  S.onEnd((d) => {
    if (d.id !== state.runId || !state.run) {
      return;
    }
    state.run = null;
    setProblems(d.diagnostics);
    const secs = d.secs.toFixed(2);
    if (d.code === 0) {
      appendOutput(`■ 끝 (${secs}초)\n`, 'info');
    } else if (d.code === 'compile') {
      appendOutput(`■ 컴파일 오류로 끝남 (${secs}초)\n`, 'info');
    } else if (d.code !== null) {
      appendOutput(`■ 오류로 끝남 (${secs}초)\n`, 'info');
    }
    if (d.diagnostics.length > 0) {
      appendOutput(`문제 ${d.diagnostics.length}개: 문제 탭에서 누르면 그 줄로 간다\n`, 'info');
    }
    setRunning(false);
  });

  async function stop() {
    if (!state.run) {
      return false;
    }
    state.run = null;
    state.runId = -1;
    const res = await S.stop();
    if (res && typeof res === 'object' && res.ok === false) {
      if (res.stderr) {
        appendOutput(res.stderr + (res.stderr.endsWith('\n') ? '' : '\n'), 'stderr');
      }
      if (res.message) {
        appendOutput(res.message + '\n', 'stderr');
      }
      if (res.partial) {
        appendOutput('■ 멈춤 (경고: 원격 장치 정리 실패 — 출력 유지 가능)\n', 'stderr');
      } else {
        appendOutput('■ 멈춤 실패 (보드 상태를 확인해 주세요)\n', 'stderr');
      }
    } else {
      appendOutput('■ 멈춤\n', 'info');
    }
    setRunning(false);
    return true;
  }

  function sendInput() {
    const box = $('input');
    if (!state.run) {
      return;
    }
    appendOutput(box.value + '\n', 'input');
    S.input(box.value);
    box.value = '';
  }

  // ---------------------------------------------------------------- view toggles & editor commands

  function runEditorAction(actionId) {
    if (!editor || !textTab()) {
      return;
    }
    setMdView(false);
    editor.focus();
    const act = editor.getAction(actionId);
    if (act) {
      act.run();
    }
  }

  function triggerEditor(command) {
    if (!editor || !textTab()) {
      return;
    }
    setMdView(false);
    editor.focus();
    editor.trigger('menu', command, null);
  }

  function selectAllEditor() {
    if (!editor || !textTab()) {
      return;
    }
    setMdView(false);
    editor.focus();
    editor.setSelection(state.active.model.getFullModelRange());
  }

  const FONT_MIN = 8;
  const FONT_MAX = 40;
  const FONT_DEFAULT = 14;
  let fontSaveTimer = null;

  // The code editor's font size: Ctrl+wheel over the editor, Ctrl+= / Ctrl+- / Ctrl+0, the View menu. Kept in
  // settings.json (a moment after the last change, so a turn of the wheel writes the file once).
  function setFontSize(size, save = true) {
    const was = state.fontSize;
    state.fontSize = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(size)));
    if (editor) {
      editor.updateOptions({ fontSize: state.fontSize });
    }
    $('md-body').style.fontSize = `${state.fontSize}px`;
    updateStatus();
    if (save && state.fontSize !== was) {
      clearTimeout(fontSaveTimer);
      fontSaveTimer = setTimeout(() => S.saveFontSize(state.fontSize), 400);
    }
  }

  // Ctrl+wheel over the editor: one step per notch of the wheel (a touchpad's pinch gives small steps; they add up).
  // Caught before Monaco, which would scroll, and before Chromium, which would zoom the whole page.
  let wheelZoom = 0;
  function editorWheel(e) {
    if (!e.ctrlKey) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const unit = e.deltaMode === 1 ? 3 : e.deltaMode === 2 ? 100 : 100;   // lines, pages, pixels → notches
    wheelZoom += -e.deltaY / unit;
    const steps = wheelZoom > 0 ? Math.floor(wheelZoom) : Math.ceil(wheelZoom);
    if (steps !== 0) {
      wheelZoom -= steps;
      changeFontSize(steps);
    }
  }

  function changeFontSize(delta) {
    setFontSize(state.fontSize + delta);
  }

  function toggleWordWrap() {
    state.wordWrap = !state.wordWrap;
    if (editor) {
      editor.updateOptions({ wordWrap: state.wordWrap ? 'on' : 'off' });
    }
  }

  // The minimap at the right of the code, as in VS Code: the whole file in small, the visible part as a slider that
  // is always shown; a click there goes to that place, a drag of the slider scrolls. On or off is kept in settings.json.
  function minimapOptions() {
    return { enabled: state.minimap, showSlider: 'always', renderCharacters: true, maxColumn: 100, scale: 1 };
  }

  function setMinimap(on, save = true) {
    state.minimap = !!on;
    if (editor) {
      editor.updateOptions({ minimap: minimapOptions() });
    }
    if (save) {
      S.saveMinimap(state.minimap);
    }
  }

  function toggleMinimap() {
    setMinimap(!state.minimap);
  }

  function setToolbarVisible(on) {
    state.showToolbar = !!on;
    $('toolbar').hidden = !state.showToolbar;
    applyLayout();
  }

  function toggleToolbar() {
    setToolbarVisible(!state.showToolbar);
  }

  // ---------------------------------------------------------------- the toolbar's groups
  // The toolbar is a row of groups (.tb-group, data-group the id, data-label the name): the IDE's own (file, run, view, ai) and
  // one for each plugin that puts something in the toolbar (plugin:<id>). What a plugin's setup adds to the toolbar is gathered
  // into its group, wherever it put it (adoptToolbarParts), or it asks for the group itself (ide.toolbarGroup()). A group is
  // moved by dragging its grip (the ⋮ at its left), or with ←/→/Home/End when the grip has the focus; the order is kept for
  // the next start (settings.toolbarOrder; also the places of plugins not loaded now, for when they are again).
  // 보기 > 툴바 순서 초기화 puts the groups back in their first order (the IDE's, a plugin's before the AI group).
  const toolbarArrange = { first: [], saved: [] };

  function toolbarGroups() {
    return [...$('toolbar').children].filter((g) => g.classList.contains('tb-group'));
  }

  function toolbarOrder() {
    return toolbarGroups().map((g) => g.dataset.group);
  }

  // `primary` with the ids of `other` that it lacks, each after the nearest id before it in `other` that is there (else first)
  function mergeOrder(primary, other) {
    const out = primary.filter((id, i) => primary.indexOf(id) === i);
    other.forEach((id, i) => {
      if (out.includes(id)) {
        return;
      }
      let at = 0;
      for (let j = i - 1; j >= 0; j -= 1) {
        const k = out.indexOf(other[j]);
        if (k >= 0) {
          at = k + 1;
          break;
        }
      }
      out.splice(at, 0, id);
    });
    return out;
  }

  // the name of a group: on the group and its grip
  function nameToolbarGroup(g, label) {
    g.dataset.label = label;
    g.setAttribute('aria-label', label);
    const grip = g.querySelector(':scope > .tb-grip');
    if (grip) {
      grip.title = `${label}: 끌어서 이 묶음의 자리를 옮긴다 (포커스가 있을 때 ←/→)`;
      grip.setAttribute('aria-label', `${label} 묶음 옮기기`);
    }
  }

  // the grip and the names of a group (once)
  function prepareToolbarGroup(g) {
    if (g.querySelector(':scope > .tb-grip')) {
      return g;
    }
    g.setAttribute('role', 'group');
    const grip = node('button', 'tb-grip', '⋮⋮');
    grip.type = 'button';
    grip.addEventListener('pointerdown', (e) => dragToolbarGroup(e, g));
    grip.addEventListener('keydown', (e) => {
      const groups = toolbarGroups();
      const i = groups.indexOf(g);
      const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: groups.length - 1 }[e.key];
      if (to === undefined) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (moveToolbarGroup(g.dataset.group, to)) {
        saveToolbarOrder();
      }
      grip.focus();
    });
    g.prepend(grip);
    nameToolbarGroup(g, g.dataset.label || g.dataset.group);
    return g;
  }

  // a plugin's group, made (before the AI group) when there is none yet
  function toolbarGroupOf(plugin) {
    const id = `plugin:${plugin.id}`;
    let g = toolbarGroups().find((x) => x.dataset.group === id);
    if (!g) {
      g = node('div', 'tb-group');
      g.dataset.group = id;
      g.dataset.label = plugin.name || plugin.id;
      const ai = toolbarGroups().find((x) => x.dataset.group === 'ai');
      $('toolbar').insertBefore(g, ai || $('target'));
      prepareToolbarGroup(g);
    }
    return g;
  }

  // what a plugin's setup put in the toolbar (in a group of the IDE's, or between the groups) goes into the plugin's group
  function adoptToolbarParts(plugin, before) {
    const toolbar = $('toolbar');
    const own = new Set(toolbarGroups().filter((g) => !g.dataset.group.startsWith('plugin:')));
    const added = [...toolbar.querySelectorAll('*')].filter((e) => !before.has(e) && e.id !== 'target'
      && !e.classList.contains('tb-group') && (e.parentElement === toolbar || own.has(e.parentElement)));
    if (added.length) {
      const g = toolbarGroupOf(plugin);
      for (const e of added) {
        g.appendChild(e);
      }
    }
    // a group the plugin made itself, without a name or a grip
    for (const g of toolbarGroups()) {
      if (!before.has(g)) {
        if (!g.dataset.group) {
          const ids = toolbarOrder();
          let id = `plugin:${plugin.id}`;
          for (let n = 2; ids.includes(id); n += 1) {
            id = `plugin:${plugin.id}:${n}`;
          }
          g.dataset.group = id;
        }
        if (!g.dataset.label) {
          g.dataset.label = plugin.name || plugin.id;
        }
        if ($('target').compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING) {
          const ai = toolbarGroups().find((x) => x.dataset.group === 'ai');
          $('toolbar').insertBefore(g, ai || $('target'));      // (not after the target note at the right)
        }
        prepareToolbarGroup(g);
      }
    }
  }

  // puts the group `id` at place `to` (0: first); true when it moved
  function moveToolbarGroup(id, to) {
    const groups = toolbarGroups();
    const g = groups.find((x) => x.dataset.group === id);
    const from = groups.indexOf(g);
    if (!g || !Number.isInteger(to) || to < 0 || to >= groups.length || to === from) {
      return false;
    }
    const rest = groups.filter((x) => x !== g);
    $('toolbar').insertBefore(g, rest[to] || $('target'));
    return true;
  }

  // a plugin's group is named as its package (the manifest's name), when the plugin did not say
  async function nameToolbarGroups() {
    let view = null;
    try {
      view = await S.packages.list();
    } catch (e) {
      return;
    }
    for (const entry of (view && Array.isArray(view.entries) ? view.entries : [])) {
      const g = toolbarGroups().find((x) => x.dataset.group === `plugin:${entry.id}`);
      const p = window.SofiaIde.plugins.find((x) => x.id === entry.id);
      if (g && entry.name && !(p && p.name)) {
        nameToolbarGroup(g, entry.name);
      }
    }
  }

  function arrangeToolbar(order) {
    const groups = new Map(toolbarGroups().map((g) => [g.dataset.group, g]));
    const want = mergeOrder((Array.isArray(order) ? order : []).filter((id) => groups.has(id)), toolbarArrange.first);
    for (const id of want) {
      $('toolbar').insertBefore(groups.get(id), $('target'));
    }
  }

  function saveToolbarOrder() {
    toolbarArrange.saved = mergeOrder(toolbarOrder(), toolbarArrange.saved);
    S.saveToolbarOrder(toolbarArrange.saved);
  }

  function resetToolbarOrder() {
    arrangeToolbar(toolbarArrange.first);
    toolbarArrange.saved = toolbarOrder();
    S.saveToolbarOrder([]);
  }

  // dragging a group by its grip: the group moves as the pointer passes the middle of another
  function dragToolbarGroup(e, g) {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    const grip = e.currentTarget;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch (err) {
      // (a pointer that is not down, as in the checks: the moves come to the grip anyway)
    }
    const was = toolbarOrder().join('\n');
    g.classList.add('tb-dragging');
    $('toolbar').classList.add('tb-arranging');
    const move = (ev) => {
      let before = $('target');
      for (const o of toolbarGroups()) {
        if (o === g) {
          continue;
        }
        const r = o.getBoundingClientRect();
        if (ev.clientX < r.left + r.width / 2) {
          before = o;
          break;
        }
      }
      if (g.nextElementSibling !== before) {
        $('toolbar').insertBefore(g, before);
      }
    };
    const end = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      g.classList.remove('tb-dragging');
      $('toolbar').classList.remove('tb-arranging');
      if (toolbarOrder().join('\n') !== was) {
        saveToolbarOrder();
      }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }

  function setSidebarVisible(on) {
    state.showSidebar = !!on;
    $('sidebar').hidden = !state.showSidebar;
    $('split-side').hidden = !state.showSidebar;
    $('btn-toggle-sidebar').classList.toggle('on', state.showSidebar);
    updateActivityBar();
    applyLayout();
  }

  function toggleSidebar() {
    setSidebarVisible(!state.showSidebar);
  }

  // ---------------------------------------------------------------- the activity bar: the views of the sidebar

  // The bar at the far left has a button for each view of the sidebar: the files of the folder, the libraries a plugin gives
  // (installed into the open project's lib/), and the hosts (plugin packages: installed or removed here, they act at the next
  // start). A button shows its view; the button of the view that is shown folds the sidebar (as in VS Code).
  const SIDE_VIEWS = ['files', 'libs'];

  function updateActivityBar() {
    for (const b of document.querySelectorAll('#activitybar .ab-btn')) {
      const on = state.showSidebar && b.dataset.view === state.sideView;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (const v of SIDE_VIEWS) {
      const el = $(`view-${v}`);
      if (el) {
        el.hidden = v !== state.sideView;
      }
    }
  }

  // show a view (the sidebar is opened when it is folded)
  function showSideView(name) {
    if (!SIDE_VIEWS.includes(name)) {
      return;
    }
    state.sideView = name;
    if (state.showSidebar) {
      updateActivityBar();
    } else {
      setSidebarVisible(true);
    }
    refreshSideView();
  }

  // what a click on a button of the bar does: the shown view's button folds the sidebar
  function chooseSideView(name) {
    if (state.showSidebar && state.sideView === name) {
      setSidebarVisible(false);
    } else {
      showSideView(name);
    }
  }

  function refreshSideView() {
    if (state.sideView === 'libs') {
      return refreshLibsView();
    }
    return Promise.resolve();
  }

  // a small element: tag, class, text
  function node(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) {
      e.className = cls;
    }
    if (text !== undefined) {
      e.textContent = text;
    }
    return e;
  }

  function sideButton(label, onClick, { primary = false, disabled = false, title = '' } = {}) {
    const b = node('button', `tb-btn${primary ? ' tb-run' : ''}`, label);
    b.disabled = disabled;
    if (title) {
      b.title = title;
    }
    b.addEventListener('click', onClick);
    return b;
  }

  // The Lib view: the libraries of the plugins (main.js lib:list), each installed into the open project's lib/ with one button.
  // A library of a package that is not installed waits for its plugin (the Host view).
  async function refreshLibsView() {
    const body = $('libs-body');
    let list = null;
    try {
      list = await S.listLibs(state.folder);
    } catch (e) {
      list = null;
    }
    body.textContent = '';
    if (!Array.isArray(list)) {
      body.appendChild(node('div', 'side-note', '라이브러리 목록을 읽지 못했습니다.'));
      return;
    }
    if (!state.folder) {
      body.appendChild(node('div', 'side-note', '프로젝트 폴더를 열면 라이브러리를 프로젝트에 설치할 수 있습니다.'));
    }
    if (list.length === 0) {
      body.appendChild(node('div', 'side-note', '설치할 수 있는 라이브러리가 없습니다. 호스트 보기에서 플러그인을 설치하면 그 플러그인의 라이브러리가 여기에 나타납니다.'));
      body.appendChild(sideButton('호스트 보기', () => showSideView('hosts')));
      return;
    }
    for (const lib of list) {
      const card = node('div', `card${lib.state === 'needs-plugin' ? ' dim' : ''}`);
      card.dataset.lib = lib.name;
      card.dataset.state = lib.state;
      const head = node('div', 'card-head');
      head.appendChild(node('span', 'card-name', lib.name));
      if (lib.state === 'inproject') {
        head.appendChild(node('span', 'badge ok', '프로젝트에 있음'));
      } else if (lib.state === 'needs-plugin') {
        head.appendChild(node('span', 'badge warn', '플러그인 필요'));
      }
      card.appendChild(head);
      if (lib.description) {
        card.appendChild(node('div', 'card-desc', lib.description));
      }
      const meta = [lib.detail ? `→ ${lib.detail}` : '', lib.use ? `쓰는 법: ${lib.use}` : ''].filter(Boolean).join(' · ');
      if (meta) {
        card.appendChild(node('div', 'card-meta', meta));
      }
      if (lib.state === 'needs-plugin') {
        card.appendChild(node('div', 'card-meta', `필요한 플러그인: ${lib.pluginName || lib.plugin} (호스트 보기에서 설치)`));
      }
      const actions = node('div', 'card-actions');
      if (lib.state === 'needs-plugin') {
        actions.appendChild(sideButton('플러그인 설치하러 가기', () => showSideView('hosts'), { title: `${lib.pluginName || lib.plugin}을(를) 호스트 보기에서 설치하면 쓸 수 있습니다` }));
      } else {
        actions.appendChild(sideButton(lib.state === 'inproject' ? '다시 설치' : '설치', () => copyLib(lib.name),
          { primary: lib.state !== 'inproject', disabled: !state.folder, title: state.folder ? '프로젝트의 lib/ 폴더에 복사합니다' : '먼저 프로젝트 폴더를 여세요' }));
      }
      card.appendChild(actions);
      body.appendChild(card);
    }
  }

  // The Host view: the plugin packages on this PC (main.js packages:list), and under them the hosts of the repository of hosts on
  // GitHub (packages:remote: its catalog.json) that are not here yet or are newer, each downloaded and installed with one button
  // (packages:download: main.js asks the user first). Install and remove are kept at once and act at the next start.
  const HOST_BADGES = {
    builtin: ['이 IDE에 포함', ''], installed: ['설치됨', 'ok'], adding: ['다시 시작하면 설치', 'warn'],
    removing: ['다시 시작하면 제거', 'warn'], error: ['불러오지 못함', 'err'], available: ['', ''],
  };
  // local: the last packages:list; remote: the last packages:remote (null while it is read); busy: the id being downloaded;
  // failed: { id, text } of the last download that failed
  const hosts = { local: null, remote: null, loading: false, busy: null, failed: null };

  function renderHostsView(view) {
    hosts.local = view;
    drawHostsView();
  }

  function drawHostsView() {
    const view = hosts.local;
    const body = $('hosts-body');
    body.textContent = '';
    $('activitybar').querySelector('[data-view="hosts"]').classList.toggle('attn', !!view.restartNeeded);
    if (view.restartNeeded) {
      const banner = node('div', 'side-banner', '바꾼 플러그인은 IDE를 다시 시작해야 적용됩니다. 저장하지 않은 파일이 있으면 먼저 묻습니다.');
      banner.id = 'hosts-restart';
      banner.appendChild(document.createElement('br'));
      banner.appendChild(sideButton('지금 다시 시작', restartIde, { primary: true }));
      body.appendChild(banner);
    }
    if (view.entries.length) {
      body.appendChild(node('div', 'side-group', '이 PC의 호스트'));
    }
    for (const p of view.entries) {
      const card = node('div', 'card');
      card.dataset.plugin = p.id;
      card.dataset.state = p.state;
      const head = node('div', 'card-head');
      head.appendChild(node('span', 'card-name', p.name));
      if (p.version) {
        head.appendChild(node('span', 'card-ver', `v${p.version}`));
      }
      const [badgeText, badgeKind] = p.updated ? ['다시 시작하면 새 버전', 'warn'] : HOST_BADGES[p.state] || ['', ''];
      if (badgeText) {
        head.appendChild(node('span', `badge${badgeKind ? ` ${badgeKind}` : ''}`, badgeText));
      }
      card.appendChild(head);
      if (p.description) {
        card.appendChild(node('div', 'card-desc', p.description));
      }
      const meta = [p.hosts.length ? `호스트: ${p.hosts.map((h) => h.label).join(', ')}` : '', p.libs.length ? `라이브러리: ${p.libs.join(', ')}` : '']
        .filter(Boolean).join(' · ');
      if (meta) {
        card.appendChild(node('div', 'card-meta', meta));
      }
      if (p.error) {
        card.appendChild(node('div', 'card-err', p.error));
      }
      const actions = node('div', 'card-actions');
      if (p.state === 'available') {
        actions.appendChild(sideButton('설치', () => changePackage(p.id, true), { primary: true }));
      } else if (p.state === 'adding') {
        actions.appendChild(sideButton('설치 취소', () => changePackage(p.id, false)));
      } else if (p.state === 'installed' || p.state === 'error') {
        actions.appendChild(sideButton('제거', () => changePackage(p.id, false)));
      } else if (p.state === 'removing') {
        actions.appendChild(sideButton('제거 취소', () => changePackage(p.id, true)));
      }
      if (actions.firstChild) {
        card.appendChild(actions);
      }
      body.appendChild(card);
    }
    drawRemoteHosts(body);
    if (view.problems && view.problems.length) {
      body.appendChild(node('div', 'side-group', '읽지 못한 플러그인 폴더'));
      for (const pr of view.problems) {
        const card = node('div', 'card dim');
        card.appendChild(node('div', 'card-meta', pr.dir));
        card.appendChild(node('div', 'card-err', pr.error));
        body.appendChild(card);
      }
    }
  }

  // the hosts of the catalog: those not here (내려받아 설치) and those newer than the downloaded ones (업데이트)
  function drawRemoteHosts(body) {
    const r = hosts.remote;
    if (r && r.off) {
      return;                                // (a run of the checks with no catalog of its own)
    }
    const group = node('div', 'side-group', 'GitHub에서 받을 수 있는 호스트');
    group.id = 'hosts-remote';
    if (r && r.source) {
      group.title = r.source;
    }
    body.appendChild(group);
    if (!r || hosts.loading) {
      body.appendChild(node('div', 'side-note', '호스트 목록을 읽는 중…'));
      return;
    }
    if (r.error) {
      const card = node('div', 'card');
      card.id = 'hosts-remote-error';
      card.appendChild(node('div', 'card-err', r.error));
      card.appendChild(node('div', 'card-meta', '인터넷 연결을 확인하고 위의 ⟳를 누르면 다시 읽습니다.'));
      body.appendChild(card);
      return;
    }
    const offered = r.entries.filter((e) => e.action !== 'none');
    if (offered.length === 0) {
      body.appendChild(node('div', 'side-note', r.entries.length ? 'GitHub의 호스트가 모두 이 PC에 있습니다.' : '목록에 이 PC에서 쓸 수 있는 호스트가 없습니다.'));
    }
    for (const e of offered) {
      const card = node('div', 'card');
      card.dataset.remote = e.id;
      card.dataset.action = e.action;
      const head = node('div', 'card-head');
      head.appendChild(node('span', 'card-name', e.name));
      head.appendChild(node('span', 'card-ver', `v${e.version}`));
      head.appendChild(node('span', `badge${e.action === 'update' ? ' warn' : ''}`, e.action === 'update' ? `업데이트 (지금 v${e.haveVersion})` : 'GitHub'));
      card.appendChild(head);
      if (e.description) {
        card.appendChild(node('div', 'card-desc', e.description));
      }
      const meta = [`${(e.size / 1e6).toFixed(1)} MB`, e.requires ? `sofia-script ${e.requires} 이상` : ''].filter(Boolean).join(' · ');
      card.appendChild(node('div', 'card-meta', meta));
      if (e.blocked) {
        card.appendChild(node('div', 'card-err', e.blocked));
      }
      if (hosts.failed && hosts.failed.id === e.id) {
        card.appendChild(node('div', 'card-err', hosts.failed.text));
      }
      const actions = node('div', 'card-actions');
      const label = hosts.busy === e.id ? '설치하는 중…' : e.action === 'update' ? '업데이트' : '내려받아 설치';
      actions.appendChild(sideButton(label, () => downloadHost(e.id), {
        primary: true, disabled: !!e.blocked || !!hosts.busy,
        title: `${e.url}에서 내려받아 SHA-256을 맞춰 본 뒤 설치합니다`,
      }));
      card.appendChild(actions);
      body.appendChild(card);
    }
    if (r.problems && r.problems.length) {
      const note = node('div', 'side-note', `목록에서 뺀 항목: ${r.problems.join(' / ')}`);
      body.appendChild(note);
    }
  }

  // reads the packages of this PC, then the catalog (refresh: read it again from GitHub, not the copy main.js keeps)
  async function refreshHostsView(opts) {
    const refresh = !!(opts && opts.refresh === true);
    let view = null;
    try {
      view = await S.packages.list();
    } catch (e) {
      view = null;
    }
    if (!view || !Array.isArray(view.entries)) {
      $('hosts-body').textContent = '';
      $('hosts-body').appendChild(node('div', 'side-note', '플러그인 목록을 읽지 못했습니다.'));
      return;
    }
    hosts.local = view;
    hosts.loading = true;
    drawHostsView();
    try {
      hosts.remote = await S.packages.remote({ refresh });
    } catch (e) {
      hosts.remote = { entries: [], problems: [], error: `호스트 목록을 읽지 못했습니다: ${e && e.message ? e.message : e}` };
    }
    hosts.loading = false;
    drawHostsView();
  }

  // downloads and installs a host of the catalog (main.js asks the user first, and checks the file); it is taken at the next start
  async function downloadHost(id) {
    if (hosts.busy) {
      return null;
    }
    hosts.busy = id;
    hosts.failed = null;
    drawHostsView();
    let r;
    try {
      r = await S.packages.download(id);
    } catch (e) {
      r = { error: String(e && e.message ? e.message : e) };
    }
    hosts.busy = null;
    if (r && r.error) {
      hosts.failed = { id, text: r.error };
      appendOutput(`${r.error}\n`, 'stderr');
    } else if (r && Array.isArray(r.entries)) {
      hosts.local = r;
      if (r.note) {
        appendOutput(`${r.note}\n`, 'stderr');
      }
    }
    try {
      hosts.remote = await S.packages.remote({});
    } catch (e) {
      // (the list stays as it was)
    }
    drawHostsView();
    return r;
  }

  async function changePackage(id, on) {
    const r = await (on ? S.packages.install(id) : S.packages.uninstall(id));
    if (r && r.error) {
      appendOutput(`${r.error}\n`, 'stderr');
      showPanel('output');
      return r;
    }
    renderHostsView(r);
    return r;
  }

  // closes the window and starts the IDE again (main.js asks about unsaved files); a run of the checks only answers
  async function restartIde() {
    return S.packages.restart();
  }

  function setPanelVisible(on) {
    state.showPanel = !!on;
    $('panel').hidden = !state.showPanel;
    $('split-panel').hidden = !state.showPanel;
    $('btn-toggle-panel').classList.toggle('on', state.showPanel);
    applyLayout();
  }

  function togglePanel() {
    setPanelVisible(!state.showPanel);
  }

  function openPanelTab(name) {
    if (!state.showPanel) {
      setPanelVisible(true);
    }
    showPanel(name);
  }

  function resetLayoutAll() {
    setToolbarVisible(true);
    setSidebarVisible(true);
    setPanelVisible(true);
    want.sidebar = LAYOUT.sidebar;
    want.panel = LAYOUT.panel;
    want.ai = LAYOUT.ai;
    applyLayout();
    S.saveLayout(Object.assign({}, want));
  }

  // ---------------------------------------------------------------- AI panel (Claude Code / Gemini: app/ai.js)

  // A request goes to the selected AI CLI (Claude Code or Gemini) in the open folder, with the editor's file,
  // line and selection. Edits are allowed in the folder; the files it writes are read again at once (open tabs
  // too: Ctrl+Z takes the AI's change back), the tree when it ends. Unsaved tabs are saved first, since it reads
  // the files on disk.
  const AI_PROVIDERS = ['claude', 'gemini', 'codex'];
  const AI_AUTO = { gemini: '자동 (최신 기본)', codex: '자동 (codex 설정)' };
  const ai = {
    provider: 'claude',
    providers: { claude: true, gemini: false, codex: false, geminiKind: null },
    modelLists: {
      claude: [{ id: 'sonnet', label: 'Sonnet (최신)' }, { id: 'opus', label: 'Opus (최신)' }, { id: 'haiku', label: 'Haiku (최신)' }],
      gemini: [{ id: '', label: AI_AUTO.gemini }],
      codex: [{ id: '', label: AI_AUTO.codex }],
    },
    selectedModels: { claude: 'sonnet', gemini: '', codex: '' },
    resolvedModels: { claude: '', gemini: '', codex: '' },
    codexEffort: '',                              // '' = the model's own default (Codex's config)
    images: [],
    refreshingModels: false,
    sessions: { claude: null, gemini: null, codex: null },
    running: false, session: null, folder: null, bubbles: new Map(), raw: new Map(), tools: new Map(),
    changed: new Set(), gotResult: false, started: 0, timer: null, pending: new Set(),
  };

  function aiProviderLabel(p = ai.provider) {
    return p === 'gemini' ? 'Gemini' : p === 'codex' ? 'Codex' : 'Claude Code';
  }

  function aiModelDisplay(provider, id) {
    const list = ai.modelLists[provider] || [];
    const hit = list.find((m) => m.id === id);
    if (hit) {
      return hit.label;
    }
    return id || AI_AUTO[provider] || 'Sonnet (최신)';
  }

  // the reasoning efforts the chosen Codex model offers (its list, else the common four)
  function aiEffortChoices() {
    const m = (ai.modelLists.codex || []).find((x) => x.id === ai.selectedModels.codex);
    return m && Array.isArray(m.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high', 'xhigh'];
  }

  function renderAiEffortOptions() {
    const sel = $('ai-effort-select');
    if (!sel) {
      return;
    }
    sel.hidden = ai.provider !== 'codex';
    if (ai.provider !== 'codex') {
      return;
    }
    const choices = aiEffortChoices();
    if (ai.codexEffort && !choices.includes(ai.codexEffort)) {
      ai.codexEffort = '';
      S.aiEffort('');
    }
    sel.textContent = '';
    const m = (ai.modelLists.codex || []).find((x) => x.id === ai.selectedModels.codex);
    for (const e of [''].concat(choices)) {
      const opt = document.createElement('option');
      opt.value = e;
      opt.textContent = e ? `추론 ${e}` : `추론 기본${m && m.defaultEffort ? ` (${m.defaultEffort})` : ''}`;
      sel.appendChild(opt);
    }
    sel.value = ai.codexEffort;
  }

  function setAiEffort(effort, save = true, announce = true) {
    if (ai.running) {
      $('ai-effort-select').value = ai.codexEffort;
      return false;
    }
    const val = typeof effort === 'string' && /^[a-z]*$/.test(effort) ? effort : '';
    const changed = ai.codexEffort !== val;
    ai.codexEffort = val;
    renderAiEffortOptions();
    updateAiModelLabel();
    if (changed && announce && !$('ai-log').querySelector('.ai-empty')) {
      aiNote(`추론 강도를 ${val || '기본'}(으)로 바꿨습니다.`);
    }
    if (save) {
      S.aiEffort(val);
    }
    return true;
  }

  function renderAiModelOptions() {
    const sel = $('ai-model-select');
    if (!sel) {
      return;
    }
    const p = ai.provider;
    const list = (ai.modelLists[p] && ai.modelLists[p].length)
      ? ai.modelLists[p]
      : (AI_AUTO[p] ? [{ id: '', label: AI_AUTO[p] }] : [{ id: 'sonnet', label: 'Sonnet (최신)' }]);
    const cur = ai.selectedModels[p] || '';
    sel.textContent = '';
    let hasCur = false;
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      if (item.id === cur) {
        hasCur = true;
      }
      sel.appendChild(opt);
    }
    if (cur && !hasCur) {
      const opt = document.createElement('option');
      opt.value = cur;
      opt.textContent = `${cur} (설정)`;
      sel.appendChild(opt);
    }
    sel.value = cur;
    sel.title = `${aiProviderLabel(p)} 세부 모델 선택 (최신 목록)`;
    renderAiEffortOptions();
  }

  function updateAiModelLabel() {
    const el = $('ai-model');
    if (!el) {
      return;
    }
    const resolved = ai.resolvedModels[ai.provider];
    const chosen = ai.selectedModels[ai.provider];
    if (ai.provider === 'gemini') {
      const kindNote = ai.providers.geminiKind === 'agy' ? 'agy' : 'Gemini CLI';
      el.textContent = resolved || (chosen || kindNote);
      el.title = resolved
        ? `Gemini · ${resolved}`
        : `Gemini (${ai.providers.geminiKind === 'agy' ? 'Antigravity CLI · agy' : 'Gemini CLI'}) · ${aiModelDisplay('gemini', chosen)}`;
    } else if (ai.provider === 'codex') {
      const eff = ai.codexEffort ? ` · ${ai.codexEffort}` : '';
      el.textContent = `Codex · ${chosen || '설정의 모델'}${eff}`;
      el.title = `Codex · ${aiModelDisplay('codex', chosen)}${ai.codexEffort ? ` · 추론 ${ai.codexEffort}` : ''}`;
    } else {
      el.textContent = resolved ? resolved.replace(/^claude-/, '') : (chosen ? `Claude Code · ${chosen}` : 'Claude Code');
      el.title = resolved ? `Claude Code · ${resolved}` : `Claude Code · ${aiModelDisplay('claude', chosen)}`;
    }
  }

  function setAiProvider(provider, save = true, announce = true) {
    const next = AI_PROVIDERS.includes(provider) ? provider : 'claude';
    if (ai.running) {
      $('ai-provider').value = ai.provider;
      return false;
    }
    const changed = ai.provider !== next;
    ai.provider = next;
    ai.session = ai.sessions[next] || null;
    $('ai-provider').value = next;
    renderAiModelOptions();
    updateAiModelLabel();
    const log = $('ai-log');
    if (log.querySelector('.ai-empty')) {
      log.textContent = '';
      aiHint();
    } else if (changed && announce) {
      aiNote(`AI 모델을 ${aiProviderLabel(next)} · ${aiModelDisplay(next, ai.selectedModels[next])}(으)로 바꿨습니다.${ai.session ? ' (이전 대화 이어짐)' : ''}`);
    }
    aiButtons();
    if (save) {
      S.aiProvider(next);
    }
    return true;
  }

  function setAiModel(modelId, save = true, announce = true) {
    if (ai.running) {
      $('ai-model-select').value = ai.selectedModels[ai.provider] || '';
      return false;
    }
    const p = ai.provider;
    const val = typeof modelId === 'string' ? modelId : '';
    const changed = ai.selectedModels[p] !== val;
    ai.selectedModels[p] = val;
    if (changed) {
      ai.resolvedModels[p] = '';
    }
    renderAiModelOptions();
    updateAiModelLabel();
    if (changed && announce && !$('ai-log').querySelector('.ai-empty')) {
      aiNote(`세부 모델을 ${aiModelDisplay(p, val)}(으)로 바꿨습니다.`);
    }
    if (save) {
      S.aiModel(p, val);
    }
    return true;
  }

  async function refreshAiModels(force = false) {
    if (ai.refreshingModels) {
      return ai.modelLists;
    }
    ai.refreshingModels = true;
    aiButtons();
    try {
      const fresh = await S.aiModels({ refresh: !!force });
      if (fresh) {
        if (Array.isArray(fresh.claude) && fresh.claude.length) {
          ai.modelLists.claude = fresh.claude;
        }
        if (Array.isArray(fresh.gemini) && fresh.gemini.length) {
          ai.modelLists.gemini = fresh.gemini;
          // if a previously saved specific Gemini model retired from the live list, upgrade to auto latest
          const gCur = ai.selectedModels.gemini;
          if (gCur && !fresh.gemini.some((m) => m.id === gCur) && fresh.gemini.length > 1) {
            ai.selectedModels.gemini = '';
            S.aiModel('gemini', '');
          }
        }
        if (Array.isArray(fresh.codex) && fresh.codex.length) {
          ai.modelLists.codex = fresh.codex;
          // a saved Codex model that left the live list falls back to the model of Codex's own settings
          const cCur = ai.selectedModels.codex;
          if (cCur && !fresh.codex.some((m) => m.id === cCur) && fresh.codex.length > 1) {
            ai.selectedModels.codex = '';
            S.aiModel('codex', '');
          }
        }
        if (fresh.geminiKind !== undefined) {
          ai.providers.geminiKind = fresh.geminiKind;
        }
        renderAiModelOptions();
        updateAiModelLabel();
      }
    } catch (e) {
      // keep existing list
    } finally {
      ai.refreshingModels = false;
      aiButtons();
    }
    return ai.modelLists;
  }

  function setAiVisible(on, save = true) {
    state.showAi = !!on;
    $('ai-panel').hidden = !state.showAi;
    $('split-ai').hidden = !state.showAi;
    $('btn-ai').classList.toggle('on', state.showAi);
    applyLayout();
    if (save) {
      S.aiOpen(state.showAi);
    }
    if (state.showAi) {
      aiHint();
    }
    if (editor) {
      editor.layout();
    }
  }

  function toggleAi() {
    setAiVisible(!state.showAi);
    if (state.showAi) {
      $('ai-input').focus();
    } else if (editor && state.active && state.active.model && !state.active.mdView) {
      editor.focus();
    }
  }

  function aiAdd(el) {
    const log = $('ai-log');
    const hint = log.querySelector('.ai-empty');
    if (hint) {
      hint.remove();
    }
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 60;
    log.appendChild(el);
    if (atEnd) {
      log.scrollTop = log.scrollHeight;
    }
    return el;
  }

  function aiHint() {
    const log = $('ai-log');
    if (log.childElementCount > 0) {
      return;
    }
    const d = document.createElement('div');
    d.className = 'ai-empty';
    const lines = [
      [`열린 프로젝트에 대해 요청하면 ${aiProviderLabel()}가 파일을 고치고, IDE가 바로 다시 읽어 보여 줍니다.`, ''],
      ...(aiPromptExamples.length ? aiPromptExamples : ['이 프로그램이 하는 일을 설명해 줘']).map((x) => ['예: ', x]),
      ['예: ', '이 오류를 고쳐 줘 (지금 파일과 고른 부분이 함께 갑니다)'],
      ['AI가 바꾼 것은 편집기에서 Ctrl+Z로 되돌릴 수 있습니다.', ''],
    ];
    for (const [a, b] of lines) {
      const p = document.createElement('div');
      p.append(a);
      if (b) {
        const em = document.createElement('b');
        em.textContent = b;
        p.append(em);
      }
      d.appendChild(p);
    }
    log.appendChild(d);
  }

  function aiNote(text, cls = '') {
    const d = document.createElement('div');
    d.className = `ai-note ${cls}`.trim();
    d.textContent = text;
    return aiAdd(d);
  }

  function aiRender(msgId) {
    ai.pending.add(msgId);
    if (ai.pending.size > 1) {
      return;
    }
    requestAnimationFrame(() => {
      const log = $('ai-log');
      const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 120;
      for (const id of ai.pending) {
        const b = ai.bubbles.get(id);
        if (b) {
          b.innerHTML = DOMPurify.sanitize(unhandle(marked.parse(ai.raw.get(id) || '')));
        }
      }
      ai.pending.clear();
      if (atEnd) {
        log.scrollTop = log.scrollHeight;
      }
    });
  }

  function aiText(msgId, text, whole) {
    let b = ai.bubbles.get(msgId);
    if (!b) {
      b = document.createElement('div');
      b.className = 'ai-msg ai-bot';
      ai.bubbles.set(msgId, b);
      ai.raw.set(msgId, '');
      aiAdd(b);
    }
    ai.raw.set(msgId, whole ? text : ai.raw.get(msgId) + text);
    aiRender(msgId);
  }

  const winPath = (f) => f.replace(/\//g, '\\');

  function aiToolLabel(name, input) {
    const f = input.file_path || input.notebook_path || input.path || '';
    const r = f ? rel(winPath(f)) : '';
    switch (name) {
      case 'Read': return `📄 읽음 ${r}`;
      case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `✎ 고침 ${r}`;
      case 'Write': return `✎ 씀 ${r}`;
      case 'Delete': return `🗑 지움 ${r}`;
      case 'Glob': return `🔍 찾음 ${input.pattern || ''}`;
      case 'Grep': return `🔍 찾음 "${input.pattern || ''}"`;
      case 'Bash': return `$ ${input.command || ''}`;
      case 'TodoWrite': return '☑ 할 일 목록';
      case 'WebFetch': return `🌐 ${input.url || ''}`;
      case 'WebSearch': return `🌐 검색 ${input.query || ''}`;
      default: return `🔧 ${name}`;
    }
  }

  // tab t read again from the disk, after the AI wrote it. Not when it has unsaved edits. True when it changed.
  async function reloadFromDisk(t) {
    if (!t.model) {
      const kind = kindOf(t);
      if (kind && kind.reload) {
        await kind.reload(t);           // (a picture or a sound: read again)
      }
      return false;
    }
    const r = await S.read(t.path);
    if (r.error || !state.tabs.includes(t)) {
      return false;
    }
    const model = t.model;
    if (r.text.replace(/\r\n/g, '\n') === model.getValue().replace(/\r\n/g, '\n')) {
      return false;
    }
    if (isDirty(t)) {
      aiNote(`${rel(t.path)}: 저장하지 않은 고침이 있어서 AI가 바꾼 내용을 가져오지 않았습니다.`, 'warn');
      return false;
    }
    model.pushStackElement();
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: r.text }], () => null);
    model.pushStackElement();                     // (one Ctrl+Z takes the whole change back)
    t.saved = model.getAlternativeVersionId();
    t.bom = r.bom;
    if (state.active === t) {
      showMd(t);
    }
    renderTabs();
    return true;
  }

  let aiTreeTimer = null;
  function aiFileChanged(file) {
    const f = winPath(file).toLowerCase();
    ai.changed.add(f);
    const t = state.tabs.find((x) => x.path.toLowerCase() === f);
    if (t) {
      reloadFromDisk(t);
    }
    clearTimeout(aiTreeTimer);
    aiTreeTimer = setTimeout(refreshTree, 300);
  }

  function aiThumbnail(item) {
    const img = new Image();
    img.src = item.thumb;
    img.alt = img.title = item.name;
    return img;
  }

  function renderAiImages() {
    const tray = $('ai-images');
    tray.replaceChildren();
    tray.hidden = !ai.images.length;
    for (const item of ai.images) {
      const tile = document.createElement('div');
      tile.className = 'ai-image';
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = `${item.name} 삭제`;
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => {
        ai.images = ai.images.filter((x) => x !== item);
        renderAiImages();
        $('ai-input').focus();
      };
      tile.append(item.thumb ? aiThumbnail(item) : '…', remove);
      tray.append(tile);
    }
    $('btn-ai-send').disabled = ai.running || ai.images.some((x) => !x.url);
  }

  function clearAiImages() {
    ai.images = [];
    renderAiImages();
  }

  async function loadAiImage(file, item) {
    const limit = ai.imageLimits.bytes;
    const tooLarge = `그림 한 장은 ${limit / 1048576} MB까지 첨부할 수 있습니다.`;
    let url;
    if (typeof file === 'string') {
      const result = await S.readImage(file);
      if (result.error) {
        throw new Error(result.error);
      }
      if (result.bytes > limit) {
        throw new Error(tooLarge);
      }
      url = result.dataUrl;
    } else {
      if (file.size > limit) {
        throw new Error(tooLarge);
      }
      url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        // Windows may not have a registered MIME type for a file extension.
        const ext = file.name.split('.').pop().toLowerCase();
        const type = /^(png|jpe?g|gif|webp|bmp)$/.test(ext) ? 'image/' + (ext === 'jpg' ? 'jpeg' : ext) : '';
        reader.readAsDataURL(type && (!file.type || file.type === 'application/octet-stream')
          ? file.slice(0, file.size, type) : file);
      });
    }
    if (!/^data:image\/(png|jpeg|webp|gif|bmp);base64,/.test(url)) {
      throw new Error('PNG, JPG, WebP, GIF, BMP 그림을 선택해 주세요.');
    }
    const img = new Image();
    img.src = url;
    await img.decode();
    if (!ai.images.includes(item)) {
      return;
    }
    // Keep only the small preview in the transcript. BMP is sent as PNG.
    const canvas = document.createElement('canvas');
    const draw = (scale) => {
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    };
    if (url.startsWith('data:image/bmp;')) {
      url = draw(1);
      if (url === 'data:,' || url.length > 'data:image/png;base64,'.length + Math.ceil(limit / 3) * 4) {
        throw new Error(tooLarge);
      }
    }
    item.thumb = draw(Math.min(1, 128 / img.naturalWidth, 104 / img.naturalHeight));
    item.url = url;
  }

  function addAiImages(files) {
    for (const file of files) {
      if (ai.images.length >= ai.imageLimits.count) {
        aiNote(`그림은 한 번에 ${ai.imageLimits.count}장까지 첨부할 수 있습니다.`, 'warn');
        break;
      }
      const item = { name: typeof file === 'string' ? file.split(/[\\/]/).pop() : file.name };
      ai.images.push(item);
      loadAiImage(file, item).catch((err) => {
        if (ai.images.includes(item)) {
          ai.images = ai.images.filter((x) => x !== item);
          aiNote(`${item.name} 첨부 실패 · ${err.message}`, 'warn');
        }
      }).finally(renderAiImages);
    }
    renderAiImages();
    $('ai-input').focus();
  }

  function aiButtons() {
    $('btn-ai-send').disabled = ai.running || ai.images.some((x) => !x.url);
    $('btn-ai-stop').disabled = !ai.running;
    $('btn-ai-new').disabled = ai.running;
    $('ai-provider').disabled = ai.running;
    $('ai-model-select').disabled = ai.running;
    $('ai-effort-select').disabled = ai.running;
    $('btn-ai-models-refresh').disabled = ai.running || ai.refreshingModels;
    const st = $('ai-status');
    st.classList.toggle('busy', ai.running);
    clearInterval(ai.timer);
    if (ai.running) {
      const tick = () => { st.textContent = `일하는 중… ${Math.round((Date.now() - ai.started) / 1000)}초`; };
      tick();
      ai.timer = setInterval(tick, 1000);
    } else if (ai.refreshingModels) {
      st.textContent = '최신 모델 확인 중…';
    } else {
      st.textContent = ai.session ? '대화 이어짐' : '';
    }
  }

  // [IDE: the file in the editor, the cursor's line, the selection] before the request
  function aiContext() {
    const t = state.active;
    if (!t || !t.model || !editor || editor.getModel() !== t.model) {
      return '';
    }
    const pos = editor.getPosition();
    let s = `[IDE: 지금 편집기의 파일 ${rel(t.path)}${pos ? `, 커서 ${pos.lineNumber}줄` : ''}`;
    const sel = editor.getSelection();
    if (sel && !sel.isEmpty()) {
      let text = t.model.getValueInRange(sel);
      if (text.length > 6000) {
        text = `${text.slice(0, 6000)}\n…(뒤는 줄임)`;
      }
      s += `, 고른 부분 ${sel.startLineNumber}~${sel.endLineNumber}줄:\n\`\`\`\n${text}\n\`\`\`\n`;
    }
    return `${s}]\n\n`;
  }

  // Plugin commands own a single response, including any playback after the CLI exits.
  // Keep their prompts, structured output and session IDs out of the normal conversation.
  function stopAi(reason, opts = {}) {
    const cmd = ai.command;
    if (cmd) {
      if (opts && opts.keepPartial) cmd.keepPartial = true;
      if (reason instanceof Error) cmd.error = reason.message;
      if (cmd.controller.signal.aborted) return;
      cmd.controller.abort();
      if (!cmd.sent || cmd.ended) return;
    }
    S.aiStop();
  }

  const aiCmdPopup = { items: [], index: 0 };

  function hideAiCmdPopup() {
    aiCmdPopup.items = [];
    aiCmdPopup.index = 0;
    const pop = $('ai-cmd-popup');
    if (pop) {
      pop.hidden = true;
      pop.textContent = '';
    }
  }

  function renderAiCmdPopup() {
    const pop = $('ai-cmd-popup');
    if (!pop) return;
    if (!aiCmdPopup.items.length) {
      pop.hidden = true;
      pop.textContent = '';
      return;
    }
    pop.textContent = '';
    aiCmdPopup.items.forEach((item, i) => {
      const row = document.createElement('div');
      row.className = 'ai-cmd-item' + (i === aiCmdPopup.index ? ' on' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === aiCmdPopup.index));
      row.dataset.cmd = item.name;
      const head = document.createElement('div');
      head.className = 'ai-cmd-head';
      const nm = document.createElement('span');
      nm.className = 'ai-cmd-name';
      nm.textContent = '/' + item.name;
      head.append(nm);
      if (item.usage) {
        const u = document.createElement('span');
        u.className = 'ai-cmd-usage';
        u.textContent = item.usage;
        head.append(u);
      }
      row.append(head);
      if (item.description) {
        const d = document.createElement('div');
        d.className = 'ai-cmd-desc';
        d.textContent = item.description;
        row.append(d);
      }
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applyAiCmdPopup(i);
      });
      pop.append(row);
    });
    pop.hidden = false;
  }

  function updateAiCmdPopup() {
    const box = $('ai-input');
    if (!box || ai.running || !aiCommands.size) {
      hideAiCmdPopup();
      return;
    }
    const v = box.value;
    const m = /^\/([a-z][\w-]*)?$/i.exec(v);
    if (!m) {
      hideAiCmdPopup();
      return;
    }
    const prefix = (m[1] || '').toLowerCase();
    const items = [];
    for (const [name, entry] of aiCommands.entries()) {
      if (!prefix || name.startsWith(prefix)) {
        items.push({ name, ...entry });
      }
    }
    aiCmdPopup.items = items;
    if (aiCmdPopup.index >= items.length) aiCmdPopup.index = 0;
    renderAiCmdPopup();
  }

  function applyAiCmdPopup(idx = aiCmdPopup.index) {
    const item = aiCmdPopup.items[idx];
    if (!item) return false;
    const box = $('ai-input');
    box.value = `/${item.name} `;
    hideAiCmdPopup();
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    return true;
  }

  async function commandEvent(cmd, ev) {
    const signal = cmd.controller.signal;
    if (ev.kind !== 'end') {
      if (signal.aborted) return;
      try {
        if (ev.kind === 'text' || ev.kind === 'textFull') {
          cmd.received = true;
          cmd.job.write(ev.text, ev.kind === 'textFull', ev.msgId);
        } else if (ev.kind === 'result') {
          if (!ev.ok) throw new Error(ev.text || 'AI 요청에 실패했습니다.');
          if (!cmd.received && ev.text) cmd.job.write(ev.text, true, 'result');
        }
      } catch (err) {
        cmd.error = err.message;
        stopAi();
      }
      return;
    }
    cmd.ended = true;
    // a command's closing message: text, or { text, level: 'warn' } for one to be noticed
    const note = (message, fallback) => {
      if (message && typeof message === 'object') aiNote(message.text || fallback, message.level === 'warn' ? 'warn' : '');
      else aiNote(message || fallback);
    };
    try {
      if (cmd.keepPartial && typeof cmd.job.keepPartial === 'function') {
        note(await cmd.job.keepPartial(), '✓ 여기까지 적용했습니다.');
      } else {
        if (cmd.error) throw new Error(cmd.error);
        if (ev.stopped || signal.aborted) throw new Error('요청을 취소했습니다.');
        if (ev.code !== 0) throw new Error(ev.stderr || `AI 실행 오류 (${ev.code})`);
        note(await cmd.job.finish(), '✓ 끝');
      }
    } catch (err) {
      cmd.controller.abort();
      aiNote(cmd.error || err.message, 'warn');
    } finally {
      ai.command = null;
      ai.running = false;
      aiButtons();
    }
  }

  async function aiSend(given) {
    const box = $('ai-input');
    const draft = given !== undefined ? given : box.value;
    const images = given === undefined ? ai.images.slice() : [];
    const text = draft.trim();
    if ((!text && !images.length) || ai.running || images.some((x) => !x.url)) {
      return false;
    }
    if (!state.showAi) {
      setAiVisible(true);
    }
    if (!state.folder) {
      aiNote('먼저 프로젝트 폴더를 열어 주세요(파일 → 폴더 열기).', 'warn');
      return false;
    }
    if (ai.folder !== state.folder) {
      if (ai.folder) {
        aiNote(`폴더가 바뀌어 새 대화로 시작합니다: ${state.folder}`);
      }
      for (const k of AI_PROVIDERS) {
        ai.sessions[k] = null;
      }
      ai.session = null;
      ai.folder = state.folder;
    }
    hideAiCmdPopup();
    const match = /^\/([a-z][\w-]*)(?:\s+|$)/i.exec(text);
    const entry = match && aiCommands.get(match[1].toLowerCase());
    if (match && !entry) {
      const avail = [...aiCommands.keys()].map((k) => '/' + k);
      const hint = avail.length ? ` 사용 가능한 명령: ${avail.join(', ')}` : ' 현재 열린 환경에 등록된 명령이 없습니다.';
      aiNote(`알 수 없는 명령입니다: /${match[1]}.${hint}`, 'warn');
      return false;
    }
    const handler = entry ? entry.handler : null;
    const cmd = handler ? { controller: new AbortController() } : null;
    ai.command = cmd;
    ai.running = true;                           // (no second request while this one is being prepared)
    ai.started = Date.now();
    aiButtons();
    let r;
    try {
      if (cmd) {
        const { signal } = cmd.controller;
        cmd.job = await handler({ argument: text.slice(match[0].length), folder: state.folder, signal, stop: stopAi, provider: ai.provider });
        if (signal.aborted) throw new Error('요청을 취소했습니다.');
      }
      const dirty = cmd ? [] : state.tabs.filter(isDirty);
      if (dirty.length) {
        await saveAll();
        aiNote(`저장하지 않은 파일 ${dirty.length}개를 먼저 저장했습니다(AI는 디스크의 파일을 읽습니다).`);
      }
      if (state.folder !== ai.folder || images.some((item) => !ai.images.includes(item))) {
        throw new Error('프로젝트나 첨부 그림이 바뀌었습니다. 확인 후 다시 보내 주세요.');
      }
      const extraImages = (cmd && Array.isArray(cmd.job.images)) ? cmd.job.images : [];
      const sendImages = [...extraImages, ...images.map((item) => item.url)].slice(0, ai.imageLimits.count);
      if (cmd) cmd.sent = true;
      r = await S.aiSend({
        provider: ai.provider,
        model: ai.selectedModels[ai.provider] || '',
        folder: state.folder,
        text: cmd ? cmd.job.prompt : aiContext() + (text || '첨부한 그림을 설명해 주세요.'),
        outputOnly: !!cmd,
        fast: !!cmd?.job.fast,
        images: sendImages,
        effort: ai.provider === 'codex' ? ai.codexEffort : '',
        session: cmd ? null : ai.session,
        allowBash: !cmd && $('ai-allow-bash').checked,
      });
    } catch (err) {
      r = { error: err.message };
    }
    if (!r || r.error) {
      if (cmd) cmd.controller.abort();
      ai.command = null;
      ai.running = false;
      aiNote(r ? r.error : 'AI를 시작하지 못했습니다.', 'error');
      aiButtons();
      return false;
    }
    const u = document.createElement('div');
    u.className = 'ai-msg ai-user';
    u.textContent = text;
    if (images.length) {
      const previews = document.createElement('div');
      previews.className = 'ai-sent-images';
      previews.append(...images.map(aiThumbnail));
      u.append(previews);
      ai.images = ai.images.filter((item) => !images.includes(item));
      renderAiImages();
    }
    aiAdd(u);
    if (cmd && cmd.job.notice) aiNote(String(cmd.job.notice));
    if (cmd && r.model && r.model !== ai.selectedModels[ai.provider]) {
      aiNote(`이번 요청은 ${r.model}로 처리합니다.`);
    } else if (cmd && ai.provider === 'codex' && r.effort && r.effort !== ai.codexEffort) {
      aiNote(`이번 요청은 추론 강도 ${r.effort}로 처리합니다.`);
    }
    $('ai-log').scrollTop = $('ai-log').scrollHeight;
    if (given === undefined && box.value === draft) {
      box.value = '';
    }
    ai.gotResult = false;
    ai.changed.clear();
    aiButtons();
    return true;
  }

  async function aiEvent(ev) {
    if (ai.command) return commandEvent(ai.command, ev);
    if (ev.kind === 'session') {
      if (ev.id) {
        ai.session = ev.id;
        ai.sessions[ai.provider] = ev.id;
      }
      if (ev.model) {
        ai.resolvedModels[ai.provider] = ev.model;
        updateAiModelLabel();
      }
    } else if (ev.kind === 'text') {
      aiText(ev.msgId, ev.text, false);
    } else if (ev.kind === 'textFull') {
      aiText(ev.msgId, ev.text, true);
    } else if (ev.kind === 'tool') {
      const d = document.createElement('div');
      const f = ev.input.file_path || ev.input.notebook_path || '';
      const writes = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Delete'].includes(ev.name);
      d.className = `ai-tool${f ? ' file' : ''}${writes ? ' write' : ''}`;
      d.textContent = aiToolLabel(ev.name, ev.input);
      d.title = ev.name === 'Bash' ? ev.input.command || '' : f || ev.name;
      if (f) {
        d.dataset.file = winPath(f);
      }
      ai.tools.set(ev.id, d);
      aiAdd(d);
    } else if (ev.kind === 'toolDone') {
      const d = ai.tools.get(ev.id);
      if (d && ev.error) {
        d.classList.add('failed');
        d.textContent += '  (실패)';
      }
      if (ev.file) {
        aiFileChanged(ev.file);
      }
    } else if (ev.kind === 'result') {
      ai.gotResult = true;
      if (!ev.ok) {
        aiNote(ev.text || 'AI가 일을 끝내지 못했습니다.', 'error');
      }
      for (const dn of ev.denials) {
        if (dn.tool === 'Bash') {
          aiNote(`막힌 명령: ${dn.input.command || ''}\n아래 '명령 실행 허용'을 켜고 다시 요청하면 실행할 수 있습니다.`, 'warn');
        } else {
          const f = dn.input.file_path || dn.input.path || '';
          aiNote(`막힌 동작: ${dn.tool}${f ? ` ${rel(winPath(f))}` : ''} (작업 폴더 밖이거나 허용하지 않은 일)`, 'warn');
        }
      }
      aiNote(`${ev.ok ? '✓ 끝' : '끝'} · ${(ev.ms / 1000).toFixed(1)}초${ev.cost ? ` · $${ev.cost.toFixed(4)}` : ''}`);
    } else if (ev.kind === 'end') {
      ai.running = false;
      if (ev.stopped) {
        aiNote('■ 멈췄습니다. 그때까지 고친 파일은 그대로 남습니다.', 'warn');
      } else if (!ai.gotResult) {
        aiNote(`${aiProviderLabel()}가 답 없이 끝났습니다(코드 ${ev.code}).${ev.stderr ? `\n${ev.stderr.trim()}` : ''}`, 'error');
      }
      aiButtons();
      await refreshTree();
      let n = 0;
      for (const t of state.tabs.slice()) {
        if ((t.model || ai.changed.has(t.path.toLowerCase())) && await reloadFromDisk(t)) {
          n++;
        }
      }
      if (ai.changed.size || n) {
        aiNote(`바뀐 파일 ${Math.max(ai.changed.size, n)}개를 IDE에 반영했습니다.`);
      }
      ai.changed.clear();
    }
  }

  function aiNew() {
    if (ai.running) {
      return;
    }
    for (const k of AI_PROVIDERS) {
      ai.sessions[k] = null;
    }
    ai.session = null;
    ai.bubbles.clear();
    clearAiImages();
    ai.raw.clear();
    ai.tools.clear();
    $('ai-log').textContent = '';
    aiHint();
    aiButtons();
    $('ai-input').focus();
  }

  // ---------------------------------------------------------------- modal dialogs

  let modalOnClose = null;

  function closeModal() {
    $('modal-backdrop').hidden = true;
    $('modal-body').textContent = '';
    $('modal-actions').textContent = '';
    $('modal-dialog').style.width = '';
    const f = modalOnClose;
    modalOnClose = null;
    if (f) {
      f();
    }
    const activeKind = state.active ? kindOf(state.active) : null;
    if (activeKind && activeKind.refocus && activeKind.refocus(state.active)) {
      // (the view of the tab's kind took the focus back)
    } else if (editor && state.active && state.active.model) {
      editor.focus();
    }
  }

  // A dialog for a page of its own (the dot editor's): spec = { title, body, width, actions: [{label, primary, onClick}],
  // onClose }. → { close(), buttons } (the buttons in the order of the actions)
  function dialogOf(spec) {
    openModal({ title: spec.title, bodyEl: spec.body, actions: spec.actions });
    if (spec.width) {
      $('modal-dialog').style.width = `${spec.width}px`;
    }
    modalOnClose = spec.onClose || null;
    return { buttons: [...$('modal-actions').children], close: () => closeModal() };
  }

  function openModal({ title, bodyEl, actions }) {
    closeMenu();
    $('modal-title').textContent = title;
    const body = $('modal-body');
    body.textContent = '';
    body.appendChild(bodyEl);
    const bar = $('modal-actions');
    bar.textContent = '';
    for (const a of actions) {
      const b = document.createElement('button');
      b.textContent = a.label;
      if (a.primary) {
        b.className = 'btn-primary';
      }
      b.addEventListener('click', a.onClick);
      bar.appendChild(b);
    }
    $('modal-backdrop').hidden = false;
  }

  async function openNewProjectModal(presetParent) {
    let parentDir = presetParent || await S.pickFolder('새 프로젝트를 만들 상위 폴더 선택');
    if (!parentDir) {
      return;
    }
    const wrap = document.createElement('div');
    const pathRow = document.createElement('div');
    pathRow.className = 'modal-path-row';
    const pathText = document.createElement('span');
    pathText.className = 'modal-path-text';
    pathText.textContent = `상위 폴더: ${parentDir}`;
    pathText.title = parentDir;
    const changeBtn = document.createElement('button');
    changeBtn.textContent = '변경...';
    changeBtn.addEventListener('click', async () => {
      const picked = await S.pickFolder('새 프로젝트를 만들 상위 폴더 선택');
      if (picked) {
        parentDir = picked;
        pathText.textContent = `상위 폴더: ${parentDir}`;
        pathText.title = parentDir;
      }
    });
    pathRow.append(pathText, changeBtn);

    const nameLabel = document.createElement('div');
    nameLabel.className = 'modal-field-label';
    nameLabel.textContent = '프로젝트 이름 (폴더 이름)';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = 'my-project';

    const tplLabel = document.createElement('div');
    tplLabel.className = 'modal-field-label';
    tplLabel.textContent = '종류';
    const radios = document.createElement('div');
    radios.className = 'modal-radios';
    const makeRadio = (val, text, checked) => {
      const lbl = document.createElement('label');
      const r = document.createElement('input');
      r.type = 'radio';
      r.name = 'sofia-project-tpl';
      r.value = val;
      r.checked = checked;
      lbl.append(r, document.createTextNode(text));
      return { lbl, r };
    };
    // the kinds: the console project, then the plugins' (a pixel game); example: the name its field suggests
    const tplRadios = projectTemplates.map((p, i) => makeRadio(p.id, p.label, i === 0));
    radios.append(...tplRadios.map((x) => x.lbl));
    const showExample = () => {         // (the name the kind suggests, shown when the field is empty)
      const picked = tplRadios.findIndex((x) => x.r.checked);
      inp.placeholder = `예: ${(projectTemplates[picked] && projectTemplates[picked].example) || 'my-project'}`;
    };
    tplRadios.forEach((x) => x.r.addEventListener('change', showExample));
    showExample();

    const err = document.createElement('div');
    err.className = 'modal-error';
    wrap.append(pathRow, nameLabel, inp, tplLabel, radios, err);

    const submit = async () => {
      const picked = tplRadios.find((x) => x.r.checked);
      const tpl = picked ? picked.r.value : 'console';
      const r = await createNewProject(parentDir, inp.value, tpl);
      if (r.error) {
        err.textContent = r.error;
        inp.focus();
        return;
      }
      closeModal();
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    openModal({
      title: '새 프로젝트 만들기',
      bodyEl: wrap,
      actions: [
        { label: '취소', onClick: closeModal },
        { label: '만들기', primary: true, onClick: submit },
      ],
    });
    inp.focus();
    inp.select();
  }

  function openNewFileModal() {
    if (!state.folder) {
      appendOutput('새 파일을 만들려면 먼저 폴더를 열어 주세요.\n', 'info');
      openPanelTab('output');
      return;
    }
    const wrap = document.createElement('div');
    const note = document.createElement('div');
    note.textContent = `만들 위치: ${state.folder}`;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.placeholder = '예: hello.sf 또는 game/enemy.sf';
    inp.value = 'untitled.sf';
    const err = document.createElement('div');
    err.className = 'modal-error';
    wrap.append(note, inp, err);

    const submit = async () => {
      const r = await createNewFile(inp.value);
      if (r.error) {
        err.textContent = r.error;
        inp.focus();
        return;
      }
      closeModal();
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    openModal({
      title: '새 파일 만들기',
      bodyEl: wrap,
      actions: [
        { label: '취소', onClick: closeModal },
        { label: '만들기', primary: true, onClick: submit },
      ],
    });
    inp.focus();
    inp.setSelectionRange(0, inp.value.lastIndexOf('.'));
  }

  function openShortcutsModal() {
    const rows = [
      ['Ctrl+Shift+N', '새 프로젝트 만들기'],
      ['Ctrl+N', '새 파일 만들기'],
      ['Ctrl+O', '폴더 열기'],
      ['Ctrl+S / Ctrl+Shift+S', '저장 / 모두 저장'],
      ['Ctrl+W', '현재 탭 닫기'],
      ['F5', '지금 파일 실행'],
      ['F6', '프로젝트(main.sf) 실행'],
      ['Ctrl+F5', 'C 실행기로 실행'],
      ['Shift+F5', '실행 멈춤'],
      ['Ctrl+F / Ctrl+H', '찾기 / 바꾸기'],
      ['Ctrl+G / Ctrl+/', '줄로 이동 / 줄 주석 전환'],
      ['Ctrl+B / Ctrl+J', '탐색기 / 하단 패널 토글'],
      ...shortcutHelp,
      ['Ctrl+Shift+V', 'Markdown 보기 / 편집 (.md 파일)'],
      ['Ctrl+Shift+A', 'AI 창 (Claude Code) 열고 닫기'],
      ['Alt+Z', '자동 줄바꿈 전환'],
      ['Ctrl+= / Ctrl+- / Ctrl+0', '글자 크기 키우기 / 줄이기 / 초기화'],
      ['F12', '개발자 도구'],
    ];
    const table = document.createElement('table');
    table.className = 'shortcut-table';
    for (const [k, desc] of rows) {
      const tr = document.createElement('tr');
      const td1 = document.createElement('td');
      td1.textContent = k;
      const td2 = document.createElement('td');
      td2.textContent = desc;
      tr.append(td1, td2);
      table.appendChild(tr);
    }
    openModal({
      title: '단축키 안내',
      bodyEl: table,
      actions: [{ label: '닫기', primary: true, onClick: closeModal }],
    });
  }

  function openAboutModal() {
    const box = document.createElement('div');
    const lines = [
      `Sofia Pixel IDE v${state.versions.ide || '0.3.0'}`,
      state.versions.sofiaScript ? `SofiaScript v${state.versions.sofiaScript}` : 'SofiaScript 버전 확인 불가',
      state.versions.tauri
        ? `Tauri v${state.versions.tauri} · Rust 네이티브 백엔드`
        : `Electron ${state.versions.electron || '-'} · Chromium ${state.versions.chrome || '-'}`,
      state.versions.pixelExe ? `Pixel 호스트: ${state.versions.pixelExe}` : '',
      `문법 색칠: ${state.grammar || '-'}`,
      `입력 방식: ${editor && editor.getOption(monaco.editor.EditorOption.editContext) ? 'EditContext' : 'textarea'}`,
    ].filter(Boolean);
    for (const l of lines) {
      const p = document.createElement('div');
      p.textContent = l;
      box.appendChild(p);
    }
    openModal({
      title: 'Sofia Pixel IDE 정보',
      bodyEl: box,
      actions: [{ label: '확인', primary: true, onClick: closeModal }],
    });
  }

  // ---------------------------------------------------------------- menu bar

  const MENUS = [
    {
      id: 'file',
      label: '파일',
      items: () => [
        { id: 'file.newProject', label: '새 프로젝트...', shortcut: 'Ctrl+Shift+N', action: () => openNewProjectModal() },
        { id: 'file.new', label: '새 파일...', shortcut: 'Ctrl+N', enabled: !!state.folder, action: openNewFileModal },
        { id: 'file.openFolder', label: '폴더 열기...', shortcut: 'Ctrl+O', action: pickFolder },
        { id: 'file.recent', label: '최근 폴더', submenu: recentItems },
        { sep: true },
        { id: 'file.save', label: '저장', shortcut: 'Ctrl+S', enabled: textTab(), action: () => state.active && save(state.active) },
        { id: 'file.saveAll', label: '모두 저장', shortcut: 'Ctrl+Shift+S', enabled: state.tabs.some(isDirty), action: saveAll },
        { sep: true },
        { id: 'file.closeTab', label: '탭 닫기', shortcut: 'Ctrl+W', enabled: !!state.active, action: () => state.active && closeTab(state.active) },
        { id: 'file.closeAll', label: '모든 탭 닫기', enabled: state.tabs.length > 0, action: closeAllTabs },
        { sep: true },
        { id: 'file.rename', label: '이름 바꾸기', shortcut: 'F2', enabled: !!getRenameTargetPath(), action: () => startInlineRename() },
        { id: 'file.refresh', label: '폴더 트리 새로고침', enabled: !!state.folder, action: refreshTree },
        { id: 'file.exit', label: '끝내기', shortcut: 'Alt+F4', action: () => S.closeWindow() },
      ],
    },
    {
      id: 'edit',
      label: '편집',
      items: () => [
        { id: 'edit.undo', label: '실행 취소', shortcut: 'Ctrl+Z', enabled: textTab(), action: () => triggerEditor('undo') },
        { id: 'edit.redo', label: '다시 실행', shortcut: 'Ctrl+Y', enabled: textTab(), action: () => triggerEditor('redo') },
        { sep: true },
        { id: 'edit.cut', label: '잘라내기', shortcut: 'Ctrl+X', enabled: textTab(), action: () => { if (editor) { editor.focus(); document.execCommand('cut'); } } },
        { id: 'edit.copy', label: '복사', shortcut: 'Ctrl+C', enabled: textTab(), action: () => { if (editor) { editor.focus(); document.execCommand('copy'); } } },
        { id: 'edit.paste', label: '붙여넣기', shortcut: 'Ctrl+V', enabled: textTab(), action: () => { if (editor) { editor.focus(); document.execCommand('paste'); } } },
        { sep: true },
        { id: 'edit.find', label: '찾기', shortcut: 'Ctrl+F', enabled: textTab(), action: () => runEditorAction('actions.find') },
        { id: 'edit.replace', label: '바꾸기', shortcut: 'Ctrl+H', enabled: textTab(), action: () => runEditorAction('editor.action.startFindReplaceAction') },
        { id: 'edit.gotoLine', label: '줄로 이동...', shortcut: 'Ctrl+G', enabled: textTab(), action: () => runEditorAction('editor.action.gotoLine') },
        { sep: true },
        { id: 'edit.comment', label: '줄 주석 전환', shortcut: 'Ctrl+/', enabled: textTab(), action: () => runEditorAction('editor.action.commentLine') },
        { id: 'edit.selectAll', label: '모두 선택', shortcut: 'Ctrl+A', enabled: textTab(), action: selectAllEditor },
      ],
    },
    {
      id: 'run',
      label: '실행',
      items: () => {
        const hasSf = !!(state.active && state.active.path.endsWith('.sf'));
        return [
          { id: 'run.file', label: '지금 파일 실행', shortcut: 'F5', enabled: hasSf, action: () => run('file') },
          { id: 'run.project', label: '프로젝트 실행 (main.sf)', shortcut: 'F6', enabled: !!state.project, action: () => run('project') },
          { id: 'run.c', label: 'C 실행기로 실행', shortcut: 'Ctrl+F5', enabled: hasSf, action: () => run('c') },
          { sep: true },
          { id: 'run.stop', label: '멈춤', shortcut: 'Shift+F5', enabled: !!state.run, action: stop },
          { id: 'run.clearOutput', label: '출력 지우기', action: clearOutput },
        ];
      },
    },
    {
      id: 'view',
      label: '보기',
      items: () => [
        { id: 'view.toolbar', label: '툴바', checked: state.showToolbar, action: toggleToolbar },
        { id: 'view.toolbarReset', label: '  툴바 순서 초기화', enabled: toolbarOrder().join('\n') !== toolbarArrange.first.join('\n'),
          action: resetToolbarOrder },
        { id: 'view.sidebar', label: '사이드바', shortcut: 'Ctrl+B', checked: state.showSidebar, action: toggleSidebar },
        { id: 'view.sideFiles', label: '  파일', checked: state.showSidebar && state.sideView === 'files', action: () => showSideView('files') },
        { id: 'view.sideLibs', label: '  라이브러리', checked: state.showSidebar && state.sideView === 'libs', action: () => showSideView('libs') },
        { id: 'view.panel', label: '하단 패널 (출력/문제)', shortcut: 'Ctrl+J', checked: state.showPanel, action: togglePanel },
        { id: 'view.ai', label: 'AI 창 (Claude Code)', shortcut: 'Ctrl+Shift+A', checked: state.showAi, action: toggleAi },
        { sep: true },
        { id: 'view.output', label: '출력 창', action: () => openPanelTab('output') },
        { id: 'view.problems', label: '문제 창', action: () => openPanelTab('problems') },
        { sep: true },
        { id: 'view.wordWrap', label: '자동 줄바꿈', shortcut: 'Alt+Z', checked: state.wordWrap, action: toggleWordWrap },
        { id: 'view.minimap', label: '미니맵 (코드 전체를 오른쪽에 작게)', checked: state.minimap, action: toggleMinimap },
        { id: 'view.markdown', label: 'Markdown 보기 / 편집', shortcut: 'Ctrl+Shift+V', checked: isMd(state.active) && !!state.active.mdView, enabled: isMd(state.active), action: toggleMdView },
        { id: 'view.zoomIn', label: '글자 크게', shortcut: 'Ctrl+=', action: () => changeFontSize(1) },
        { id: 'view.zoomOut', label: '글자 작게', shortcut: 'Ctrl+-', action: () => changeFontSize(-1) },
        { id: 'view.zoomReset', label: '글자 크기 초기화', shortcut: 'Ctrl+0', action: () => setFontSize(FONT_DEFAULT) },
        { sep: true },
        { id: 'view.resetLayout', label: '레이아웃 초기화', action: resetLayoutAll },
        { id: 'view.devtools', label: '개발자 도구', shortcut: 'F12', action: () => S.toggleDevTools() },
      ],
    },
    // (the 도구 and Lib menus are the plugins': ide.addMenu)
    {
      id: 'examples',
      label: '예제',
      items: () => exampleKinds().map((kind) => ({
        id: `examples.${kind}`,
        label: kind,
        submenu: () => exampleItems(kind),
      })),
    },
    {
      id: 'help',
      label: '도움말',
      items: () => [
        { id: 'help.shortcuts', label: '단축키 안내', action: openShortcutsModal },
        { id: 'help.about', label: 'Sofia Pixel IDE 정보', action: openAboutModal },
      ],
    },
  ];

  let openMenuId = null;
  let menuStack = [];       // [{ el, items, focused, parentBtn }]
  const menuTriggers = new Map();

  function trimSubmenus(keepCount) {
    while (menuStack.length > keepCount) {
      const top = menuStack.pop();
      if (top.parentBtn) {
        top.parentBtn.classList.remove('sub-open');
        top.parentBtn.setAttribute('aria-expanded', 'false');
      }
      if (top.el === $('menu-dropdown')) {
        top.el.hidden = true;
        top.el.textContent = '';
      } else {
        top.el.remove();
      }
    }
  }

  function closeMenu() {
    if (!openMenuId && menuStack.length === 0) {
      return;
    }
    openMenuId = null;
    trimSubmenus(0);
    for (const btn of menuTriggers.values()) {
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function populateMenuPopup(el, items, depth) {
    el.textContent = '';
    const entry = { el, items: [], focused: -1, parentBtn: null };
    for (const it of items) {
      if (it.sep) {
        const sep = document.createElement('div');
        sep.className = 'menu-sep';
        sep.setAttribute('role', 'separator');
        el.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.className = 'menu-item';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.menuItem = it.id;
      if (it.enabled === false) {
        btn.disabled = true;
      }
      if (it.submenu) {
        btn.setAttribute('aria-haspopup', 'true');
        btn.setAttribute('aria-expanded', 'false');
      }
      const left = document.createElement('span');
      left.className = 'menu-item-left';
      const check = document.createElement('span');
      check.className = 'menu-check';
      check.textContent = it.checked ? '✓' : '';
      left.append(check, document.createTextNode(it.label));
      btn.appendChild(left);
      if (it.title) {
        btn.title = it.title;
      }
      if (it.detail) {
        const d = document.createElement('span');
        d.className = 'menu-detail';
        d.textContent = it.detail;
        btn.appendChild(d);
      }
      if (it.submenu) {
        const arrow = document.createElement('span');
        arrow.className = 'menu-arrow';
        arrow.textContent = '▸';
        btn.appendChild(arrow);
      } else if (it.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'menu-shortcut';
        sc.textContent = it.shortcut;
        btn.appendChild(sc);
      }
      const openSub = () => {
        if (!it.submenu || btn.disabled) {
          return;
        }
        openSubmenu(depth, btn, it.submenu());
      };
      btn.addEventListener('mouseenter', () => {
        if (it.submenu && !btn.disabled) {
          openSub();
        } else {
          trimSubmenus(depth + 1);
        }
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (it.submenu) {
          openSub();
          return;
        }
        closeMenu();
        if (it.action) {
          it.action();
        }
      });
      el.appendChild(btn);
      if (!btn.disabled) {
        entry.items.push({ btn, it });
      }
    }
    return entry;
  }

  function openSubmenu(parentDepth, parentBtn, items) {
    trimSubmenus(parentDepth + 1);
    const sub = document.createElement('div');
    sub.className = 'menu-popup menu-submenu';
    sub.setAttribute('role', 'menu');
    sub.dataset.depth = String(parentDepth + 1);
    sub.style.zIndex = String(101 + parentDepth);
    $('menu-submenus').appendChild(sub);
    const entry = populateMenuPopup(sub, items, parentDepth + 1);
    entry.parentBtn = parentBtn;
    parentBtn.classList.add('sub-open');
    parentBtn.setAttribute('aria-expanded', 'true');
    menuStack.push(entry);

    const rect = parentBtn.getBoundingClientRect();
    let left = rect.right - 2;
    if (left + sub.offsetWidth > window.innerWidth - 4) {
      left = Math.max(4, rect.left - sub.offsetWidth + 2);
    }
    let top = rect.top - 4;
    if (top + sub.offsetHeight > window.innerHeight - 6) {
      top = Math.max(30, window.innerHeight - sub.offsetHeight - 6);
    }
    sub.style.left = `${left}px`;
    sub.style.top = `${top}px`;
  }

  function openMenu(id) {
    const menu = MENUS.find((m) => m.id === id);
    if (!menu) {
      return false;
    }
    if (id === 'file' || id === 'examples') {
      loadExamples();                   // refresh the example list in the background (submenus read it when opened)
    }
    trimSubmenus(0);
    openMenuId = id;
    for (const [mid, btn] of menuTriggers.entries()) {
      const on = mid === id;
      btn.classList.toggle('open', on);
      btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
    const drop = $('menu-dropdown');
    const entry = populateMenuPopup(drop, menu.items(), 0);
    menuStack.push(entry);
    const trigger = menuTriggers.get(menu.id);
    const rect = trigger.getBoundingClientRect();
    drop.hidden = false;
    const maxLeft = Math.max(4, window.innerWidth - drop.offsetWidth - 4);
    drop.style.left = `${Math.min(rect.left, maxLeft)}px`;
    drop.style.top = `${rect.bottom + 1}px`;
    return true;
  }

  function setMenuFocus(entry, idx) {
    entry.focused = idx;
    entry.items.forEach((x, i) => {
      const on = i === idx;
      x.btn.classList.toggle('focused', on);
      if (on) {
        x.btn.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function moveMenuFocus(step) {
    const entry = menuStack[menuStack.length - 1];
    if (!entry || entry.items.length === 0) {
      return;
    }
    const next = (entry.focused + step + entry.items.length) % entry.items.length;
    setMenuFocus(entry, next);
  }

  function initMenuBar() {
    const bar = $('menubar-items');
    bar.textContent = '';
    for (const m of MENUS) {
      const btn = document.createElement('button');
      btn.className = 'menu-trigger';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      btn.dataset.menu = m.id;
      btn.textContent = m.label;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();               // keep editor selection intact until clicked
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openMenuId === m.id) {
          closeMenu();
        } else {
          openMenu(m.id);
        }
      });
      btn.addEventListener('mouseenter', () => {
        if (openMenuId && openMenuId !== m.id) {
          openMenu(m.id);
        }
      });
      menuTriggers.set(m.id, btn);
      bar.appendChild(btn);
    }
    document.addEventListener('mousedown', (e) => {
      if (openMenuId && !e.target.closest('#menubar') && !e.target.closest('.menu-popup')) {
        closeMenu();
      }
    });
    window.addEventListener('blur', closeMenu);
    $('modal-backdrop').addEventListener('mousedown', (e) => {
      if (e.target === $('modal-backdrop')) {
        closeModal();
      }
    });
  }

  // ---------------------------------------------------------------- keys

  // The shortcuts by the physical key (e.code): during Korean composition the key arrives as 'Process'.
  // A shortcut pressed while a syllable is being composed waits until the composition ends, so neither
  // the syllable nor the shortcut is lost.
  const SHORTCUTS = {
    'F5': () => run('file'),
    'Ctrl+F5': () => run('c'),
    'Shift+F5': () => stop(),
    'F6': () => run('project'),
    'Ctrl+Shift+KeyN': () => openNewProjectModal(),
    'Ctrl+KeyN': () => openNewFileModal(),
    'Ctrl+KeyS': () => state.active && save(state.active),
    'Ctrl+Shift+KeyS': () => saveAll(),
    'Ctrl+KeyW': () => state.active && closeTab(state.active),
    'Ctrl+KeyO': () => pickFolder(),
    'Ctrl+KeyB': () => toggleSidebar(),
    'Ctrl+KeyJ': () => togglePanel(),
    'Ctrl+Shift+KeyV': () => toggleMdView(),
    'Ctrl+Shift+KeyA': () => toggleAi(),
    'Alt+KeyZ': () => toggleWordWrap(),
    'Ctrl+Equal': () => changeFontSize(1),
    'Ctrl+Minus': () => changeFontSize(-1),
    'Ctrl+Digit0': () => setFontSize(FONT_DEFAULT),
  };
  let composing = false;
  let pending = null;
  document.addEventListener('compositionstart', () => { composing = true; }, true);
  function compositionEnded() {
    composing = false;
    if (pending) {
      const f = pending;
      pending = null;
      setTimeout(f, 0);
    }
  }
  document.addEventListener('compositionend', compositionEnded, true);
  window.addEventListener('keydown', (e) => {
    if (e.code === 'F12' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      S.toggleDevTools();
      return;
    }
    if (!$('modal-backdrop').hidden) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
      return;
    }
    if (openMenuId) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const top = menuStack[menuStack.length - 1];
        if (top && top.focused >= 0 && top.items[top.focused].it.submenu) {
          openSubmenu(menuStack.length - 1, top.items[top.focused].btn, top.items[top.focused].it.submenu());
          setMenuFocus(menuStack[menuStack.length - 1], 0);
          return;
        }
        const idx = MENUS.findIndex((m) => m.id === openMenuId);
        openMenu(MENUS[(idx + 1) % MENUS.length].id);
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (menuStack.length > 1) {
          trimSubmenus(menuStack.length - 1);
          return;
        }
        const idx = MENUS.findIndex((m) => m.id === openMenuId);
        openMenu(MENUS[(idx - 1 + MENUS.length) % MENUS.length].id);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveMenuFocus(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter') {
        const top = menuStack[menuStack.length - 1];
        if (top && top.focused >= 0 && top.items[top.focused]) {
          e.preventDefault();
          top.items[top.focused].btn.click();
          return;
        }
      }
    }
    if (e.code === 'F2' && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      if (treeRenaming) {
        return;
      }
      const ae = document.activeElement;
      const inRegularInput = ae && ((ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') && !ae.closest('#editor'));
      if (!inRegularInput) {
        const target = getRenameTargetPath();
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          closeMenu();
          startInlineRename(target);
          return;
        }
      }
    }
    const key = (e.ctrlKey ? 'Ctrl+' : '') + (e.shiftKey ? 'Shift+' : '') + (e.altKey ? 'Alt+' : '') + e.code;
    const action = SHORTCUTS[key];
    if (!action) {
      return;
    }
    if (e.isComposing || composing || e.keyCode === 229) {
      pending = action;                 // (the key goes on to the input method: it ends the syllable)
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    action();
  }, true);

  // back in the window: the tab's kind may look again at its file (a dot tab reads its PNG again when another program changed it)
  window.addEventListener('focus', () => {
    const kind = state.active ? kindOf(state.active) : null;
    if (kind && kind.onFocus) {
      kind.onFocus(state.active);
    }
  });

  if (typeof S.onCloseRequested === 'function') {
    S.onCloseRequested(async () => {
      if (typeof S.ackClose === 'function') {
        S.ackClose();
      }
      for (const t of state.tabs) {
        const kind = kindOf(t);
        if (kind && kind.beforeUnload) {
          try {
            kind.beforeUnload(t);
          } catch (err) {
            console.error('beforeUnload error:', err);
          }
        }
      }
      if (typeof S.flushWrites === 'function') {
        await S.flushWrites();
      }
      if (state.tabs.some(isDirty)) {
        const body = document.createElement('div');
        body.textContent = '저장하지 않은 파일이 있습니다. 닫으면 바뀐 내용이 사라집니다.';
        openModal({
          title: '저장하지 않고 닫기',
          bodyEl: body,
          actions: [
            {
              label: '취소',
              onClick: () => {
                closeModal();
                if (typeof S.cancelClose === 'function') S.cancelClose();
              },
            },
            {
              label: '저장하지 않고 닫기',
              primary: true,
              onClick: async () => {
                closeModal();
                if (typeof S.flushWrites === 'function') await S.flushWrites();
                if (typeof S.forceClose === 'function') S.forceClose();
              },
            },
          ],
          onCancel: () => {
            if (typeof S.cancelClose === 'function') S.cancelClose();
          },
        });
        return;
      }
      if (typeof S.forceClose === 'function') {
        S.forceClose();
      }
    });
  }

  window.addEventListener('beforeunload', (e) => {
    for (const t of state.tabs) {
      const kind = kindOf(t);
      if (kind && kind.beforeUnload) {
        kind.beforeUnload(t);            // (what waits is written before the window goes: a dot draft, an ani)
      }
    }
    if (state.tabs.some(isDirty)) {
      e.returnValue = false;            // main.js asks whether to close
    }
  });

  // ---------------------------------------------------------------- status bar

  function updateStatus() {
    const left = state.run ? `실행 중: ${state.run.rel} [${state.run.name}]` : '';
    $('status-run').textContent = left;
    const parts = [];
    const activeKind = state.active ? kindOf(state.active) : null;
    if (activeKind && activeKind.status) {
      parts.push(activeKind.status(state.active));
    }
    if (editor && textTab()) {
      const p = editor.getPosition();
      if (p) {
        parts.push(`줄 ${p.lineNumber}, 칸 ${p.column}`);
      }
      parts.push(`글자 ${state.fontSize}`);
      parts.push(state.active.bom ? 'UTF-8 (BOM)' : 'UTF-8');
      parts.push(state.active.model.getEOL() === '\r\n' ? 'CRLF' : 'LF');
      parts.push(state.active.model.getLanguageId());
    }
    if (state.grammar) {
      parts.push(`색칠: ${state.grammar}`);
    }
    if (editor) {
      parts.push(editor.getOption(monaco.editor.EditorOption.editContext) ? '입력: EditContext' : '입력: textarea');
    }
    $('status-right').textContent = parts.join('   ');
  }

  // ---------------------------------------------------------------- layout: the borders that are dragged

  // The width of the tree and the height of the panel. `want` is what the user chose (kept in settings.json as
  // layout); what is shown is that within limits, so that the tree, the editor and the panel each keep some
  // room when the window is small. A smaller window does not change `want`.
  const LAYOUT = { sidebar: 240, panel: 230, ai: 380 };   // the first sizes; a double click on a border
  const LIMITS = { sidebar: 120, editorWidth: 240, panel: 70, editorHeight: 120, ai: 260 };
  const want = Object.assign({}, LAYOUT);
  const shown = Object.assign({}, LAYOUT);

  function applyLayout() {
    const width = document.body.clientWidth - $('activitybar').offsetWidth;     // (the room right of the activity bar)
    const menubarH = $('menubar') ? $('menubar').offsetHeight : 0;
    const toolbarH = $('toolbar').hidden ? 0 : $('toolbar').offsetHeight;
    const height = document.body.clientHeight - menubarH - toolbarH - $('status').offsetHeight - $('tabs').offsetHeight;
    const aiMin = state.showAi ? LIMITS.ai : 0;   // (the AI panel keeps at least its smallest width)
    shown.sidebar = Math.round(Math.max(LIMITS.sidebar, Math.min(want.sidebar, width - LIMITS.editorWidth - aiMin)));
    shown.panel = Math.round(Math.max(LIMITS.panel, Math.min(want.panel, height - LIMITS.editorHeight)));
    $('sidebar').style.width = `${shown.sidebar}px`;
    $('panel').style.height = `${shown.panel}px`;
    const room = width - (state.showSidebar ? shown.sidebar : 0) - LIMITS.editorWidth;
    shown.ai = Math.round(Math.max(LIMITS.ai, Math.min(want.ai, room)));
    $('ai-panel').style.width = `${shown.ai}px`;
  }

  function setLayout(sizes) {
    for (const k of Object.keys(LAYOUT)) {
      if (sizes && Number.isFinite(sizes[k])) {
        want[k] = sizes[k];
      }
    }
    applyLayout();
  }

  // a border: `key` is the size it changes, `sign` +1 when the size grows as the mouse goes right or down
  function dragBorder(el, key, axis, sign) {
    const at = (e) => (axis === 'col' ? e.clientX : e.clientY);
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();                 // (no text selection, and the editor keeps the focus)
      el.setPointerCapture(e.pointerId);
      const from = shown[key];
      const start = at(e);
      el.classList.add('dragging');
      document.body.classList.add(`dragging-${axis}`);
      const move = (ev) => {
        want[key] = from + sign * (at(ev) - start);
        applyLayout();
      };
      const end = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', end);
        el.removeEventListener('pointercancel', end);
        el.classList.remove('dragging');
        document.body.classList.remove(`dragging-${axis}`);
        want[key] = shown[key];           // (what was dragged beyond a limit stops at the limit)
        S.saveLayout(Object.assign({}, want));
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
    });
    el.addEventListener('dblclick', () => {
      want[key] = LAYOUT[key];
      applyLayout();
      S.saveLayout(Object.assign({}, want));
    });
  }

  // ---------------------------------------------------------------- start

  // the lists of completion together: the standard library and the hosts' modules (sofia-complete.js joinApis)
  function joinLang() {
    state.langApi = state.stdApi || hostApis.some((h) => h.api) ? SofiaComplete.joinApis(state.stdApi, hostApis) : null;
  }

  function loadModules() {
    return new Promise((ok, fail) => {
      require.config({
        paths: {
          'vs': 'vendor/monaco/vs',
          'vscode-textmate': 'vendor/vscode-textmate/main',
          'vscode-oniguruma': 'vendor/vscode-oniguruma/main',
        },
      });
      require(['vs/editor/editor.main', 'vscode-textmate', 'vscode-oniguruma'], (m, vsctm, onig) => ok([window.monaco || m, vsctm, onig]), fail);
    });
  }

  async function boot() {
    initMenuBar();
    const [start] = await Promise.all([S.start(), loadExamples()]);
    state.versions = start.versions || {};
    ai.imageLimits = start.aiImageLimits;
    if (state.versions.ide) {
      $('menubar-right').textContent = `Sofia Pixel IDE v${state.versions.ide}`;
    }
    setLayout(start.layout);            // the sizes of last time, before anything is drawn
    if (Array.isArray(start.recentFolders)) {
      state.recentFolders = start.recentFolders;
    }
    if (Number.isFinite(start.fontSize)) {
      state.fontSize = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(start.fontSize)));
    }
    if (typeof start.minimap === 'boolean') {
      state.minimap = start.minimap;
    }
    if (Array.isArray(start.toolbarOrder)) {
      toolbarArrange.saved = start.toolbarOrder.filter((id) => typeof id === 'string');
      arrangeToolbar(toolbarArrange.saved);
    }
    nameToolbarGroups();
    dragBorder($('split-side'), 'sidebar', 'col', +1);
    dragBorder($('split-panel'), 'panel', 'row', -1);
    dragBorder($('split-ai'), 'ai', 'col', -1);
    if (start.aiProviders) {
      ai.providers = Object.assign(ai.providers, start.aiProviders);
    }
    if (start.aiModels) {
      if (Array.isArray(start.aiModels.claude) && start.aiModels.claude.length) {
        ai.modelLists.claude = start.aiModels.claude;
      }
      if (Array.isArray(start.aiModels.gemini) && start.aiModels.gemini.length) {
        ai.modelLists.gemini = start.aiModels.gemini;
      }
      if (Array.isArray(start.aiModels.codex) && start.aiModels.codex.length) {
        ai.modelLists.codex = start.aiModels.codex;
      }
    }
    ai.selectedModels.claude = typeof start.aiModel === 'string' && start.aiModel ? start.aiModel : 'sonnet';
    ai.selectedModels.gemini = typeof start.geminiModel === 'string' ? start.geminiModel : '';
    ai.selectedModels.codex = typeof start.codexModel === 'string' ? start.codexModel : '';
    ai.codexEffort = typeof start.codexEffort === 'string' && /^[a-z]*$/.test(start.codexEffort) ? start.codexEffort : '';
    setAiProvider(AI_PROVIDERS.includes(start.aiProvider) ? start.aiProvider : 'claude', false, false);
    setAiVisible(typeof start.aiOpen === 'boolean' ? start.aiOpen : true, false);
    refreshAiModels(false);
    window.addEventListener('resize', applyLayout);
    let workerUrl = start.workerUrl;
    if (!workerUrl) {
      try {
        const wm = await (await fetch('vendor/worker-manifest.json')).json();
        workerUrl = wm && wm.workerPath ? wm.workerPath : '';
      } catch (e) { /* ignore */ }
    }
    window.MonacoEnvironment = { getWorker: () => new Worker(workerUrl, { type: 'module' }) };
    const [m, vsctm, onig] = await loadModules();
    window.monaco = m;
    const timings = { monacoLoaded: Math.round(performance.now()) };
    const grammarText = await (await fetch('grammar/sofia.tmLanguage.json')).text();
    const configJson = await (await fetch('grammar/language-configuration.json')).json();
    const lang = await SofiaLanguage.register(monaco, {
      vsctm, onig, grammarText, configJson, grammar: start.grammar,
      wasmUrl: 'vendor/vscode-oniguruma/onig.wasm',
    });
    state.grammar = lang.grammar;
    timings.languageRegistered = Math.round(performance.now());
    timings.textmateMs = lang.textmateMs;
    editor = monaco.editor.create($('editor'), {
      model: null,
      theme: 'sofia-dark',
      automaticLayout: true,
      fontFamily: 'Consolas, "D2Coding", "Malgun Gothic", monospace',
      fontSize: state.fontSize,
      tabSize: 4,
      insertSpaces: true,
      minimap: minimapOptions(),
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
      renderWhitespace: 'selection',
      autoIndent: 'full',               // the language's indentation rules on Enter, as in VS Code
      editContext: start.editContext,   // Chromium's EditContext, or the hidden text area (설정 editContext)
    });
    // completion, parameter hints and hover (sofia-complete.js): the standard library from stdlib-api.json, the
    // modules of the hosts the plugins have (the pixel module, from main.js editor:pixelApi). Each list joins in when it has come.
    SofiaComplete.register(monaco, () => state.langApi);
    fetch('stdlib-api.json').then((r) => r.json()).then((std) => {
      state.stdApi = std;
      joinLang();
    }).catch((e) => console.warn('stdlib-api.json:', e));
    for (const hook of editorReadyHooks) {
      hook();
    }
    editor.onDidChangeCursorPosition(updateStatus);
    $('md-view').addEventListener('wheel', editorWheel, { capture: true, passive: false });
    $('editor').addEventListener('wheel', editorWheel, { capture: true, passive: false });
    // composition inside the editor: with EditContext its events do not reach the page as DOM events
    editor.onDidCompositionStart(() => { composing = true; });
    editor.onDidCompositionEnd(compositionEnded);

    $('btn-new').addEventListener('click', openNewFileModal);
    $('btn-run').addEventListener('click', () => run('file'));
    $('btn-project').addEventListener('click', () => run('project'));
    $('btn-c').addEventListener('click', () => run('c'));
    $('btn-stop').addEventListener('click', stop);
    $('btn-toggle-sidebar').addEventListener('click', toggleSidebar);
    for (const b of document.querySelectorAll('#activitybar .ab-btn')) {
      b.addEventListener('click', () => chooseSideView(b.dataset.view));
    }
    $('btn-refresh-libs').addEventListener('click', refreshLibsView);
    if ($('btn-refresh-hosts')) {
      $('btn-refresh-hosts').addEventListener('click', () => refreshHostsView({ refresh: true }));
    }
    updateActivityBar();
    $('btn-toggle-panel').addEventListener('click', togglePanel);
    $('btn-clear-output').addEventListener('click', clearOutput);
    initTreeDrag();
    initTreeKeys();
    $('btn-ai').addEventListener('click', toggleAi);
    $('btn-ai-close').addEventListener('click', toggleAi);
    $('btn-ai-new').addEventListener('click', aiNew);
    $('ai-provider').addEventListener('change', (e) => setAiProvider(e.target.value, true, true));
    $('ai-model-select').addEventListener('change', (e) => setAiModel(e.target.value, true, true));
    $('ai-effort-select').addEventListener('change', (e) => setAiEffort(e.target.value, true, true));
    $('btn-ai-models-refresh').addEventListener('click', () => refreshAiModels(true));
    $('btn-ai-send').addEventListener('click', () => aiSend());
    const imageFiles = $('ai-image-files');
    $('btn-ai-image').addEventListener('click', () => imageFiles.click());
    imageFiles.addEventListener('change', () => {
      addAiImages(imageFiles.files);
      imageFiles.value = '';
    });
    $('ai-panel').addEventListener('paste', (e) => {
      const data = e.clipboardData;
      const files = data.files.length ? data.files : [...data.items].filter((x) => x.kind === 'file').map((x) => x.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        addAiImages(files);
      }
    });
    $('btn-ai-stop').addEventListener('click', stopAi);
    $('ai-input').addEventListener('input', updateAiCmdPopup);
    $('ai-input').addEventListener('blur', () => setTimeout(hideAiCmdPopup, 120));
    $('ai-input').addEventListener('keydown', (e) => {
      if (aiCmdPopup.items.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          aiCmdPopup.index = (aiCmdPopup.index + 1) % aiCmdPopup.items.length;
          renderAiCmdPopup();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          aiCmdPopup.index = (aiCmdPopup.index - 1 + aiCmdPopup.items.length) % aiCmdPopup.items.length;
          renderAiCmdPopup();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          hideAiCmdPopup();
          return;
        }
        if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          applyAiCmdPopup();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        aiSend();
      }
    });
    $('ai-log').addEventListener('click', (e) => {
      const tool = e.target.closest('.ai-tool[data-file]');
      if (tool) {
        openFile(tool.dataset.file);
        return;
      }
      const a = e.target.closest('a[href]');
      if (!a) {
        return;
      }
      e.preventDefault();
      const href = a.getAttribute('href');
      if (/^(https?|mailto):/i.test(href)) {
        S.openExternal(href);
      } else if (state.folder && (/^[a-zA-Z]:[\\/]/.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href)) && !href.startsWith('#')) {
        openFile(resolvePath(state.folder, decodeHref(href.split('#')[0])));
      }
    });
    S.onAiEvent((ev) => { aiEvent(ev); });
    aiButtons();
    $('btn-refresh-tree').addEventListener('click', refreshTree);
    $('btn-md-edit').addEventListener('click', () => setMdView(false));
    $('btn-md-view').addEventListener('click', () => setMdView(true));
    $('md-view').addEventListener('click', mdLinkClick);
    $('md-view').addEventListener('dblclick', (e) => {     // edit the block clicked, its first line
      if (!e.target.closest('a')) {
        const b = e.target.closest('.md-block');
        setMdView(false, b ? Number(b.dataset.line) : null);
      }
    });
    $('btn-eof').addEventListener('click', () => S.eof());
    $('input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        sendInput();
      }
    });
    for (const b of document.querySelectorAll('#panel-tabs button')) {
      b.addEventListener('click', () => showPanel(b.dataset.tab));
    }

    if (start.folder) {
      await openFolder(start.folder);
      if (start.file) {
        await openFile(start.file);
      }
    }
    renderTabs();
    updateStatus();
    timings.ready = Math.round(performance.now());
    S.ready(timings);
  }

  // ---------------------------------------------------------------- for the self-test (selftest.js)

  // Per line, the colours TextMate and Monarch give each character; the lines where they differ (the first
  // differing character of each, with the two colour classes).
  function compareTokens(text) {
    const tm = monaco.editor.tokenize(text, 'sofia-textmate');
    const mo = monaco.editor.tokenize(text, 'sofia-monarch');
    const lines = text.split(/\r?\n/);
    const diffs = [];
    lines.forEach((line, i) => {
      const classes = (tokens) => {
        const out = new Array(line.length).fill('');
        (tokens || []).forEach((t, k) => {
          const end = k + 1 < tokens.length ? tokens[k + 1].offset : line.length;
          for (let c = t.offset; c < end; c++) {
            out[c] = SofiaLanguage.classOf(t.type);
          }
        });
        return out;
      };
      const a = classes(tm[i]);
      const b = classes(mo[i]);
      const colour = (cls) => (cls ? SofiaLanguage.COLOURS[cls] : 'D4D4D4');
      const at = a.findIndex((x, c) => colour(x) !== colour(b[c]));
      if (at >= 0) {
        diffs.push({ line: i + 1, column: at + 1, text: line, textmate: a[at], monarch: b[at] });
      }
    });
    return { lines: lines.length, diffs };
  }

  // The colour class of each character of each line, with the tokenizer of language `lang`.
  function classes(text, lang) {
    const tokens = monaco.editor.tokenize(text, lang);
    return text.split(/\r?\n/).map((line, i) => {
      const out = new Array(line.length).fill('');
      const ts = tokens[i] || [];
      ts.forEach((t, k) => {
        const end = k + 1 < ts.length ? ts[k + 1].offset : line.length;
        for (let c = t.offset; c < end; c++) {
          out[c] = SofiaLanguage.classOf(t.type);
        }
      });
      return out;
    });
  }

  // ---------------------------------------------------------------- the plugins

  // What the page lends to a plugin (ide-api.js, pixel-renderer.js): the parts of the page it uses, and the registries
  // it adds to. Each plugin's setup(ide) runs once, here, before the page starts (boot).
  const ide = {
    S, $, state, activate, appendOutput, closeModal, dialogOf, isDirty, openFile, openModal, openPanelTab, refreshTree, rel,
    renderTabs, save, showPanel, updateStatus, copyLib, joinLang,
    caps: { saveBeforeClose: true },
    hostApis, testHooks,
    registerTabKind: (k) => { tabKinds.push(k); },
    registerFileHandler: (h) => { fileHandlers.push(h); },
    addProjectTemplate: (p) => { projectTemplates.push(p); },
    addRunNote: (runner, text) => { runNotes[runner] = text; },
    addAiPromptExample: (text) => { aiPromptExamples.push(String(text)); },
    // handler({ argument, folder, signal, stop, provider }) returns a job { prompt, fast?, images?, notice?,
    // write(text, whole, msgId), finish(), keepPartial()? }; finish/keepPartial give the closing message,
    // text or { text, level: 'warn' }.
    registerAiCommand(name, handler, meta = {}) {
      if (!/^[a-z][\w-]*$/.test(name) || aiCommands.has(name) || typeof handler !== 'function') {
        throw new Error(`Invalid or duplicate AI command: ${name}`);
      }
      aiCommands.set(name, {
        handler,
        description: meta && meta.description ? String(meta.description) : '',
        usage: meta && meta.usage ? String(meta.usage) : '',
        example: meta && meta.example ? String(meta.example) : '',
      });
    },
    closeTab,
    onEditorReady: (f) => { editorReadyHooks.push(f); },
    // key as in SHORTCUTS ('Ctrl+Shift+KeyD'); help: [how it is written, what it does] for the 단축키 안내 dialog
    addShortcut: (key, f, help) => {
      SHORTCUTS[key] = f;
      if (help) {
        shortcutHelp.push(help);
      }
    },
    // a menu of the menu bar, put before the menu beforeId (at the end when there is none)
    addMenu(def, beforeId) {
      const i = MENUS.findIndex((m) => m.id === beforeId);
      MENUS.splice(i < 0 ? MENUS.length : i, 0, def);
    },
    // the plugin's own group of the toolbar (made at its first call; only in setup): put its buttons in it. What a plugin puts
    // in the toolbar otherwise is moved into this group after its setup. The user can move the group (its grip)
    toolbarGroup() {
      if (!setupPlugin) {
        throw new Error('ide.toolbarGroup() is for a plugin\'s setup');
      }
      return toolbarGroupOf(setupPlugin);
    },
  };
  let setupPlugin = null;
  toolbarGroups().forEach(prepareToolbarGroup);
  for (const p of window.SofiaIde.plugins) {
    const before = new Set($('toolbar').querySelectorAll('*'));
    setupPlugin = p;
    try {
      p.setup(ide);
    } finally {
      setupPlugin = null;
    }
    adoptToolbarParts(p, before);
  }
  toolbarArrange.first = toolbarOrder();

  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.error && e.error.stack ? e.error.stack : String(e.message)));

  window.ideTest = {
    errors,
    state, openFolder, openFile, run, stop, save, saveAll, closeTab, closeAllTabs, goToProblem, compareTokens, showPanel, classes,
    openMenu, closeMenu, toggleSidebar, togglePanel, toggleToolbar, moveToolbarGroup, resetToolbarOrder, arrangeToolbar,
    toolbarOrder, toolbarFirst: () => toolbarArrange.first.slice(), adoptToolbarParts, createNewFile, createNewProject, openNewFileModal, openNewProjectModal, closeModal,
    moveInTree, renameInTree, startInlineRename, selectTreePath,
    showSideView, chooseSideView, refreshLibsView, refreshHostsView, changePackage, downloadHost, restartIde,
    sideView: () => ({ view: state.sideView, shown: state.showSidebar }),
    ...testHooks,                       // what the plugins add (pixel: the picture, sound, Shape, dot and ani views)
    menuState: () => ({ openMenuId, dropdownHidden: $('menu-dropdown').hidden }),
    editor: () => editor,
    output: () => $('output').textContent,
    typeInput(text) {
      $('input').value = text;
      $('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    },
    markers: (file) => monaco.editor.getModelMarkers({ resource: monaco.Uri.file(file) }),
    activePath: () => state.active && state.active.path,
    layout: () => ({ sidebar: $('sidebar').getBoundingClientRect().width, panel: $('panel').getBoundingClientRect().height,
      want: Object.assign({}, want), editor: editor.getLayoutInfo() }),
    setLayout,
    composing: () => composing,
    fontSize: () => ({ state: state.fontSize, editor: editor.getOption(monaco.editor.EditorOption.fontSize) }),
    setFontSize,
    minimap: () => ({ state: state.minimap, editor: editor.getOption(monaco.editor.EditorOption.minimap).enabled,
      shown: !!document.querySelector('#editor .minimap') && document.querySelector('#editor .minimap').getBoundingClientRect().width > 0 }),
    setMinimap,
    openRecent,
    setMdView,
    setAiVisible,
    setAiProvider,
    setAiModel,
    setAiEffort,
    refreshAiModels,
    aiSend,
    aiNew,
    ai: () => ({
      provider: ai.provider,
      model: ai.selectedModels[ai.provider],
      effort: ai.codexEffort,
      models: ai.modelLists,
      running: ai.running, session: ai.session, log: $('ai-log').innerText, shown: !$('ai-panel').hidden,
      width: $('ai-panel').offsetWidth, tools: [...$('ai-log').querySelectorAll('.ai-tool')].map((d) => d.textContent),
    }),
    mdTopLine,
    copyLib,
    clearRecent,
    dirty:(file) => { const t = state.tabs.find((x) => x.path === file); return !!t && isDirty(t); },
  };

  boot().catch((e) => {
    appendOutput(`IDE를 시작하지 못했습니다: ${e && e.stack ? e.stack : e}\n`, 'stderr');
    S.ready();
  });
})();
