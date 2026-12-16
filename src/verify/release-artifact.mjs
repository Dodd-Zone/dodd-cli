// A copy of the parts of the core's ops/scripts/lib/release-artifact.mjs that an
// installer needs: the manifest checks, the strict tar reader, the extractor and the
// link maker. The code is the core's, unchanged; test/sync-core.test.mjs runs both
// copies against the same archives and fails when they disagree. Change the core
// first, then copy the change here.
//
// The manifest (`dodd-release.json`, schema dodd.release/1) lists every shipped file
// (path, mode, size, SHA-256) and every link. Links are not in the tarball: the
// installer creates them (a junction on Windows, a symlink elsewhere).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const RELEASE_SCHEMA = 'dodd.release/1';
export const MANIFEST_FILE = 'dodd-release.json';
/** Written by the installer beside the manifest; never part of the release. */
export const RECEIPT_FILE = '.dodd-release-receipt.json';
export const CORE_REPO = 'Dodd-Zone/dodd';
export const CORE_NAME = 'dodd-core';
/** Platforms the core release builds (owner decision Q2). */
export const PLATFORMS = Object.freeze(['win32-x64', 'linux-x64', 'darwin-arm64']);
const MODES = new Set(['0644', '0755']);
const ROOT_ONLY = new Set([MANIFEST_FILE, RECEIPT_FILE]);

// ------------------------------------------------------------------ paths

/**
 * A manifest path: relative, forward slashes, no empty, `.` or `..` segment, no NUL and no
 * `:` anywhere (a drive, or an NTFS alternate data stream such as `a.js:hidden`).
 */
export function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p || /[\\\0:]/.test(p) || p.startsWith('/')) return false;
  return p.split('/').every((s) => s && s !== '.' && s !== '..');
}

/**
 * Where a manifest link points, as a path from the root, or null when it leaves the root.
 * A target is some `../` steps, then names only (no `.` or `..` after a name), as pnpm writes them.
 */
export function linkDestination(link) {
  if (!isSafeRelPath(link.path) || typeof link.target !== 'string' || !/^(\.\.\/)*[^/]/.test(link.target)) return null;
  const segs = link.target.split('/');
  const up = segs.findIndex((x) => x !== '..');
  const names = segs.slice(up);
  if (!names.every((x) => x && x !== '.' && x !== '..' && !/[\\\0:]/.test(x))) return null;
  const base = path.posix.dirname(link.path).split('/').filter((x) => x !== '.');
  if (up > base.length) return null;
  const to = [...base.slice(0, base.length - up), ...names].join('/');
  return isSafeRelPath(to) ? to : null;
}

