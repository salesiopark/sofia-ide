// A test plugin that is listed but not installed by the checks.
'use strict';

function makeExtra() {
  return { id: 'extra', libs: { 'extra.tools': { srcOf: () => __dirname, to: 'extratools', use: 'import lib.extratools as t', description: 'Extra의 도구 모음' } } };
}

module.exports = { makeExtra };