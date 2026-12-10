// The core IDE by itself: Sofia files, runs on the AST interpreter and the C VM, the AI window; no plugin, so no host,
// no pixel tabs. It is what other IDEs (ide-pixel, later ide-arduino) are built on.
//
//   electron app/core-main.js [--selftest] [--open DIR [FILE]]
'use strict';

const os = require('os');
const path = require('path');
const { app } = require('electron');

// the checks of this product (--selftest) keep their browser files apart from the user's IDE
if (process.argv.includes('--selftest')) {
  app.setPath('userData', path.join(os.tmpdir(), 'sofia-ide-core-selftest'));
}

require('./start.js').startIde({ id: 'core', plugins: [] });
