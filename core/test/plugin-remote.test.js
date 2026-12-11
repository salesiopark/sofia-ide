'use strict';
// The hosts from the internet (app/plugin-remote.js): the catalog and what of it is offered, the download and its checks, the zip
// reader, and the unpacking into the plugin folder. No network: the fetch function is a fake one.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../../app/plugin-remote.js');
const cat = require('../../app/plugin-catalog.js');

const ALLOW = R.ALLOW;
const REL = 'https://github.com/salesiopark/sofia-host-pixel/releases/download/';
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// a package's zip: one folder named id, with its manifest and main
function packageZip(id, version, extra = []) {
  return R.makeZip([
    { name: `${id}/` },
    { name: `${id}/sofia-plugin.json`, data: JSON.stringify({ id, name: `${id} 호스트`, version, main: 'main.js' }) },
    { name: `${id}/main.js`, data: `exports.createPlugin = () => ({ id: '${id}' });\n` },
    ...extra,
  ]);
}

function entry(id, version, buf, over = {}) {
  return Object.assign({
    id, name: id, version, description: '', platform: 'win-x64', requires: { 'sofia-script': '1.0.0' },
    url: `${REL}${id}-v${version}/${id}-${version}-win-x64.zip`, sha256: sha(buf), size: buf.length,
  }, over);
}

