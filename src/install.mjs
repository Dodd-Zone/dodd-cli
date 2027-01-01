// Install a verified core artifact into the versions layout of an org:
//
//   <org>/dodd-core               -> link to versions/dodd-core@X.Y.Z (junction on Windows)
//   <org>/versions/state.json     repos["dodd-core"]: { kind: "artifact", link, store: null, current, previous }
//   <org>/versions/cache/         the downloaded tarball, its manifest, SHA256SUMS, receipt.json
//   <org>/versions/dodd-core@X.Y.Z/
//     dodd-release.json           the release manifest
//     .dodd-release-receipt.json  what was verified, and how
//
// One run at a time per org (versions/.install.lock). The release is extracted into a
// temporary sibling, given its links, hashed against the manifest and given its receipt
// there; the rename into place is the commit. A release folder without a receipt was
// not made by this installer and is never used or removed.
import fs from 'node:fs';
import path from 'node:path';
import { CORE_NAME, CORE_REPO, MANIFEST_FILE, RECEIPT_FILE, linkDestination, sha256File, writeEntries } from './verify/release-artifact.mjs';
import { FetchError, fetchRelease, listReleases } from './verify/fetch.mjs';
import { acquireLock, pidAlive } from './lock.mjs';
import { retrying } from './locks.mjs';
import { blockingUpdate } from './update-journal.mjs';
import { pathKey, readOwnedJson, writeAtomic } from './org.mjs';

export const VERSIONS = 'versions';
export const RECEIPT_SCHEMA = 'dodd.install-receipt/1';
const win = process.platform === 'win32';

export class InstallError extends Error {
  /** `code`: exists, unfinished, not-a-link, verify, state, txn-pending. */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Files of the manifest that are missing on disk or hash differently (at most `max`). */
export function checkFiles(dir, manifest, max = 5) {
  const bad = [];
  for (const f of manifest.files) {
    const abs = path.join(dir, ...f.path.split('/'));
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== f.size || sha256File(abs) !== f.sha256) bad.push(f.path);
    if (bad.length >= max) break;
  }
  return bad;
}

/** Links of the manifest that do not resolve to `<dir>/<destination>` (at most `max`). */
export function checkLinks(dir, manifest, max = 5) {
  const bad = [];
  const real = (p) => {
    try {
      return pathKey(fs.realpathSync.native(p));
    } catch {
      return null;
    }
  };
  for (const l of manifest.links) {
    const want = real(path.join(dir, ...linkDestination(l).split('/')));
    if (!want || real(path.join(dir, ...l.path.split('/'))) !== want) bad.push(l.path);
    if (bad.length >= max) break;
  }
  return bad;
}

/**
 * Create a manifest link inside `tmp` so that it is right once `tmp` is renamed to
 * `final`: a relative symlink, or on Windows a junction (absolute) aimed at `final`.
 */
function createLinkFor(tmp, final, link) {
  const dest = linkDestination(link);
  if (!dest) throw new InstallError('verify', `link ${link.path} leaves the release folder.`);
  const abs = path.join(tmp, ...link.path.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (win && link.type === 'dir') fs.symlinkSync(path.join(final, ...dest.split('/')), abs, 'junction');
  else fs.symlinkSync(link.target, abs, link.type);
}

/** Refuse a `<org>/dodd-core` that is a real folder (a git install). */
function checkCoreLink(link) {
  const st = fs.lstatSync(link, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) throw new InstallError('not-a-link', `${link} is a real folder (a git install?), not a link: leaving it alone.`);
}

/** Point `<org>/dodd-core` at `target`: the new link is made before the old one goes (atomic off Windows). */
function linkCore(link, target) {
  checkCoreLink(link);
  if (!win) {
    const tmp = `${link}.new-${process.pid}`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(target, tmp, 'dir');
    fs.renameSync(tmp, link);
    return;
  }
  // A junction cannot be renamed over another: about a millisecond without a link.
  if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
  fs.symlinkSync(target, link, 'junction');
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split(/[.-]/).slice(0, 3).map(Number));
  return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0;
};

/**
 * fetchRelease, except when the latest release has no build for this system: a release gets its files
 * some minutes after it is published, and may never get one for a Mac. Then the newest release before it
 * that has one. Never one above it (a bad release is withdrawn by moving "Latest" back
 * and marking it as a pre-release, so that it isn't found here after the next one) and never
 * one below the core that is installed. With a tag or a folder, and after any other error, it stops.
 */
