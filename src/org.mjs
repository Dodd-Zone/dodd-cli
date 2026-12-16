// Where a Dodd org lives, the record of installs in ~/.dodd/installs.json, and the
// checks a core must pass before `dodd` runs it.
//
// An org folder holds the core (`<org>/dodd-core`, a link into `<org>/versions/`, or a
// git checkout), the packs and usually the workspace (`<org>/dodd`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock } from './lock.mjs';
import { CORE_NAME, RECEIPT_FILE } from './verify/release-artifact.mjs';

/** Owner decision Q4: the org folder `setup` uses when `--org` is not given. */
export const DEFAULT_ORG_NAME = 'dodd';
export const INSTALLS_SCHEMA = 'dodd.installs/1';
export const INSTALLS_LOCK_STALE_MS = 35 * 60 * 1000;
export const CORE_ENTRY = [CORE_NAME, 'ops', 'scripts', 'dodd.mjs'];

export const defaultOrg = (home = os.homedir()) => path.join(home, DEFAULT_ORG_NAME);
export const installsFile = (home = os.homedir()) => path.join(home, '.dodd', 'installs.json');
export const coreEntry = (org) => path.join(org, ...CORE_ENTRY);

export class OrgError extends Error {}

/** Compare paths as the file system does: without case on Windows. */
export const pathKey = (p) => {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/** pathKey of the real path (links, 8.3 names and subst resolved), or of the path itself when it does not exist. */
export const realKey = (p) => {
  try {
    return pathKey(fs.realpathSync.native(p));
  } catch {
    return pathKey(p);
  }
};

const exists = (p) => !!fs.lstatSync(p, { throwIfNoEntry: false });

/**
 * What a folder is: `missing`, `empty`, `org` (it has a core or a versions folder, also
 * one left by a setup that failed) or `other` (anything else: setup asks before it
 * writes there). A file is `other`.
 */
export function classifyOrg(dir) {
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (!st.isDirectory()) return 'other';
  if (exists(path.join(dir, CORE_NAME)) || fs.statSync(path.join(dir, 'versions'), { throwIfNoEntry: false })?.isDirectory()) return 'org';
  return fs.readdirSync(dir).length ? 'other' : 'empty';
}

/** Read a JSON file the CLI owns: null when missing; an OrgError when it cannot be read or parsed (never overwritten). */
export function readOwnedJson(file, what) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new OrgError(`cannot read ${what} (${file}): ${e.code || e.message}.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new OrgError(`${what} (${file}) is not valid JSON; fix or move it, then run again.`);
  }
}

/** ~/.dodd/installs.json; an empty record when missing; an OrgError when unreadable or of another schema. */
export function readInstalls(home) {
  const file = installsFile(home);
  const j = readOwnedJson(file, '~/.dodd/installs.json');
  if (j === null) return { schema: INSTALLS_SCHEMA, default: null, installs: [] };
  if (j?.schema !== INSTALLS_SCHEMA || !Array.isArray(j.installs)) throw new OrgError(`${file} is not a ${INSTALLS_SCHEMA} record; fix or move it, then run again.`);
  return j;
}

const isEntry = (i) => !!i && typeof i === 'object' && !Array.isArray(i) && typeof i.org === 'string';

/** Record an org (it becomes the default), under `${file}.lock` (the core's setup takes the same lock), written atomically. */
export function recordInstall(home, { org, version, kind }, now = new Date()) {
  const file = installsFile(home);
  // Held for moments, so a lock older than the core's rule (35 minutes) is stale.
  const release = acquireLock(`${file}.lock`, '~/.dodd/installs.json', { staleMs: INSTALLS_LOCK_STALE_MS });
  try {
    const rec = readInstalls(home);
    // Entries the core's setup wrote keep their other fields (workspace, ...); entries that
    // are not objects are left as they are.
    const same = (i) => isEntry(i) && pathKey(i.org) === pathKey(org);
    const olds = rec.installs.filter(same); // spellings of the same org (case, trailing separator)
    rec.installs = rec.installs.filter((i) => !same(i));
    rec.installs.push({ ...Object.assign({}, ...olds), org, kind, version, at: now.toISOString() });
    rec.default = org;
    writeAtomic(file, `${JSON.stringify(rec, null, 2)}\n`);
    return rec;
  } finally {
    release();
  }
}

export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * The org a forwarded command runs against: `--org`; else the recorded org (in
 * ~/.dodd/installs.json) that holds the current folder; else the recorded default.
 * A folder that merely contains `dodd-core/` is never picked up on its own: anyone can
 * create one above your working folder. Returns { org, source } or null.
 */
export function resolveOrg({ explicit = null, cwd = process.cwd(), home = os.homedir() } = {}) {
  if (explicit) return { org: path.resolve(explicit), source: '--org' };
  const rec = readInstalls(home);
  const recorded = rec.installs.filter(isEntry).map((i) => i.org).filter((o) => path.isAbsolute(o));
  // Real paths on both sides: an 8.3 short name, a junction or a subst drive must not
  // make a folder inside org A look like it is inside org B.
  const here = realKey(cwd);
  const holding = recorded.filter((o) => { const k = realKey(o); return here === k || here.startsWith(k.endsWith(path.sep) ? k : k + path.sep); })
    .sort((a, b) => b.length - a.length);
  if (holding.length) return { org: path.resolve(holding[0]), source: 'cwd' };
  if (typeof rec.default === 'string' && path.isAbsolute(rec.default)) return { org: path.resolve(rec.default), source: 'installs.json' };
  return null;
}

/** A workspace folder: it has the config file the core looks for (dodd.config.yaml, or the old jarvis.config.yaml). */
export const isWorkspace = (dir) => ['dodd.config.yaml', 'jarvis.config.yaml'].some((f) => fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.isFile());

/**
 * The workspace a command forwarded to an org's core works on, as the core would pick
 * it inside that org, or null:
 *   1. the current folder, when it is a workspace inside the org (the staging workspace
 *      <org>/dev/dodd, or a second one such as <org>/team);
 *   2. the workspace installs.json records for the org (the core's setup writes it), when
 *      it is a workspace directly inside the org;
 *   3. <org>/dodd, when it is a workspace.
 * Folders are compared on real paths.
 */
export function orgWorkspace(org, { home = os.homedir(), cwd = process.cwd() } = {}) {
  const orgKey = realKey(org);
  const inside = (p) => {
    const k = realKey(p);
    return k !== orgKey && k.startsWith(orgKey.endsWith(path.sep) ? orgKey : orgKey + path.sep);
  };
  if (cwd && isWorkspace(cwd) && inside(cwd)) return path.resolve(cwd);
  let recorded = null;
  try {
    recorded = readInstalls(home).installs.find((i) => isEntry(i) && realKey(i.org) === orgKey)?.workspace ?? null;
  } catch { /* an unreadable record: use the default place */ }
  if (typeof recorded === 'string' && path.isAbsolute(recorded) && isWorkspace(recorded) && realKey(path.dirname(recorded)) === orgKey) return path.resolve(recorded);
  const def = path.join(org, 'dodd');
  return isWorkspace(def) ? def : null;
}

/**
 * Check the core of an org before running it. An artifact install (`dodd-core` is a
 * link) must point at versions/dodd-core@<v> of this org, state.json must name <v> as
 * current, and the folder must hold its install receipt for <v>. A real folder (a git
 * install) runs only when the user named the org with --org. Returns the entry point.
 */
export function checkCore(org, { explicit }) {
  const link = path.join(org, CORE_NAME);
  const st = fs.lstatSync(link, { throwIfNoEntry: false });
  const entry = coreEntry(org);
  if (!st) throw new OrgError(`${org} has no Dodd core (${link} is missing). Run \`dodd setup --org ${JSON.stringify(org)}\`.`);
  if (!st.isSymbolicLink()) {
    if (!explicit) throw new OrgError(`${link} is a git checkout, not an installed release; run it with --org ${JSON.stringify(org)} if you trust it.`);
    if (!fs.existsSync(entry)) throw new OrgError(`${entry} is missing.`);
    return entry;
  }
  let target;
  let versions;
  try {
    target = fs.realpathSync.native(link);
    versions = fs.realpathSync.native(path.join(org, 'versions'));
  } catch {
    throw new OrgError(`${link} points nowhere; run \`dodd setup --org ${JSON.stringify(org)}\` again.`);
  }
  const m = /^dodd-core@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(path.basename(target));
  if (!m || pathKey(path.dirname(target)) !== pathKey(versions)) throw new OrgError(`${link} does not point into ${path.join(org, 'versions')}; refusing to run it.`);
  const version = m[1];
  const state = readOwnedJson(path.join(versions, 'state.json'), 'the versions state');
  const repo = state?.repos?.[CORE_NAME];
  if (repo?.current !== version) throw new OrgError(`${path.join(versions, 'state.json')} does not name ${version} as the current core; refusing to run it.`);
  if (repo.kind === 'artifact') {
    const receipt = readOwnedJson(path.join(target, RECEIPT_FILE), 'the install receipt');
    if (receipt?.version !== version) throw new OrgError(`${target} has no install receipt for ${version} (an unfinished install?); run \`dodd setup --org ${JSON.stringify(org)}\` again.`);
  }
  if (!fs.existsSync(entry)) throw new OrgError(`${entry} is missing.`);
  return entry;
}
