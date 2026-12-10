// Makes the core IDE into a Windows program folder:  node tools/pack.js [--out DIR]   (after npm install)
//
//   out/Sofia Core IDE-win32-x64/   Sofia Core IDE.exe (its icon: assets/icon.ico), Electron's files, resources/app.asar (the IDE)
//
// The packager takes one folder: the files that go in are copied first to a staging folder (made under the system's temporary
// folder and removed at the end), laid out as this folder is, so that no path of the code changes: in the program IDE_ROOT is
// resources/app.asar and the Sofia folder is resources/. What goes in is listed (IN), not what stays out:
//   app/, core/runcore.js + stdapi.js, grammar/, LICENSE, package.json (main: app/core-main.js), and of the packages only what the
//   page loads (Monaco's min build, the TextMate release files, marked, DOMPurify)
// Of Monaco's min build the language workers (ts, css, html, json: renderer.js gives every label the editor worker) and the
// messages of other languages than Korean (the IDE sets no Monaco language: English) stay out. Of Chromium's locales/ only
// those of KEEP_LOCALES are kept (Chromium falls back to en-US): the zip is that much smaller.
// The Sofia runtime is not in it: tools/make_release.py puts the sofia-script release beside the asar (resources/runtime: Python
// and sofia.exe could not read it inside app.asar), where the IDE looks when it is not in a Sofia folder, and makes the zip.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { packager } = require('@electron/packager');

const ROOT = path.resolve(__dirname, '..');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? path.resolve(process.argv[outArg + 1]) : path.join(ROOT, 'out');

// what of this folder goes in (paths inside it)
const IN = ['app', 'core/runcore.js', 'core/stdapi.js', 'grammar', 'LICENSE'];
// what of the packages is left out (paths inside node_modules, starting with /)
const LEAVE_OUT_PACKAGES = [
  /^\/monaco-editor\/(esm|dev)(\/|$)/,
  /^\/monaco-editor\/(monaco\.d\.ts|CHANGELOG\.md|README\.md)$/,
  /^\/monaco-editor\/min\/vs\/assets\/(ts|css|html|json)\.worker-[\w-]+\.js$/,
  /^\/monaco-editor\/min\/vs\/nls\/lang\/(?!ko\.)/,
  /^\/vscode-textmate\/(types|CHANGELOG\.md|README\.md)(\/|$)/,
  /^\/vscode-oniguruma\/(main\.d\.ts|README\.md|SECURITY\.md)$/,
];
// what of Chromium's locales/ is kept
const KEEP_LOCALES = ['en-US.pak', 'ko.pak'];

// copies `from` to `to`; `skip(pathInside)` tells what is left out (a path starting with /)
function copy(from, to, skip = () => false, inside = '') {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) {
      const sub = `${inside}/${name}`;
      if (!skip(sub)) {
        copy(path.join(from, name), path.join(to, name), skip, sub);
      }
    }
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

function stage(pkg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-ide-stage-'));
  for (const rel of IN) {
    copy(path.join(ROOT, rel), path.join(dir, rel));
  }
  for (const name of Object.keys(pkg.dependencies || {})) {
    copy(path.join(ROOT, 'node_modules', name), path.join(dir, 'node_modules', name),
      (p) => LEAVE_OUT_PACKAGES.some((re) => re.test(`/${name}${p}`)));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: pkg.name, productName: pkg.productName, version: pkg.version, description: pkg.description, license: pkg.license,
    main: pkg.main,
  }, null, 2));
  return dir;
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const copyright = (fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8').match(/^Copyright .*$/m) || [''])[0];
  const holder = copyright.replace(/^Copyright\s*(\(c\))?\s*[\d-]+\s*/i, '');      // (the .exe's company: who the LICENSE names)
  const dir = stage(pkg);
  try {
    const dirs = await packager({
      dir,
      out: OUT,
      overwrite: true,
      platform: 'win32',
      arch: 'x64',
      name: pkg.productName,             // (the folder, the .exe, and the user's settings folder %APPDATA%\<productName>)
      icon: path.join(ROOT, 'assets', 'icon.ico'),
      appVersion: pkg.version,
      appCopyright: copyright,
      win32metadata: {
        CompanyName: holder,
        FileDescription: pkg.productName,
        ProductName: pkg.productName,
        InternalName: pkg.name,
        OriginalFilename: `${pkg.productName}.exe`,
      },
      electronVersion: JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version,
      asar: true,
      prune: false,                       // (the staging folder holds only what goes in)
    });
    for (const out of dirs) {
      const locales = path.join(out, 'locales');
      const kept = fs.readdirSync(locales).filter((n) => KEEP_LOCALES.includes(n));
      if (kept.length !== KEEP_LOCALES.length) {
        throw new Error(`${locales} lacks ${KEEP_LOCALES.filter((n) => !kept.includes(n)).join(', ')}`);
      }
      for (const n of fs.readdirSync(locales)) {
        if (!KEEP_LOCALES.includes(n)) {
          fs.rmSync(path.join(locales, n));
        }
      }
    }
    console.log(dirs.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