const byPath = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) h.update(chunk.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

// ------------------------------------------------------------------ manifest

/** The tarball's file name: `<name>-<version>-<platform>-<arch>.tar.gz`, or `<name>-<version>.tar.gz` when platform-neutral (packs). */
export function artifactFileName({ name, version, platform, arch }) {
  return platform ? `${name}-${version}-${platform}-${arch}.tar.gz` : `${name}-${version}.tar.gz`;
}

/** The bytes written to `dodd-release.json` (inside the tarball and as its own asset). */
export const manifestJson = (m) => `${JSON.stringify(m, null, 2)}\n`;

/** Schema errors of a manifest (empty when valid). Unknown extra keys are allowed (readers ignore them). */
export function validateManifest(m) {
  const errors = [];
  const bad = (msg) => errors.push(msg);
  if (!m || typeof m !== 'object') return ['not an object'];
  if (m.schema !== RELEASE_SCHEMA) bad(`schema is not ${RELEASE_SCHEMA}`);
  if (!['core', 'pack'].includes(m.kind)) bad('kind is not core or pack');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(m.name || '')) bad('bad name');
  if (!/^[\w.-]+\/[\w.-]+$/.test(m.repo || '')) bad('bad repo');
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(m.version || '')) bad('bad version');
  if (m.tag !== `v${m.version}`) bad('tag is not v<version>');
  if (!/^[0-9a-f]{40}$/.test(m.commit || '')) bad('commit is not a full SHA-1');
  if (!Number.isInteger(m.sourceDateEpoch) || m.sourceDateEpoch < 0) bad('bad sourceDateEpoch');
  if ((m.platform === null) !== (m.arch === null)) bad('platform and arch must both be set or both null');
  else if (m.platform !== null && !(/^[a-z0-9]+$/.test(`${m.platform}`) && /^[a-z0-9]+$/.test(`${m.arch}`))) bad('bad platform or arch');
  if (m.kind === 'core' && (m.platform === null || !m.node)) bad('a core artifact needs platform, arch and node');
  if (m.node !== null && (typeof m.node?.version !== 'string' || typeof m.node?.abi !== 'string')) bad('node needs version and abi');
  if (m.buildId !== null && !/^[\w-]{1,64}$/.test(`${m.buildId}`)) bad('buildId must be a short id (letters, digits, _ or -) or null');
  if (m.artifact !== artifactFileName(m)) bad('artifact name does not match name, version, platform and arch');
  const files = Array.isArray(m.files) ? m.files : (bad('files is not a list'), []);
  const links = Array.isArray(m.links) ? m.links : (bad('links is not a list'), []);
  const sortedUnique = (list) => list.every((x, i) => i === 0 || byPath(list[i - 1], x) < 0);
  if (!sortedUnique(files)) bad('files are not sorted and unique');
  if (!sortedUnique(links)) bad('links are not sorted and unique');
  for (const f of files) {
    if (!isSafeRelPath(f.path) || ROOT_ONLY.has(f.path)) bad(`unsafe file path ${JSON.stringify(f.path)}`);
    else if (!MODES.has(f.mode) || !Number.isInteger(f.size) || f.size < 0 || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) bad(`bad file entry ${f.path}`);
  }
  const filePaths = new Set(files.map((f) => f.path));
  // A link may not sit inside another link, nor point at or through one: on POSIX a `..`
  // after a link segment follows the link's target, which the lexical check cannot see.
  const under = (p, l) => p === l.path || p.startsWith(`${l.path}/`);
  for (const l of links) {
    const dest = linkDestination(l);
    if (!dest || !['dir', 'file'].includes(l.type)) bad(`bad link ${JSON.stringify(l.path)}`);
    else if (files.some((f) => under(f.path, l))) bad(`link ${l.path} overlaps a file`);
    else if (links.some((o) => o !== l && (under(l.path, o) || under(dest, o)))) bad(`link ${l.path} is inside or points through another link`);
  }
  if (!Array.isArray(m.native) || m.native.some((p) => !filePaths.has(p))) bad('native lists a path that is not a file');
  if (!Array.isArray(m.pruned) || !m.pruned.every((p) => /^[a-z0-9-]+$/.test(p?.rule || '') && Array.isArray(p.paths) && p.paths.length && p.paths.every(isSafeRelPath))) bad('pruned must be a list of { rule, paths }');
  const bytes = files.reduce((n, f) => n + (f.size || 0), 0);
  if (m.totals?.files !== files.length || m.totals?.bytes !== bytes) bad('totals do not match files');
  return errors;
}

