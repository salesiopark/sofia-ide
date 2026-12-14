// The pixel host's IDE checks (ide/app/selftest.js) run on the core IDE (sofia-ide) with the pixel plugin INSTALLED: the core starts
// with no plugin of its own (id 'core'), finds this host's package (sofia-plugin.json) in this folder (sofia-host-pixel/)
// and loads it the way the Host view's install does at the next start. The window stays hidden.
//
//   node ../sofia-ide/node_modules/electron/cli.js ide/tools/selftest.js --selftest        (in sofia-host-pixel/)
//
// sofia-ide is found as the tests find it (ide/core/test/_sofia.js: beside sofia-host-pixel/, or SOFIA_IDE_DIR). The arguments below are
// what an install would have saved: the installed list, and where the package is looked for (a run of the checks looks only where it
// is told). One line per check: 'SELFTEST ok NAME' or 'SELFTEST FAIL NAME: why'; the exit code is the number of failures.
'use strict';

const path = require('path');
const { HOST_ROOT, CORE_ROOT } = require('../core/test/_sofia.js');

process.argv.push('--plugins=pixel', `--plugin-dir=${HOST_ROOT}`);
require(path.join(CORE_ROOT, 'app', 'start.js')).startIde({ id: 'core', plugins: [], selftest: path.join(__dirname, '..', 'app', 'selftest.js') });
