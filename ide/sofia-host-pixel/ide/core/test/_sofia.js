'use strict';
// Where the other folders of the Sofia workspace are, for the tests of this host (they need sofia-ide's files: the run core, the page
// guard, the completion). The host itself does not know them: only these tests do, and the places can be given:
//   SOFIA_WORKSPACE_DIR   the folder that holds sofia-ide/ and sofia-script/   (default: the first folder above this host that holds sofia-ide/)
//   SOFIA_IDE_DIR         the folder of sofia-ide                              (default: <workspace>/sofia-ide)
const fs = require('fs');
const path = require('path');

const HOST_ROOT = path.resolve(__dirname, '..', '..', '..');

function findWorkspace(from) {
  let d = from;
  for (let i = 0; i < 6; i++) {
    const up = path.dirname(d);
    if (up === d) {
      break;
    }
    d = up;
    if (fs.existsSync(path.join(d, 'sofia-ide', 'app', 'plugin-catalog.js'))) {
      return d;
    }
  }
  return path.resolve(from, '..');
}

const SOFIA = process.env.SOFIA_WORKSPACE_DIR ? path.resolve(process.env.SOFIA_WORKSPACE_DIR) : findWorkspace(HOST_ROOT);
const CORE_ROOT = process.env.SOFIA_IDE_DIR ? path.resolve(process.env.SOFIA_IDE_DIR) : path.join(SOFIA, 'sofia-ide');

// a file of sofia-ide, required (the one module a file has once: the same run core the plugin gets as ctx.core)
const fromCore = (rel) => require(path.join(CORE_ROOT, ...String(rel).split('/')));

module.exports = { HOST_ROOT, SOFIA, CORE_ROOT, fromCore };