async function fetchLatest(opts, installed, log) {
  try {
    return await fetchRelease(opts);
  } catch (e) {
    const latest = ['no-asset', 'sums'].includes(e.code) && !opts.tag && !opts.from
      && /^release v(\d+\.\d+\.\d+) of \S+ has no |^asset dodd-core-(\d+\.\d+\.\d+)-/.exec(e.message); // 'sums': SHA256SUMS is uploaded last
    if (!latest) throw e;
    const version = latest[1] ?? latest[2];
    // checkOnMain 0: fetchRelease checks the one that is taken.
    const list = await listReleases({ ...opts, current: version, checkOnMain: 0 }).catch((failed) => {
      // Not "there is none": GitHub didn't say, and the next run may find one.
      throw new FetchError(failed.code, `${e.message} Looking for an older release that has one failed: ${failed.message}`);
    });
    const before = list.releases[0]?.version;
    if (!before || (installed && newer(installed, before))) throw e;
    log(`v${version} has no build for ${opts.platform ?? process.platform}-${opts.arch ?? process.arch} (a new release gets its files some minutes later). Taking v${before}, the newest one that has it.`);
    return fetchRelease({ ...opts, tag: `v${before}` });
  }
}

/**
 * Fetch, verify and install the core release into `org`. Options: org, tag, from,
 * and anything fetchRelease takes (api, web, token, attest, policy, platform, arch).
 * `hooks` (afterExtract, afterRename) let tests break the tree between the checks.
 * Returns { dir, version, reused, receipt }. Throws InstallError, FetchError or LockError.
 */
export async function installCore(options) {
  const { org, workspace = path.join(org, 'dodd') } = options;
  checkCoreLink(path.join(org, CORE_NAME)); // never create versions/ in a git install
  return withInstallLock(org, workspace, (install) => install(options));
}

