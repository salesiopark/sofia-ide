// Where the plugins of the page sign in. A plugin file (pixel-renderer.js) loads before renderer.js and calls
//   SofiaIde.register({ id, setup(ide) })
// renderer.js then calls setup(ide) of each, once, before the page starts; `ide` is what the page lends to them
// (renderer.js, "the plugins": the tab kinds, file handlers, menus, project kinds, host APIs and the parts of the page).
/* global window */
'use strict';

(function () {
  const plugins = [];
  window.SofiaIde = {
    plugins,
    register(plugin) {
      if (!plugin || typeof plugin.id !== 'string' || typeof plugin.setup !== 'function') {
        throw new Error('SofiaIde.register: a plugin needs an id and setup(ide)');
      }
      plugins.push(plugin);
    },
  };
})();