// a fetch that answers from a map url -> { body, status, url, length }
function fakeFetch(map) {
  const asked = [];
  const f = async (url) => {
    asked.push(url);
    const a = map[url];
    if (!a) {
      return { ok: false, status: 404, url, headers: { get: () => null }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const body = Buffer.from(a.body);
    return {
      ok: (a.status || 200) < 400, status: a.status || 200, url: a.url || url,
      headers: { get: (h) => (h === 'content-length' ? String(a.length === undefined ? body.length : a.length) : null) },
      text: async () => body.toString('utf8'),
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
    };
  };
  f.asked = asked;
  return f;
}

test('catalogSource: GitHub by default; SOFIA_PLUGIN_CATALOG over https anywhere, over http only on this PC', () => {
  assert.deepStrictEqual(R.catalogSource({}), { url: R.CATALOG_URL, allow: ALLOW });
  assert.ok(R.CATALOG_URL.startsWith('https://raw.githubusercontent.com/') && ALLOW instanceof RegExp && !/[gy]/.test(ALLOW.flags));
  assert.deepStrictEqual(R.catalogSource({ SOFIA_PLUGIN_CATALOG: 'https://example.org/hosts/catalog.json' }),
    { url: 'https://example.org/hosts/catalog.json', allow: 'https://example.org/hosts/' });
  assert.strictEqual(R.catalogSource({ SOFIA_PLUGIN_CATALOG: 'http://127.0.0.1:5000/c/catalog.json' }).allow, 'http://127.0.0.1:5000/c/');
  assert.throws(() => R.catalogSource({ SOFIA_PLUGIN_CATALOG: 'http://example.org/catalog.json' }), /https/);
  assert.throws(() => R.catalogSource({ SOFIA_PLUGIN_CATALOG: 'not a url' }), /주소/);
  assert.strictEqual(R.platformId('win32', 'x64'), 'win-x64');
});

test('parseCatalog: the entries of this platform; entries that are not right are left out and named; not a catalog throws', () => {
  const buf = Buffer.from('zip');
  const good = entry('pixel', '0.1.0', buf);
  const text = JSON.stringify({
    format: 1, packages: [
      good,
      entry('linuxonly', '1.0.0', buf, { platform: 'linux-x64' }),
      entry('evil', '1.0.0', buf, { url: 'https://example.org/evil.zip' }),
      entry('climb', '1.0.0', buf, { url: `${REL}../../other/repo.zip` }),
      entry('nosha', '1.0.0', buf, { sha256: 'abc' }),
      entry('Bad Id', '1.0.0', buf),
      entry('huge', '1.0.0', buf, { size: 10 * 1024 * 1024 * 1024 }),
      entry('pixel', '9.9.9', buf),
    ],
  });
  const { packages, problems } = R.parseCatalog(`﻿${text}`, { allow: ALLOW, platform: 'win-x64' });
  assert.deepStrictEqual(packages.map((p) => `${p.id} ${p.version}`), ['pixel 0.1.0'], 'only the first pixel, for this platform');
  assert.strictEqual(packages[0].requires, '1.0.0');
  assert.deepStrictEqual(problems.map((p) => p.split(':')[0]), ['evil', 'climb', 'nosha', 'Bad Id', 'huge']);
  assert.ok(/허용한 곳/.test(problems[0]));
  assert.deepStrictEqual(R.parseCatalog(text, { allow: ALLOW, platform: 'linux-x64' }).packages.map((p) => p.id), ['linuxonly']);
  assert.throws(() => R.parseCatalog('{"format":2,"packages":[]}', { allow: ALLOW, platform: 'win-x64' }), /format 1/);
  assert.throws(() => R.parseCatalog('<html>', { allow: ALLOW, platform: 'win-x64' }), /읽지 못했습니다/);
});

test('ALLOW: accepts sofia-host and sofia-host-<name> releases under salesiopark, refuses lookalikes, traversal and other endpoints', () => {
  const buf = Buffer.from('zip');
  const accept = [
    'https://github.com/salesiopark/sofia-host/releases/download/pixel-v0.1.0/pixel-0.1.0-win-x64.zip',
    'https://github.com/salesiopark/sofia-host-pixel/releases/download/pixel-v0.1.0/pixel-0.1.0-win-x64.zip',
    'https://github.com/salesiopark/sofia-host-arduino/releases/download/rp2040-v0.2.0/rp2040-0.2.0-win-x64.zip',
    'https://github.com/salesiopark/sofia-host-web-2d/releases/download/web-v1.0.0/web-1.0.0-win-x64.zip',
  ];
  for (const url of accept) {
    assert.strictEqual(R.checkEntry(entry('x', '1.0.0', buf, { url }), ALLOW), '', `should accept ${url}`);
  }
  const reject = [
    'https://github.com/salesiopark/sofia-hostile/releases/download/v1/x.zip',
    'https://github.com/salesiopark/sofia-host-/releases/download/v1/x.zip',
    'https://github.com/salesiopark/sofia-host-Pixel/releases/download/v1/x.zip',
    'https://github.com/salesiopark/sofia-host.pixel/releases/download/v1/x.zip',
    'https://github.com/salesiopark/sofia-host-pixel/releases/latest/download/x.zip',
    'https://github.com/salesiopark/sofia-host-pixel/archive/refs/tags/v1.zip',
    'https://github.com/salesiopark/sofia-host-pixel/releases/download/../../../evil/x.zip',
    'https://github.com/salesiopark/sofia-host-pixel/releases/download/v1/x.zip?x=1',
    'https://github.com/salesiopark/sofia-host-pixel%2F..%2Fevil/releases/download/v1/x.zip',
    'https://github.com.evil.org/salesiopark/sofia-host-pixel/releases/download/v1/x.zip',
    'https://user@github.com/salesiopark/sofia-host-pixel/releases/download/v1/x.zip',
    'https://github.com/someone/sofia-host-pixel/releases/download/v1/x.zip',
    'http://github.com/salesiopark/sofia-host-pixel/releases/download/v1/x.zip',
  ];
  for (const url of reject) {
    assert.match(R.checkEntry(entry('x', '1.0.0', buf, { url }), ALLOW), /허용한 곳/, `should reject ${url}`);
  }
});

test('versions: compared as numbers; the runtime\'s from its sofia.py', () => {
  assert.strictEqual(R.compareVersions('1.0.10', '1.0.9'), 1);
  assert.strictEqual(R.compareVersions('1.0', '1.0.0'), 0);
  assert.strictEqual(R.compareVersions('0.9.0', '1.0.0'), -1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-rt-'));
  try {
    fs.writeFileSync(path.join(dir, 'sofia.py'), "import sys\nVERSION = '1.0.1'\n");
    assert.strictEqual(R.runtimeVersion(dir), '1.0.1');
    assert.strictEqual(R.runtimeVersion(path.join(dir, 'nope')), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remoteEntries: install what is not here, update only an older download, never replace a folder put elsewhere; a newer runtime needed blocks', () => {
  const inst = path.join(os.tmpdir(), 'U', 'plugins');
  const p = (id, version, requires = '') => ({ id, name: id, version, requires });
  const local = [
    { id: 'old', dir: path.join(inst, 'old'), manifest: { version: '0.1.0' } },
    { id: 'same', dir: path.join(inst, 'same'), manifest: { version: '1.0.0' } },
    { id: 'dev', dir: path.join(os.tmpdir(), 'Sofia', 'sofia-host', 'hosts', 'dev'), manifest: { version: '0.1.0' } },
  ];
  const out = R.remoteEntries({
    packages: [p('new', '1.0.0'), p('old', '0.2.0'), p('same', '1.0.0'), p('dev', '0.2.0'), p('own', '1.0.0'), p('later', '1.0.0', '2.0.0')],
    local, builtin: new Set(['own']), installDir: inst, runtime: '1.0.1',
  });
  const by = Object.fromEntries(out.map((e) => [e.id, e]));
  assert.strictEqual(by.new.action, 'install');
  assert.strictEqual(by.old.action, 'update');
  assert.strictEqual(by.old.haveVersion, '0.1.0');
  assert.strictEqual(by.same.action, 'none');
  assert.strictEqual(by.dev.action, 'none', 'a developer\'s folder is not replaced by a download');
  assert.strictEqual(by.own.action, 'none');
  assert.ok(/2\.0\.0 이상/.test(by.later.blocked) && !by.new.blocked);
  assert.strictEqual(R.remoteEntries({ packages: [p('later', '1.0.0', '2.0.0')], local: [], installDir: inst, runtime: '' })[0].blocked, '', 'an unknown runtime blocks nothing');
});

test('readZip: what makeZip writes comes back (UTF-8 names); a path that leaves the folder, a link, a broken file, an encrypted one are refused', () => {
  const z = R.makeZip([{ name: 'a/' }, { name: 'a/예제/main.sf', data: "print('안녕')\n" }, { name: 'a/b.bin', data: Buffer.alloc(5000, 7) }]);
  const files = R.readZip(z);
  assert.deepStrictEqual(files.map((f) => [f.name, f.dir]), [['a/', true], ['a/예제/main.sf', false], ['a/b.bin', false]]);
  assert.strictEqual(files[1].data.toString('utf8'), "print('안녕')\n");
  assert.strictEqual(files[2].data.length, 5000);
  for (const name of ['../x.txt', 'a/../../x.txt', '/abs.txt', 'a\\b.txt', 'C:/x.txt', 'a//b.txt', 'a/./b.txt']) {
    assert.throws(() => R.readZip(R.makeZip([{ name, data: 'x' }])), /경로가 올바르지/, name);
  }
  assert.throws(() => R.readZip(R.makeZip([{ name: 'a/link', data: '/etc/passwd', mode: 0o120777 }])), /링크/);
  assert.throws(() => R.readZip(R.makeZip([{ name: 'a/x', data: '1' }, { name: 'A/X', data: '2' }])), /두 번/);
  const broken = Buffer.from(R.makeZip([{ name: 'a/x.txt', data: 'hello hello hello hello' }]));
  broken[30 + 'a/x.txt'.length + 2] ^= 0xff;                     // (a byte of the deflated data)
  assert.throws(() => R.readZip(broken), /깨졌|invalid|incorrect/i);
  const locked = Buffer.from(R.makeZip([{ name: 'a/x.txt', data: 'x' }]));
  const cd = locked.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  locked.writeUInt16LE(locked.readUInt16LE(cd + 8) | 1, cd + 8);
  assert.throws(() => R.readZip(locked), /암호/);
  assert.throws(() => R.readZip(Buffer.from('not a zip at all, just some text that is long enough')), /zip 파일이 아닙니다/);
});

test('download: the file of the catalog, checked by its size and SHA-256; a url outside the repository is not even asked for', async () => {
  const zip = packageZip('fetched', '1.0.0');
  const e = R.parseCatalog(JSON.stringify({ format: 1, packages: [entry('fetched', '1.0.0', zip)] }), { allow: ALLOW, platform: 'win-x64' }).packages[0];
  const ok = fakeFetch({ [e.url]: { body: zip, url: 'https://objects.githubusercontent.com/x/fetched.zip' } });
  assert.ok((await R.download(e, { fetch: ok, allow: ALLOW })).equals(zip));
  const tampered = Buffer.from(zip);
  tampered[tampered.length - 30] ^= 1;
  await assert.rejects(R.download(e, { fetch: fakeFetch({ [e.url]: { body: tampered } }), allow: ALLOW }), /SHA-256/);
  await assert.rejects(R.download(e, { fetch: fakeFetch({ [e.url]: { body: zip.subarray(1) } }), allow: ALLOW }), /크기/);
  await assert.rejects(R.download(e, { fetch: fakeFetch({ [e.url]: { body: zip, url: 'http://example.org/x.zip' } }), allow: ALLOW }), /https/);
  await assert.rejects(R.download(e, { fetch: fakeFetch({}), allow: ALLOW }), /HTTP 404/);
  const outside = fakeFetch({});
  await assert.rejects(R.download(Object.assign({}, e, { url: 'https://example.org/fetched.zip' }), { fetch: outside, allow: ALLOW }), /허용한 곳/);
  assert.deepStrictEqual(outside.asked, [], 'a url outside the repository was asked for');
  const c = fakeFetch({ [R.CATALOG_URL]: { body: '{"format":1,"packages":[]}' } });
  assert.strictEqual(await R.fetchCatalog({ fetch: c, url: R.CATALOG_URL }), '{"format":1,"packages":[]}');
  await assert.rejects(R.fetchCatalog({ fetch: async () => { throw new Error('offline'); }, url: R.CATALOG_URL }), /인터넷 연결/);
});

test('installZip: into <dir>/<id> through a hidden folder, found by discover; a wrong package leaves nothing; a newer one replaces the older', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-plugins-'));
  try {
    const leftovers = () => fs.readdirSync(dir).filter((n) => n.startsWith('.'));
    const r = R.installZip(packageZip('fetched', '1.0.0', [{ name: 'fetched/예제/main.sf', data: 'print(1)\n' }]), 'fetched', dir);
    assert.strictEqual(r.dir, path.join(dir, 'fetched'));
    assert.strictEqual(r.replaced, false);
    assert.ok(fs.existsSync(path.join(dir, 'fetched', '예제', 'main.sf')));
    assert.deepStrictEqual(cat.discover([dir]).packages.map((p) => `${p.id} ${p.manifest.version}`), ['fetched 1.0.0']);
    assert.deepStrictEqual(leftovers(), []);

    assert.throws(() => R.installZip(packageZip('other', '1.0.0'), 'fetched', dir), /fetched\/ 폴더 안/);
    assert.throws(() => R.installZip(R.makeZip([{ name: 'fetched/readme.txt', data: 'no manifest' }]), 'fetched', dir), /sofia-plugin\.json/);
    const wrongId = R.makeZip([
      { name: 'fetched/sofia-plugin.json', data: JSON.stringify({ id: 'impostor', name: 'x', main: 'main.js' }) },
      { name: 'fetched/main.js', data: '' },
    ]);
    assert.throws(() => R.installZip(wrongId, 'fetched', dir), /impostor/);
    assert.throws(() => R.installZip(packageZip('fetched', '1.0.0'), '../up', dir), /id가 올바르지/);
    assert.deepStrictEqual(leftovers(), [], 'a failed install left a folder');
    assert.strictEqual(cat.readManifest(path.join(dir, 'fetched')).manifest.version, '1.0.0', 'a failed install touched the installed one');

    const again = R.installZip(packageZip('fetched', '1.1.0'), 'fetched', dir);
    assert.strictEqual(again.replaced, true);
    assert.strictEqual(cat.readManifest(path.join(dir, 'fetched')).manifest.version, '1.1.0');
    assert.ok(!fs.existsSync(path.join(dir, 'fetched', '예제')), 'files of the old version are left');
    assert.deepStrictEqual(leftovers(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
