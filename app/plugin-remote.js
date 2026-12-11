// Host packages from the internet: the catalog of the repository of hosts (sofia-host's catalog.json on GitHub), the download of a
// package's zip, its checks, and its unpacking into the user's plugin folder (<userData>/plugins/<id>). Used by ide-main.js
// (packages:remote, packages:download); it needs nothing but Node (the fetch function is given), so the rules are tested without
// Electron (core/test/plugin-remote.test.js).
//
// catalog.json (format 1), written by sofia-host/tools/make_release.py:
//   { "format": 1, "packages": [{ "id", "name", "version", "description", "platform": "win-x64",
//       "requires": { "sofia-script": "1.0.0" }, "url", "sha256", "size" }] }
// What is trusted is the catalog's address (CATALOG_URL, HTTPS: sofia-host) and the places of the zips (ALLOW: the releases of
// sofia-host and the host repositories sofia-host-pixel, sofia-host-arduino, ... under salesiopark); a
// package whose url lies elsewhere is not offered. A zip must have the size and the SHA-256 the catalog gives, and hold only the
// folder named as the package's id: files and folders, no links, no path that leaves the folder, each file whole (CRC-32). It is
// unpacked into a hidden folder beside the others (discover() passes over folders whose names start with a dot) and renamed into
// place when it is whole and its sofia-plugin.json is the package's, so a failed download leaves nothing that looks installed.
// A package is the program's own code, run with the IDE's rights: ide-main.js asks the user before it downloads one.
//
// SOFIA_PLUGIN_CATALOG=URL takes another catalog (the IDE's checks serve one on this PC; a repository of one's own): its zips must
// then lie under the catalog's folder, and plain http is allowed only on this PC (127.0.0.1, localhost).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readManifest, ID_RE } = require('./plugin-catalog.js');

const CATALOG_URL = 'https://raw.githubusercontent.com/salesiopark/sofia-host/main/catalog.json';
// where a zip may come from on GitHub: the registry repository or a host repository (sofia-host-<name>), never g/y flags
const ALLOW = /^https:\/\/github\.com\/salesiopark\/sofia-host(?:-[a-z0-9]+)*\/releases\/download\//;
const ALLOW_TEXT = 'https://github.com/salesiopark/sofia-host(-<이름>)/releases/download/';
const MAX_CATALOG = 1024 * 1024;
const MAX_ZIP = 256 * 1024 * 1024;
const MAX_UNPACKED = 1024 * 1024 * 1024;
const MAX_FILES = 20000;
const VERSION_RE = /^\d+(\.\d+){0,3}([-+][0-9A-Za-z.-]+)?$/;

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

// ---------------------------------------------------------------- where the catalog is

// { url, allow }: the catalog's address and the start every package's url must have
function catalogSource(env = process.env) {
  const own = env.SOFIA_PLUGIN_CATALOG;
  if (!own) {
    return { url: CATALOG_URL, allow: ALLOW };
  }
  let u;
  try {
    u = new URL(own);
  } catch (e) {
    throw new Error(`SOFIA_PLUGIN_CATALOG가 주소가 아닙니다: ${own}`);
  }
  if (u.protocol !== 'https:' && !isLoopback(u)) {
    throw new Error('SOFIA_PLUGIN_CATALOG는 https 주소(또는 이 PC의 http 주소)여야 합니다');
  }
  return { url: u.href, allow: new URL('.', u).href };
}

function isLoopback(u) {
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
}

// the platform a package must be built for: win-x64, linux-x64, mac-arm64 ...
function platformId(platform = process.platform, arch = process.arch) {
  return `${{ win32: 'win', darwin: 'mac' }[platform] || platform}-${arch}`;
}

// ---------------------------------------------------------------- versions

// a.b.c compared as numbers (what follows - or + is not compared): -1, 0, 1
function compareVersions(a, b) {
  const nums = (v) => String(v || '').split(/[-+]/)[0].split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const x = nums(a);
  const y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) {
      return d < 0 ? -1 : 1;
    }
  }
  return 0;
}

// the version of the sofia-script the IDE runs on (its sofia.py: VERSION = '1.0.1'), or '' when it cannot be read
function runtimeVersion(coreRoot) {
  try {
    const m = /^VERSION = '([^']+)'/m.exec(fs.readFileSync(path.join(coreRoot, 'sofia.py'), 'utf8'));
    return m ? m[1] : '';
  } catch (e) {
    return '';
  }
}

