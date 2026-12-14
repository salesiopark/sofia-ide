// Writes app/stdlib-api.json, the standard library for the editor's completion (core/stdapi.js):
//   node tools/make-stdlib.js          (from ide/; after the VM's names or the docs changed)
// The IDE reads the file as it is, so the installed IDE needs no Sofia sources. core/test checks it is up to date.
'use strict';

const fs = require('fs');
const path = require('path');
const { buildStdApi } = require('../core/stdapi.js');

const IDE = path.resolve(__dirname, '..');
const out = path.join(IDE, 'app', 'stdlib-api.json');
fs.writeFileSync(out, JSON.stringify(buildStdApi(path.resolve(IDE, '..')), null, 1) + '\n');
console.log(out);
