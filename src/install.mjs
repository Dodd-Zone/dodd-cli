// Install a verified core artifact into the versions layout of an org:
//
//   <org>/dodd-core               -> link to versions/dodd-core@X.Y.Z (junction on Windows)
//   <org>/versions/state.json     repos["dodd-core"]: { kind: "artifact", link, store: null, current, previous }
//   <org>/versions/cache/         the downloaded tarball, its manifest, SHA256SUMS, receipt.json
//   <org>/versions/dodd-core@X.Y.Z/
//     dodd-release.json           the release manifest
//     .dodd-release-receipt.json  what was verified, and how (written last)
//
// The release folder is extracted into a temporary sibling, renamed into place, given
// its links, re-hashed against the manifest, and only then gets its receipt. A folder
// without a receipt is an unfinished install and is never used.
import fs from 'node:fs';
import path from 'node:path';
import { CORE_NAME, CORE_REPO, MANIFEST_FILE, RECEIPT_FILE, createLink, sha256File, writeEntries } from './verify/artifact.mjs';
import { fetchRelease } from './verify/fetch.mjs';
import { writeAtomic } from './org.mjs';

export const VERSIONS = 'versions';
export const RECEIPT_SCHEMA = 'dodd.install-receipt/1';

export class InstallError extends Error {
  /** `code`: exists, unfinished, not-a-link, verify, or a FetchError code. */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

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

/** Refuse a `<org>/dodd-core` that is a real folder (a git install); returns whether a link is there. */
function checkCoreLink(link) {
  const st = fs.lstatSync(link, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) throw new InstallError('not-a-link', `${link} is a real folder (a git install?), not a link: leaving it alone.`);
  return !!st;
}

/** Point `<org>/dodd-core` at the release folder. */
function linkCore(link, target) {
  if (checkCoreLink(link)) fs.unlinkSync(link);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Fetch, verify and install the core release into `org`. Options: org, tag, from,
 * and anything fetchRelease takes (api, web, token, attest, policy, platform, arch).
 * Returns { dir, version, reused, receipt }. Throws InstallError or FetchError.
 */
export async function installCore({ org, log = () => {}, installedBy = null, now = () => new Date(), ...fetchOpts }) {
  const versions = path.join(org, VERSIONS);
  checkCoreLink(path.join(org, CORE_NAME));
  log(fetchOpts.from ? `Reading the release from ${fetchOpts.from}` : `Looking up ${fetchOpts.tag ?? 'the latest release'} of ${CORE_REPO}`);
  const got = await fetchRelease({ ...fetchOpts, repo: CORE_REPO, name: CORE_NAME, cacheDir: path.join(versions, 'cache'), now });
  const { version } = got.receipt;
  log(`Verified ${got.receipt.assets.tarball.name}: SHA-256 ok, on main: ${got.receipt.onMain}, attestation: ${got.receipt.attestation.result}`);
  const dir = path.join(versions, `${CORE_NAME}@${version}`);
  let reused = false;
  const receiptFile = path.join(dir, RECEIPT_FILE);

  if (fs.existsSync(dir)) {
    const old = readJson(receiptFile);
    if (!old) throw new InstallError('unfinished', `${dir} exists without a receipt (an unfinished install?). Remove it and run setup again.`);
    if (old.assets?.tarball?.sha256 !== got.receipt.assets.tarball.sha256) throw new InstallError('exists', `${dir} holds another build of ${version}; leaving it alone.`);
    const bad = checkFiles(dir, got.manifest);
    if (bad.length) throw new InstallError('verify', `${dir} no longer matches its manifest (${bad[0]}). Remove it and run setup again.`);
    reused = true;
    log(`Using the installed ${path.basename(dir)}`);
  } else {
    // Our own leftovers from an interrupted run: `.<name>@<version>.extract-<pid>`.
    const prefix = `.${CORE_NAME}@${version}.extract-`;
    for (const n of fs.readdirSync(versions)) if (n.startsWith(prefix)) fs.rmSync(path.join(versions, n), { recursive: true, force: true });
    const tmp = path.join(versions, `${prefix}${process.pid}`);
    log(`Extracting ${got.entries.length} files`);
    writeEntries(tmp, got.entries);
    fs.renameSync(tmp, dir);
    // Links after the rename: a Windows junction stores its absolute target.
    for (const l of got.manifest.links) createLink(dir, l);
    const bad = checkFiles(dir, got.manifest);
    if (bad.length) throw new InstallError('verify', `the extracted ${path.basename(dir)} does not match its manifest (${bad[0]}).`);
    if (sha256File(path.join(dir, MANIFEST_FILE)) !== got.receipt.assets.manifest.sha256) throw new InstallError('verify', `${MANIFEST_FILE} changed during the install.`);
  }
  const receipt = reused ? readJson(receiptFile) : {
    ...got.receipt, schema: RECEIPT_SCHEMA, fetchReceipt: got.receipt.schema, kind: 'artifact', installedBy,
    manifestSha256: got.receipt.assets.manifest.sha256, repaired: {}, installedAt: now().toISOString(),
  };
  if (!reused) writeAtomic(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);

  const stateFile = path.join(versions, 'state.json');
  const state = readJson(stateFile) ?? { repos: {} };
  const link = path.join(org, CORE_NAME);
  const prev = state.repos?.[CORE_NAME];
  state.repos = { ...state.repos, [CORE_NAME]: {
    kind: 'artifact', link, store: null, current: version,
    previous: prev && prev.current !== version ? prev.current : prev?.previous ?? null,
  } };
  writeAtomic(stateFile, `${JSON.stringify({ ...state, schema: 1, updated: now().toISOString() }, null, 2)}\n`);
  linkCore(link, dir);
  log(`${link} -> ${path.relative(org, dir)}`);
  return { dir, version, reused, receipt };
}