// ---------------------------------------------------------------- the catalog

// why an entry of the catalog is not taken, or ''
function checkEntry(p, allow) {
  if (!isMap(p)) {
    return '목록의 항목이 객체가 아닙니다';
  }
  if (typeof p.id !== 'string' || !ID_RE.test(p.id)) {
    return 'id가 올바르지 않습니다';
  }
  if (!isText(p.name, 60) || !isText(p.version, 20) || !VERSION_RE.test(p.version)) {
    return 'name 또는 version이 올바르지 않습니다';
  }
  if (p.description !== undefined && !(typeof p.description === 'string' && p.description.length <= 300)) {
    return 'description이 너무 깁니다';
  }
  if (typeof p.platform !== 'string' || !/^[a-z0-9]+-[a-z0-9]+$/.test(p.platform)) {
    return 'platform이 올바르지 않습니다';
  }
  if (p.requires !== undefined && !(isMap(p.requires) && (p.requires['sofia-script'] === undefined || VERSION_RE.test(String(p.requires['sofia-script']))))) {
    return 'requires가 올바르지 않습니다';
  }
  return checkFile(p, allow);
}

// what follows `allow` in `url` (allow: a string prefix for SOFIA_PLUGIN_CATALOG, or an anchored RegExp for GitHub), or null
function restOf(url, allow) {
  if (typeof url !== 'string') {
    return null;
  }
  if (typeof allow === 'string') {
    return url.startsWith(allow) ? url.slice(allow.length) : null;
  }
  const m = allow instanceof RegExp ? allow.exec(url) : null;
  return m && m.index === 0 ? url.slice(m[0].length) : null;
}

// why the file of an entry (url, sha256, size) is not taken, or ''
function checkFile(p, allow) {
  const rest = restOf(p.url, allow);
  if (rest === null || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(rest) || rest.split('/').some((s) => s === '.' || s === '..')) {
    return `url이 허용한 곳(${typeof allow === 'string' ? allow : ALLOW_TEXT}) 밖입니다`;
  }
  if (typeof p.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(p.sha256)) {
    return 'sha256이 없습니다';
  }
  if (!Number.isInteger(p.size) || p.size <= 0 || p.size > MAX_ZIP) {
    return 'size가 올바르지 않습니다';
  }
  return '';
}

// The catalog's text -> { packages: [entries for this platform], problems: ['id: why'] }; throws when it is no catalog at all
function parseCatalog(text, { allow, platform }) {
  let j;
  try {
    j = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch (e) {
    throw new Error(`catalog.json을 읽지 못했습니다: ${e.message}`);
  }
  if (!isMap(j) || j.format !== 1 || !Array.isArray(j.packages)) {
    throw new Error('catalog.json의 형식(format 1)이 아닙니다');
  }
  const packages = [];
  const problems = [];
  const seen = new Set();
  for (const p of j.packages) {
    const why = checkEntry(p, allow);
    if (why) {
      problems.push(`${isMap(p) && typeof p.id === 'string' ? p.id : '?'}: ${why}`);
      continue;
    }
    if (p.platform !== platform || seen.has(p.id)) {
      continue;                            // (a build for another platform; the same id twice: the first one)
    }
    seen.add(p.id);
    packages.push({
      id: p.id, name: p.name, version: p.version, description: p.description || '', platform: p.platform,
      requires: p.requires && p.requires['sofia-script'] ? String(p.requires['sofia-script']) : '',
      url: p.url, sha256: p.sha256.toLowerCase(), size: p.size,
    });
  }
  return { packages, problems };
}

// The catalog's text, fetched (fetch: the fetch function, Electron's net.fetch in the IDE)
async function fetchCatalog({ fetch, url, timeoutMs = 20000 }) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`목록을 받지 못했습니다(인터넷 연결을 확인하세요): ${e && e.message ? e.message : e}`);
  }
  if (!res.ok) {
    throw new Error(`목록을 받지 못했습니다: HTTP ${res.status}`);
  }
  const text = await res.text();
  if (text.length > MAX_CATALOG) {
    throw new Error('catalog.json이 너무 큽니다');
  }
  return text;
}

