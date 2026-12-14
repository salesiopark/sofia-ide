// The pixel host as a run core host (registerHost in runcore.js): how a pixel program is told from a console one,
// where its tool is, what an error about its module means, and the places of its files in a Sofia folder.
// It is the one place of the run core that knows pixel. The pixel IDE registers it; a console-only IDE would not.
'use strict';

const fs = require('fs');
const path = require('path');

const EXE_EXT = process.platform === 'win32' ? '.exe' : '';

// The folder of this host (the package: pixel.py, build/pixel.exe, docs/, examples/, lib/ ...), known from where this file lies
// (<host>/ide/core/hosts/pixel.js), not guessed from the names of the folders around it: it is the same in a developer's
// sofia-host/hosts/pixel and in a package installed under the user's data. Inside the packed app (app.asar) it holds the IDE's
// files only: Python and pixel.exe cannot read an asar, so there the tools are the bundled runtime's (the layout falls back to it).
const HOST_ROOT = path.resolve(__dirname, '..', '..', '..');
const HOST_IN_ASAR = /\.asar([\\/]|$)/i.test(HOST_ROOT);
const HOST_HAS_TOOL = !HOST_IN_ASAR && fs.existsSync(path.join(HOST_ROOT, 'pixel.py'));

// pixel.exe beside a pixel.py tool: supports SOFIA_PIXEL_EXE, the host's own folder (sofia-host/hosts/pixel/build/pixel(.exe)),
// and classic/runtime 2-c/hosts/pixel/pixel.py -> 2-c/build/pixel(.exe).
function pixelExeFor(pixelTool) {
  if (process.env.SOFIA_PIXEL_EXE) {
    return process.env.SOFIA_PIXEL_EXE;
  }
  if (!pixelTool) {
    return null;
  }
  if (/\.exe$|[\\/]pixel$/i.test(pixelTool)) {
    return pixelTool;
  }
  const exe = 'pixel' + EXE_EXT;
  const dir = path.dirname(pixelTool);
  const localBuild = path.join(dir, 'build', exe);
  const classicBuild = path.resolve(dir, '..', '..', 'build', exe);
  if (fs.existsSync(localBuild)) {
    return localBuild;
  }
  if (fs.existsSync(classicBuild)) {
    return classicBuild;
  }
  // (neither is built yet: the classic layout is the one where this folder lies in the core's own 2-c tree)
  return fs.existsSync(path.resolve(dir, '..', '..', 'include', 'sofia.h')) ? classicBuild : localBuild;
}

// Pixel's part of resolveLayout: roots, examples and docs: those of this host's own folder (HOST_ROOT) when its tool is
// there, else those of the classic/runtime layout (the core's 2-c/hosts/pixel, as the bundled runtime has them).
// ctx: { root (the Sofia folder), coreRoot, coreExamples }
function pixelLayout({ root, coreRoot, coreExamples }) {
  const pixelRoot = HOST_HAS_TOOL ? HOST_ROOT : path.join(coreRoot, '2-c', 'hosts', 'pixel');
  const pixelExamples = fs.existsSync(path.join(pixelRoot, 'examples', 'pixel-ex'))
    ? path.join(pixelRoot, 'examples', 'pixel-ex')
    : path.join(coreExamples, 'pixel-ex');
  const pixelUiLib = fs.existsSync(path.join(pixelRoot, 'lib', 'ui', 'main.sf'))
    ? path.join(pixelRoot, 'lib', 'ui')
    : path.join(pixelExamples, '39-ui-kit', 'lib', 'ui');
  const pixelSpec = fs.existsSync(path.join(pixelRoot, 'docs', 'pixel모듈-명세.md'))
    ? path.join(pixelRoot, 'docs', 'pixel모듈-명세.md')
    : path.join(root, 'pixel모듈-명세.md');
  const pixelGuide = path.join(pixelRoot, '규격.md');
  const pixelPy = path.join(pixelRoot, 'pixel.py');
  return {
    pixelRoot,
    pixelPy,
    pixelExe: pixelExeFor(pixelPy),
    pixelExamples,
    pixelUiLib,
    pixelSpec,
    pixelGuide,
  };
}

// The tool's places in a Sofia folder: the classic/runtime layout (the bundled runtime has it so). Where this host itself lies is
// not one of them: toolPaths gives it (the run core looks there first).
const TOOL_CANDIDATES = [['2-c', 'hosts', 'pixel', 'pixel.py']];

const pixelHost = {
  id: 'pixel',
  exe: 'pixel',
  toolCandidates: TOOL_CANDIDATES,
  toolPaths: HOST_HAS_TOOL ? [path.join(HOST_ROOT, 'pixel.py')] : [],
  tool: TOOL_CANDIDATES[0],
  // an import line at the top of the entry file (px: the module's name before 2026-12-01)
  importRe: /^import\s+(pixel|px)\b/,
  // config.sf: const HOST = 'pixel'
  confRe: /^\s*const\s+HOST\s*=\s*\(*\s*(?:'pixel'|"pixel")/m,
  // what the console runners say when a module deeper in the program imports pixel
  missingRe: /module '(pixel|px)' not found/,
  layout: pixelLayout,
};

// Registers the pixel host in a run core, and returns the core: the pixel IDE does it at its start (main.js, from the
// plugin's hosts), and so do the tests of pixel's parts. The run core itself does not know pixel.
function registerPixel(core) {
  core.registerHost(pixelHost);
  return core;
}

module.exports = { pixelHost, pixelExeFor, pixelLayout, registerPixel, HOST_ROOT };
