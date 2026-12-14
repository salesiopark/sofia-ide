// How an IDE starts. A start file (the core's own entry core-main.js, or a host's check runner such as sofia-host/hosts/pixel/ide/tools/selftest.js) calls startIde(profile) once, as the first
// thing its main file does; the code of the IDE (ide-main.js) then runs with that profile and nothing else is started
// by requiring it.
//
//   startIde({ id, plugins, selftest })
//     id        the product's name ('pixel', 'core')
//     plugins   [createPlugin, ...]: what the product has besides the core; each is called with what ide-main.js lends
//               (the main-process plugin: hosts, channels, page parts, project kinds ... see pixel-plugin.js)
//     selftest  (optional) the file of the product's automatic checks (--selftest): exports run(win, ctx);
//               the core's small checks (selftest-core.js) when there is none
'use strict';

let current = null;

function startIde(profile) {
  if (current) {
    throw new Error('startIde: the IDE has started already');
  }
  if (!profile || typeof profile.id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(profile.id)
    || !Array.isArray(profile.plugins) || !profile.plugins.every((f) => typeof f === 'function')
    || (profile.selftest !== undefined && typeof profile.selftest !== 'string')) {
    throw new Error('startIde: a profile is { id, plugins: [createPlugin, ...], selftest?: file }');
  }
  current = Object.freeze({ id: profile.id, plugins: Object.freeze([...profile.plugins]), selftest: profile.selftest });
  require('./ide-main.js');
}

// The profile the IDE was started with (ide-main.js reads it when it loads)
function getProfile() {
  if (!current) {
    throw new Error('the IDE is started by startIde(profile), not by requiring ide-main.js');
  }
  return current;
}

module.exports = { startIde, getProfile };
