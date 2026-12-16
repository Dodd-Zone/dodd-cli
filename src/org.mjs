// Where a Dodd org lives, and the record of installs in ~/.dodd/installs.json.
//
// An org folder holds the core (`<org>/dodd-core`, a link into `<org>/versions/`, or a
// git checkout), the packs and usually the workspace (`<org>/dodd`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Owner decision Q4: the org folder `setup` uses when `--org` is not given. */
export const DEFAULT_ORG_NAME = 'dodd';
export const INSTALLS_SCHEMA = 'dodd.installs/1';
export const CORE_ENTRY = ['dodd-core', 'ops', 'scripts', 'dodd.mjs'];

export const defaultOrg = (home = os.homedir()) => path.join(home, DEFAULT_ORG_NAME);
export const installsFile = (home = os.homedir()) => path.join(home, '.dodd', 'installs.json');
export const coreEntry = (org) => path.join(org, ...CORE_ENTRY);

const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * What a folder is: `missing`, `empty`, `org` (it has a core or a versions layout) or
 * `other` (anything else: setup asks before it writes there). A file is `other`.
 */
export function classifyOrg(dir) {
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    return 'missing';
  }
  if (!st.isDirectory()) return 'other';
  if (exists(path.join(dir, 'dodd-core')) || exists(path.join(dir, 'versions', 'state.json'))) return 'org';
  return fs.readdirSync(dir).length ? 'other' : 'empty';
}

/** The nearest folder at or above `dir` whose core entry point exists, else null. */
export function findOrgUp(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(coreEntry(d))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/** ~/.dodd/installs.json, or an empty record when it is missing or unreadable. */
export function readInstalls(home) {
  try {
    const j = JSON.parse(fs.readFileSync(installsFile(home), 'utf8'));
    if (j?.schema === INSTALLS_SCHEMA && Array.isArray(j.installs)) return j;
  } catch { /* missing or unreadable: start a new record */ }
  return { schema: INSTALLS_SCHEMA, default: null, installs: [] };
}

/** Record an org (it becomes the default) and write the file atomically. */
export function recordInstall(home, { org, version, kind }, now = new Date()) {
  const rec = readInstalls(home);
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  rec.installs = rec.installs.filter((i) => key(i.org ?? '') !== key(org));
  rec.installs.push({ org, kind, version, at: now.toISOString() });
  rec.default = org;
  writeAtomic(installsFile(home), `${JSON.stringify(rec, null, 2)}\n`);
  return rec;
}

export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * The org a forwarded command runs against: `--org`, else the folder the command runs in
 * (or one above it), else the default in ~/.dodd/installs.json. { org, source } or null.
 */
export function resolveOrg({ explicit = null, cwd = process.cwd(), home = os.homedir() } = {}) {
  if (explicit) return { org: path.resolve(explicit), source: '--org' };
  const up = findOrgUp(cwd);
  if (up) return { org: up, source: 'cwd' };
  const def = readInstalls(home).default;
  if (def && fs.existsSync(coreEntry(def))) return { org: def, source: 'installs.json' };
  return null;
}
