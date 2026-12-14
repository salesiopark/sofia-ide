// A test plugin (not a real one): a host named demo (its tool is not there) and a library (kit/). It has no page parts and no channels.
'use strict';

const path = require('path');

function createPlugin(ctx) {
  return {
    id: 'demo',
    hosts: [{
      id: 'demo',
      toolCandidates: [['demo-tool', 'run.py']],
      importRe: /^import\s+demo\b/,
      confRe: /HOST\s*=\s*['"]demo['"]/,
      missingRe: /No module named 'demo'/,
    }],
    hostNames: { demo: 'Demo 실행기' },
    libs: { 'demo.kit': { srcOf: () => path.join(__dirname, 'kit'), to: 'demokit', use: 'import lib.demokit as kit', description: '시험용 라이브러리' } },
  };
}

module.exports = { createPlugin };