/** Create a manifest link under `root`: a junction for a folder on Windows, a relative symlink elsewhere. */
export function createLink(root, link) {
  const abs = path.join(root, ...link.path.split('/'));
  const dest = linkDestination(link);
  if (!dest) throw new Error(`link ${link.path} leaves the tree`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (process.platform === 'win32' && link.type === 'dir') fs.symlinkSync(path.join(root, ...dest.split('/')), abs, 'junction');
  else fs.symlinkSync(link.target, abs, link.type);
}

// ------------------------------------------------------------------ tar

/** readTar's default limits: one entry, and all entries together. */
export const TAR_LIMITS = Object.freeze({ maxEntryBytes: 2 ** 30, maxTotalBytes: 4 * 2 ** 30 });

const isZero = (b) => b.every((x) => x === 0);

// PAX records are `<length> <key>=<value>\n`, the length in decimal bytes counting itself.
function parsePax(buf, at) {
  const out = {};
  let off = 0;
  while (off < buf.length) {
    const sp = buf.indexOf(0x20, off);
    const digits = sp === -1 ? '' : buf.subarray(off, sp).toString('latin1');
    const len = Number(digits);
    if (!/^[1-9][0-9]{0,9}$/.test(digits) || len <= sp - off + 2 || off + len > buf.length || buf[off + len - 1] !== 0x0a) {
      throw new Error(`bad PAX record at byte ${at + off}`);
    }
    const kv = buf.subarray(sp + 1, off + len - 1).toString('utf8');
    const eq = kv.indexOf('=');
    if (eq < 1) throw new Error(`bad PAX record at byte ${at + off}`);
    out[kv.slice(0, eq)] = kv.slice(eq + 1);
    off += len;
  }
  return out;
}

/**
 * The entries of an uncompressed tar (ustar or PAX, as `git archive` and writeTarGz
 * write): [{ path, type: file|dir|symlink|<flag>, mode, mtime, uid, gid, uname, size, data, linkname }].
 * Strict, because downloaded archives go through it: every number must be octal, an
 * entry must fit in the buffer and under the limits, and the archive must end with
 * the two zero blocks. Anything else throws. Check the tarball's SHA-256 first.
 */
export function readTar(buf, { maxEntryBytes = TAR_LIMITS.maxEntryBytes, maxTotalBytes = TAR_LIMITS.maxTotalBytes } = {}) {
  const out = [];
  let off = 0;
  let pax = null;
  let total = 0;
  const fail = (msg) => {
    throw new Error(`${msg} at byte ${off}`);
  };
  for (;;) {
    if (off + 512 > buf.length) fail('the archive ends without its end-of-archive marker');
    const h = buf.subarray(off, off + 512);
    if (isZero(h)) {
      if (off + 1024 > buf.length || !isZero(buf.subarray(off + 512, off + 1024))) fail('incomplete end-of-archive marker');
      if (pax) fail('a PAX header without an entry');
      return out;
    }
    const str = (a, n) => {
      const f = h.subarray(a, a + n);
      const z = f.indexOf(0);
      return f.subarray(0, z === -1 ? n : z).toString('utf8');
    };
    const oct = (a, n, what, required = false) => {
      const t = str(a, n).trim();
      if (!t && !required) return 0;
      if (!/^[0-7]+$/.test(t)) fail(`the ${what} field is not an octal number`);
      return parseInt(t, 8);
    };
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== oct(148, 8, 'checksum', true)) fail('bad header checksum');
    const size = oct(124, 12, 'size', true);
    if (size > maxEntryBytes) fail(`an entry of ${size} bytes is over the ${maxEntryBytes}-byte limit`);
    total += size;
    if (total > maxTotalBytes) fail(`the archive is over the ${maxTotalBytes}-byte limit`);
    const end = off + 512 + Math.ceil(size / 512) * 512;
    if (end > buf.length) fail(`truncated entry: ${size} bytes declared`);
    const flag = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const data = buf.subarray(off + 512, off + 512 + size);
    const at = off;
    const entry = { mode: oct(100, 8, 'mode'), mtime: oct(136, 12, 'mtime'), uid: oct(108, 8, 'uid'), gid: oct(116, 8, 'gid') };
    off = end;
    if (flag === 'x') {
      if (pax) fail('two PAX headers in a row');
      pax = parsePax(data, at + 512);
      // The ustar size field says where the entry ends; a PAX size could make another tool disagree.
      if ('size' in pax) fail('a PAX size record is not supported');
      continue;
    }
    if (flag === 'g') continue;
    const prefix = str(257, 6) === 'ustar' ? str(345, 155) : '';
    const name = pax?.path ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    const type = { 0: 'file', 5: 'dir', 2: 'symlink' }[flag] || flag;
    out.push({ path: name.replace(/\/$/, ''), type, ...entry, uname: str(265, 32), size, data, linkname: pax?.linkpath ?? str(157, 100) });
    pax = null;
  }
}

/**
 * Write tar entries (files and folders only) into `root`, which must be new or empty:
 * nothing already there (a link above all) can redirect a write. Every entry is checked
 * before anything is written: a path must be safe, not the installer's receipt, and
 * unique, also when compared without case (Windows and macOS fold case). Modes off
 * Windows are 0755 for an executable entry, else 0644. Extract first, then create the
 * manifest's links with createLink.
 */
export function writeEntries(root, entries) {
  if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`${root} is not empty: extract only into a new folder`);
  const seen = new Map();
  const claim = (p, type) => {
    const key = p.normalize('NFC').toLowerCase();
    const prev = seen.get(key);
    if (!prev) seen.set(key, { p, type });
    else if (prev.p !== p) throw new Error(`archive paths differ only in case: ${prev.p} and ${p}`);
    else if (type === 'file' || prev.type === 'file') throw new Error(`duplicate archive entry: ${p}`);
  };
  for (const e of entries) {
    if (!isSafeRelPath(e.path)) throw new Error(`unsafe path in archive: ${JSON.stringify(e.path)}`);
    if (e.path.toLowerCase() === RECEIPT_FILE.toLowerCase()) throw new Error(`the archive carries ${RECEIPT_FILE}, which only the installer writes`);
    if (e.type !== 'dir' && e.type !== 'file') throw new Error(`${e.path}: ${e.type} entries are not supported`);
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++) claim(parts.slice(0, i).join('/'), 'dir');
    claim(e.path, e.type);
  }
  for (const e of entries) {
    const abs = path.join(root, ...e.path.split('/'));
    if (e.type === 'dir') fs.mkdirSync(abs, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, e.data, { flag: 'wx' });
      if (process.platform !== 'win32') fs.chmodSync(abs, e.mode & 0o111 ? 0o755 : 0o644);
    }
  }
}