/** Admit both fresh installs and setup reruns under the same lock as core recovery. */
export async function withInstallLock(org, workspace, run) {
  const versions = path.join(org, VERSIONS);
  const release = acquireLock(path.join(versions, '.install.lock'), `the org ${org}`);
  try {
    const pending = blockingUpdate(workspace, versions);
    if (pending) {
      const { id, state, workspace: ws } = pending;
      // A Windows crash can leave the junction missing. Derive the old release path
      // from its validated version, never from an arbitrary path in a journal.
      const version = pending.from?.repos.find((r) => r.role === 'core')?.version;
      const link = path.join(org, CORE_NAME);
      const core = !fs.existsSync(link) && version ? path.join(versions, `${CORE_NAME}@${version}`) : link;
      const script = path.join(core, 'ops', 'scripts', 'upgrade.mjs');
      const next = state === 'invalid' ? `Check the journal (${pending.code}) before retrying.` : 'Repeat with --yes to recover.';
      const fallback = fs.existsSync(script) ? '' : ' If the link is missing, use recover.cmd or recover.sh in the transaction folder.';
      throw new InstallError('txn-pending', `Update ${id} is ${state}. Before setup, preview recovery with node "${script}" --recover --ws "${ws}". ${next}${fallback}`);
    }
    return await run(install);
  } finally {
    release();
  }

  async function install({ log = () => {}, installedBy = null, now = () => new Date(), hooks = {}, ...fetchOpts }) {
    const link = path.join(org, CORE_NAME);
    checkCoreLink(link);
    const stateFile = path.join(versions, 'state.json');
    const readState = () => {
      let s;
      try {
        s = readOwnedJson(stateFile, 'the versions state');
      } catch (e) {
        throw new InstallError('state', e.message);
      }
      const plain = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
      if (s !== null && (!plain(s) || (s.schema !== undefined && s.schema !== 1) || (s.repos !== undefined && !plain(s.repos))
        || (s.repos?.[CORE_NAME] !== undefined && !plain(s.repos[CORE_NAME])))) {
        throw new InstallError('state', `${stateFile} is not a versions state this installer knows (schema 1); fix or move it, then run again.`);
      }
      return s ?? { repos: {} };
    };
    const installed = readState().repos?.[CORE_NAME]?.current; // refuses early, before downloading anything
    log(fetchOpts.from ? `Reading the release from ${fetchOpts.from}` : `Looking up ${fetchOpts.tag ?? 'the latest release'} of ${CORE_REPO}`);
    const got = await fetchLatest({ ...fetchOpts, repo: CORE_REPO, name: CORE_NAME, cacheDir: path.join(versions, 'cache'), now }, installed, log);
    const { version } = got.receipt;
    log(`Verified ${got.receipt.assets.tarball.name}: SHA-256 ok, on main: ${got.receipt.onMain}, attestation: ${got.receipt.attestation.result}${got.receipt.attestation.reason ? ` (${got.receipt.attestation.reason})` : ''}`);
    const dir = path.join(versions, `${CORE_NAME}@${version}`);
    const receiptFile = (d) => path.join(d, RECEIPT_FILE);
    let reused = false;
    let receipt;

    if (fs.existsSync(dir)) {
      const old = readOwnedJson(receiptFile(dir), 'the install receipt');
      if (!old) throw new InstallError('unfinished', `${dir} exists without an install receipt, so this installer did not finish it; remove it and run setup again.`);
      if (old.assets?.tarball?.sha256 !== got.receipt.assets.tarball.sha256) throw new InstallError('exists', `${dir} holds another build of ${version}; leaving it alone.`);
      const bad = [...checkFiles(dir, got.manifest), ...checkLinks(dir, got.manifest)];
      if (bad.length) throw new InstallError('verify', `${dir} no longer matches its manifest (${bad[0]}); remove it and run setup again.`);
      reused = true;
      receipt = old;
      log(`Using the installed ${path.basename(dir)}`);
    } else {
      // Leftovers of interrupted runs (`.<name>@<version>.extract-<pid>`) whose process is gone.
      const prefix = `.${CORE_NAME}@${version}.extract-`;
      for (const n of fs.readdirSync(versions)) {
        const pid = Number(n.slice(prefix.length));
        if (n.startsWith(prefix) && Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) fs.rmSync(path.join(versions, n), { recursive: true, force: true });
      }
      const tmp = path.join(versions, `${prefix}${process.pid}`);
      fs.rmSync(tmp, { recursive: true, force: true });
      try {
        log(`Extracting ${got.entries.length} files`);
        writeEntries(tmp, got.entries);
        for (const l of got.manifest.links) createLinkFor(tmp, dir, l);
        hooks.afterExtract?.(tmp); // tests only: change the extracted tree
        const bad = checkFiles(tmp, got.manifest);
        if (bad.length) throw new InstallError('verify', `the extracted ${path.basename(dir)} does not match its manifest (${bad[0]}).`);
        if (sha256File(path.join(tmp, MANIFEST_FILE)) !== got.receipt.assets.manifest.sha256) throw new InstallError('verify', `${MANIFEST_FILE} changed during the install.`);
        receipt = {
          ...got.receipt, schema: RECEIPT_SCHEMA, fetchReceipt: got.receipt.schema, kind: 'artifact', installedBy,
          manifestSha256: got.receipt.assets.manifest.sha256, repaired: {}, installedAt: now().toISOString(),
        };
        writeAtomic(receiptFile(tmp), `${JSON.stringify(receipt, null, 2)}\n`);
        // The commit point. On Windows a virus scanner may still hold one of the files just written: wait up to 4.6 s.
        retrying(() => fs.renameSync(tmp, dir), { retries: 13 });
      } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw e;
      }
      hooks.afterRename?.(dir); // tests only
      const badLinks = checkLinks(dir, got.manifest);
      if (badLinks.length) {
        fs.rmSync(dir, { recursive: true, force: true }); // ours, made a moment ago
        throw new InstallError('verify', `link ${badLinks[0]} does not resolve inside ${path.basename(dir)}.`);
      }
    }

    const state = readState();
    const prev = state.repos?.[CORE_NAME];
    // Fields the core's versions.mjs keeps (history, legacy, ...) stay.
    state.repos = { ...state.repos, [CORE_NAME]: {
      ...prev, kind: 'artifact', link, store: null, current: version,
      previous: prev && prev.current !== version ? prev.current : prev?.previous ?? null,
    } };
    writeAtomic(stateFile, `${JSON.stringify({ ...state, schema: 1, updated: now().toISOString() }, null, 2)}\n`);
    linkCore(link, dir);
    log(`${link} -> ${path.relative(org, dir)}`);
    return { dir, version, reused, receipt };
  }
}