// The catalog's packages as the Host view shows them, beside the packages found on this PC (local: [{ id, dir, manifest }]):
//   action  'install'  not here
//           'update'   an older version that was downloaded before (it lies in installDir)
//           'none'     here already: the same or a newer version, the product's own, or a folder the user or a developer put
//                      somewhere else (a download must not replace it)
//   blocked why it cannot be installed: it needs a newer sofia-script than the one the IDE runs on (runtime; '' = not known)
function remoteEntries({ packages, local, builtin = new Set(), installDir, runtime = '' }) {
  return packages.map((p) => {
    const have = local.find((l) => l.id === p.id) || null;
    let action = 'install';
    if (builtin.has(p.id)) {
      action = 'none';
    } else if (have) {
      action = isInside(installDir, have.dir) && compareVersions(p.version, have.manifest.version) > 0 ? 'update' : 'none';
    }
    const blocked = p.requires && runtime && compareVersions(runtime, p.requires) < 0
      ? `sofia-script ${p.requires} 이상이 필요합니다 (이 IDE: ${runtime})` : '';
    return Object.assign({}, p, { action, haveVersion: have ? have.manifest.version : '', blocked });
  });
}

function isInside(root, dir) {
  if (!root || !dir) {
    return false;
  }
  const r = path.relative(path.resolve(root), path.resolve(dir));
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
}

// ---------------------------------------------------------------- the download

// The zip of a catalog entry, fetched and checked (the size and the SHA-256 the catalog gives) -> Buffer
async function download(entry, { fetch, allow, timeoutMs = 300000 }) {
  const why = isMap(entry) ? checkFile(entry, allow) : '목록의 항목이 아닙니다';
  if (why) {
    throw new Error(`${entry && entry.id}: ${why}`);
  }
  let res;
  try {
    res = await fetch(entry.url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`내려받지 못했습니다: ${e && e.message ? e.message : e}`);
  }
  if (!res.ok) {
    throw new Error(`내려받지 못했습니다: HTTP ${res.status}`);
  }
  if (res.url) {
    const where = new URL(res.url);
    if (where.protocol !== 'https:' && !isLoopback(where)) {
      throw new Error('https가 아닌 곳으로 옮겨져서 받지 않았습니다');
    }
  }
  const told = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
  if (told && told !== entry.size) {
    throw new Error(`받을 파일의 크기(${told})가 목록의 크기(${entry.size})와 다릅니다`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== entry.size) {
    throw new Error(`받은 파일의 크기(${buf.length})가 목록의 크기(${entry.size})와 다릅니다`);
  }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== entry.sha256.toLowerCase()) {
    throw new Error('받은 파일의 SHA-256이 목록과 다릅니다. 파일을 쓰지 않았습니다');
  }
  return buf;
}

// ---------------------------------------------------------------- zip

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// The entries of a zip: [{ name, dir, data }]. Only what a package needs: stored or deflated files, no encryption, no zip64, UTF-8
// or ASCII names; a name that is absolute, has a backslash, a drive, or a . or .. part is refused, and so is a link.
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error('zip 파일이 아닙니다');
  }
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('zip64는 읽지 않습니다');
  }
  if (count > MAX_FILES || cdOff + cdSize > eocd) {
    throw new Error('zip의 목차가 올바르지 않습니다');
  }
  const out = [];
  const names = new Set();
  let total = 0;
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('zip의 목차가 올바르지 않습니다');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    const raw = buf.subarray(p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (!(flags & 0x800) && raw.some((b) => b > 127)) {
      throw new Error('zip 안 파일 이름의 인코딩을 알 수 없습니다');
    }
    const name = raw.toString('utf8');
    if (flags & 1) {
      throw new Error(`암호가 걸린 파일입니다: ${name}`);
    }
    const isDir = name.endsWith('/');
    const parts = (isDir ? name.slice(0, -1) : name).split('/');
    if (name === '' || name.startsWith('/') || /[\\:\0]/.test(name) || parts.some((s) => s === '' || s === '.' || s === '..')) {
      throw new Error(`zip 안의 경로가 올바르지 않습니다: ${name}`);
    }
    if (((ext >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`zip 안에 링크가 있습니다: ${name}`);
    }
    if (names.has(name.toLowerCase())) {
      throw new Error(`zip 안에 같은 이름이 두 번 있습니다: ${name}`);
    }
    names.add(name.toLowerCase());
    if (isDir) {
      out.push({ name, dir: true, data: null });
      continue;
    }
    total += usize;
    if (total > MAX_UNPACKED) {
      throw new Error('zip을 풀면 너무 큽니다');
    }
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) {
      throw new Error(`zip이 올바르지 않습니다: ${name}`);
    }
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > buf.length) {
      throw new Error(`zip이 잘렸습니다: ${name}`);
    }
    const packed = buf.subarray(start, start + csize);
    let data;
    if (method === 0) {
      data = Buffer.from(packed);
    } else if (method === 8) {
      data = zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, usize) });
    } else {
      throw new Error(`zip의 압축 방식(${method})을 읽지 않습니다: ${name}`);
    }
    if (data.length !== usize || crc32(data) !== crc) {
      throw new Error(`zip 안의 파일이 깨졌습니다: ${name}`);
    }
    out.push({ name, dir: false, data });
  }
  return out;
}

