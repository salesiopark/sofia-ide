// The core IDE by itself: Sofia files, runs on the AST interpreter and the C VM, the AI window; no plugin, so no host,
// no pixel tabs. Host plugins (pixel, later others) are installed on it.
//
//   electron app/core-main.js [--selftest] [--open DIR [FILE]]
'use strict';

const os = require('os');
const path = require('path');
const { app } = require('electron');

// the checks of this product (--selftest) keep their browser files apart from the user's IDE
if (process.argv.includes('--selftest')) {
  app.setPath('userData', path.join(os.tmpdir(), 'sofia-ide-selftest'));
}

require('./start.js').startIde({ id: 'core', plugins: [] });
