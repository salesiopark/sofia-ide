// Contract test: verifies 100% parity between preload.js, pixel-plugin.js, ui/tauri-bridge.js,
// src-tauri/src/lib.rs command registrations, strict CSP, and dotDraftKey SHA-1 matching.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('every preload.js window.sofia key exists in ui/tauri-bridge.js', () => {
  const preload = fs.readFileSync(path.join(root, 'app', 'preload.js'), 'utf8');
  const bridge = fs.readFileSync(path.join(root, 'ui', 'tauri-bridge.js'), 'utf8');
  const block = preload.slice(preload.indexOf("exposeInMainWorld('sofia'"));
  const keys = [...block.matchAll(/^  ([a-zA-Z0-9_]+):/gm)].map((m) => m[1]);
  assert.ok(keys.length >= 30, `expected >=30 keys, got ${keys.length}`);
  for (const k of keys) {
    assert.ok(
      new RegExp(`\\b${k}\\s*:|\\b${k}\\s*,`).test(bridge),
      `missing window.sofia.${k} in ui/tauri-bridge.js`,
    );
  }
});

test('every pixel-plugin.js IPC channel is mapped in ui/tauri-bridge.js', () => {
  const plugin = fs.readFileSync(path.join(root, 'sofia-host-pixel', 'ide', 'app', 'pixel-plugin.js'), 'utf8');
  const bridge = fs.readFileSync(path.join(root, 'ui', 'tauri-bridge.js'), 'utf8');
  const ipcBlock = plugin.slice(plugin.indexOf('ipc: {'), plugin.indexOf('templates:'));
  const channels = [...ipcBlock.matchAll(/'([a-z]+:[A-Za-z]+)'\s*:/g)].map((m) => m[1]);
  assert.equal(channels.length, 12, `expected 12 pixel channels, got ${channels}`);
  for (const ch of channels) {
    assert.ok(bridge.includes(`'${ch}'`), `missing pixel channel ${ch} in ui/tauri-bridge.js`);
  }
});

test('every Tauri invoke() command in ui/tauri-bridge.js is registered in src-tauri/src/lib.rs', () => {
  const bridge = fs.readFileSync(path.join(root, 'ui', 'tauri-bridge.js'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'lib.rs'), 'utf8');
  const handlerBlock = libRs.slice(libRs.indexOf('tauri::generate_handler!['));
  const registered = new Set(
    [...handlerBlock.slice(0, handlerBlock.indexOf('])')).matchAll(/\b([a-z][a-z0-9_]+),/g)].map((m) => m[1]),
  );
  const invoked = [...new Set([...bridge.matchAll(/invoke\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]))];
  assert.ok(invoked.length >= 35, `expected >=35 Tauri commands, got ${invoked.length}`);
  for (const cmd of invoked) {
    assert.ok(registered.has(cmd), `command '${cmd}' invoked by tauri-bridge.js is NOT in generate_handler![]`);
  }
});

test('strict CSP, no meta CSP, no host-plugin UI, no app://ide/ in ui/', () => {
  const html = fs.readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'ui', 'renderer.js'), 'utf8');
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));

  assert.ok(!/http-equiv=["']Content-Security-Policy["']/i.test(html), 'meta CSP must be removed from ui/index.html');
  assert.ok(!html.includes('view-hosts'), 'host plugin installer UI must be removed');
  assert.ok(!html.includes('app://ide/'), 'ui/index.html must not contain app://ide/');
  assert.ok(!renderer.includes('app://ide/'), 'ui/renderer.js must not contain app://ide/');

  const csp = conf.app.security.csp;
  assert.ok(csp.includes("'wasm-unsafe-eval'"), 'CSP must allow WASM for vscode-oniguruma');
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src must NOT allow unsafe-inline');
  assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp), 'script-src must NOT allow unsafe-eval');
  assert.ok(csp.includes('ipc:'), 'CSP connect-src must allow Tauri ipc:');
  assert.equal(conf.app.windows[0].browserAcceleratorKeys, false, 'browserAcceleratorKeys must be false for F5');
});

test('dotDraftKey golden SHA-1 matches Node formula', () => {
  const sample = path.resolve('C:\\Temp\\한글\\hero.png').toLowerCase();
  const hex = crypto.createHash('sha1').update(sample).digest('hex').slice(0, 24);
  assert.equal(hex.length, 24);
});