// A zip of these entries ([{ name, data }]: data a Buffer or a string; a name ending in / is a folder), deflated, with UTF-8
// names: what the checks serve as a package
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.name.endsWith('/') ? Buffer.alloc(0) : Buffer.from(e.data === undefined ? '' : e.data);
    const packed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x800, 6);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    locals.push(head, name, packed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(packed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(e.mode ? (e.mode << 16) >>> 0 : 0, 38);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, name);
    offset += head.length + name.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---------------------------------------------------------------- installing

// Unpacks a package's zip (one folder named `id`) into installDir/<id>, replacing an older one there: unpacked first into a hidden
// folder of installDir, checked (its sofia-plugin.json, with this id), then renamed into place. -> { dir, manifest, replaced }
function installZip(buf, id, installDir) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error(`플러그인 id가 올바르지 않습니다: ${id}`);
  }
  const files = readZip(buf);
  const top = `${id}/`;
  const stray = files.find((f) => !f.name.startsWith(top));
  if (stray) {
    throw new Error(`zip 안의 ${stray.name}: 모든 파일이 ${top} 폴더 안에 있어야 합니다`);
  }
  fs.mkdirSync(installDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(installDir, `.download-${id}-`));
  try {
    const pkgDir = path.join(tmp, id);
    fs.mkdirSync(pkgDir);
    for (const f of files) {
      const rel = f.name.slice(top.length);
      if (!rel) {
        continue;
      }
      const dest = path.join(pkgDir, ...rel.split('/').filter(Boolean));
      if (!isInside(pkgDir, dest)) {
        throw new Error(`zip 안의 경로가 올바르지 않습니다: ${f.name}`);
      }
      if (f.dir) {
        fs.mkdirSync(dest, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.data);
      }
    }
    const r = readManifest(pkgDir);
    if (r.error) {
      throw new Error(`받은 패키지의 ${r.error}`);
    }
    if (r.manifest.id !== id) {
      throw new Error(`받은 패키지의 id(${r.manifest.id})가 목록의 id(${id})와 다릅니다`);
    }
    const dest = path.join(installDir, id);
    let old = null;
    if (fs.existsSync(dest)) {
      old = path.join(tmp, '.old');
      try {
        fs.renameSync(dest, old);
      } catch (e) {
        throw new Error(`${dest}을(를) 바꾸지 못했습니다. 그 플러그인으로 실행 중인 프로그램을 끝내고 다시 해 보세요 (${e.code || e.message})`);
      }
    }
    try {
      fs.renameSync(pkgDir, dest);
    } catch (e) {
      if (old) {
        fs.renameSync(old, dest);
      }
      throw new Error(`${dest}에 넣지 못했습니다: ${e.code || e.message}`);
    }
    return { dir: dest, manifest: r.manifest, replaced: !!old };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });       // (with the old version)
    } catch (e) {
      // a file of the old version still held: the hidden folder is left, and discover() passes over it
    }
  }
}

module.exports = {
  CATALOG_URL, ALLOW, ALLOW_TEXT, restOf, catalogSource, platformId, compareVersions, runtimeVersion, checkEntry, parseCatalog, fetchCatalog, remoteEntries,
  download, readZip, makeZip, crc32, installZip, isInside,
};
