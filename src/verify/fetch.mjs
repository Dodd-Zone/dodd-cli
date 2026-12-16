// A copy of the core's ops/scripts/lib/release-fetch.mjs (Dodd-Zone/dodd, PR 4): fetch
// and verify a release artifact. test/sync-core.test.mjs runs both copies against the
// same local fixture server, and checks that the code after the imports is the core's
// byte for byte. Change the core first, then copy the change here.
//
// For now this copy runs ahead of the core: it already has the fixes the core's PR 4
// review asked for (compare against refs/heads/main, a lock on the download folder, no
// receipt or rejected file left after a failed run, stricter gh classification, gh
// found on PATH only). When
// the core's fixed file lands, copy it here verbatim; the sync test fails until then.
//
// It finds a release of a Dodd-Zone repository through the GitHub Releases API (or in
// a local folder, `--from`), picks this platform's tarball, downloads it with resume
// into <org>/versions/cache/, and checks it before anything reads it:
//
//   1. the tag names a commit, and that commit is on the repo's main (compare API);
//   2. the manifest asset and the tarball hash to their SHA256SUMS lines (and to
//      the digests the Releases API reports, when it has them);
//   3. the manifest is valid and names this repo, version, tag, commit and platform;
//   4. `gh attestation verify`, when gh is installed and signed in (ATTESTATION_POLICY);
//   5. only then is the tarball gunzipped (bounded by the manifest's size) and read:
//      its dodd-release.json must equal the manifest asset byte for byte and its
//      files must be exactly the manifest's.
//
// It writes a receipt of what was checked beside the cached files. It extracts and
// runs nothing: src/install.mjs does that.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { CORE_REPO, MANIFEST_FILE, artifactFileName, readTar, sha256File, validateManifest } from './artifact.mjs';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';
/** Only releases of this owner's repositories are fetched (TRUSTED_SOURCES' `dodd-zone` owner). */
export const TRUSTED_OWNER = CORE_REPO.split('/')[0];
export const MAIN_BRANCH = 'main';
/** The compare API's base: fully qualified, so a tag or another ref named `main` cannot stand in for the branch. */
export const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
export const SUMS_ASSET = 'SHA256SUMS';
/** The workflow that builds and attests release artifacts. */
export const RELEASE_WORKFLOW = '.github/workflows/release-artifacts.yml';
export const RECEIPT_SCHEMA = 'dodd.release-receipt/1';
export const RECEIPT_NAME = 'receipt.json';
/**
 * Owner question Q3, default advisory: an attestation that cannot be checked (no gh,
 * gh not signed in, an offline source) is recorded as `not-checked` and the fetch goes
 * on; one that gh checks and rejects stops it. `required` also stops on `not-checked`.
 */
export const ATTESTATION_POLICY = 'advisory';
const MiB = 2 ** 20;
export const FETCH_LIMITS = Object.freeze({
  apiBytes: 32 * MiB, sumsBytes: 64 * 1024, manifestBytes: 64 * MiB, tarballBytes: 2 * 2 ** 30,
  /** The most a tarball may gunzip to, whatever its manifest says. */
  unpackedBytes: 4 * 2 ** 30 + 256 * MiB,
});
const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA1 = /^[0-9a-f]{40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

export class FetchError extends Error {
  /** `code`: rate-limit, not-found, auth, http, network, no-asset, ambiguous, untrusted, off-main, sums, digest, manifest, oversize, attestation, busy, usage. */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new FetchError(code, message);
};
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const short = (sha) => sha.slice(0, 12);

// ------------------------------------------------------------------ names

/** This machine's platform key, as artifact names use it: `win32-x64`. */
export const hostPlatform = () => `${process.platform}-${process.arch}`;

/** The asset names of one release for one platform: { tarball, manifest, sums: [candidates, preferred first] }. */
export function assetNames({ name, version, platform = null, arch = null }) {
  const tarball = artifactFileName({ name, version, platform, arch });
  return { tarball, manifest: tarball.replace(/\.tar\.gz$/, `.${MANIFEST_FILE}`), sums: [SUMS_ASSET, `${tarball}.sha256`] };
}

/** `SHA256SUMS` text -> Map(name -> sha256). Lines are `<sha256>  <name>` (or ` *<name>`); anything else throws. */
export function parseSums(text) {
  const sums = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^([0-9a-fA-F]{64}) [ *]([^/\\\0]+)$/.exec(line);
    if (!m) fail('sums', `a SHA256SUMS line is malformed: ${JSON.stringify(line.slice(0, 80))}`);
    const [name, sum] = [m[2], m[1].toLowerCase()];
    if (sums.has(name) && sums.get(name) !== sum) fail('sums', `SHA256SUMS gives two digests for ${name}`);
    sums.set(name, sum);
  }
  return sums;
}

// ------------------------------------------------------------------ token, http

/**
 * The gh executable as an absolute path, from PATH's absolute entries only, or null.
 * Never a bare `gh`: on Windows that would also run a gh.exe from the current folder.
 */
export function findGh({ env = process.env, platform = process.platform } = {}) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'gh.exe' : 'gh';
  for (const dir of (key ? env[key] : '').split(impl.delimiter)) {
    if (!dir || !impl.isAbsolute(dir)) continue;
    const file = impl.join(dir, name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return null;
}

/** A token for the GitHub API when one is at hand: GH_TOKEN, GITHUB_TOKEN, else `gh auth token --hostname github.com`; null without one. Never printed. */
export function resolveToken({ env = process.env, gh = findGh({ env }) } = {}) {
  const t = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  if (t) return t;
  if (!gh) return null;
  const r = spawnSync(gh, ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** GET with manual redirects (never from HTTPS to HTTP), an idle timeout, and the token only for the API origin. */
async function open(ctx, url, { accept = '*/*', range = null } = {}) {
  let at = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    const headers = { 'user-agent': 'dodd-release-fetch', accept };
    if (at.origin === ctx.api.origin) {
      headers['x-github-api-version'] = '2022-11-28';
      if (ctx.token) headers.authorization = `Bearer ${ctx.token}`;
    }
    if (range) headers.range = range;
    const ac = new AbortController();
    const idle = { arm() { clearTimeout(this.t); this.t = setTimeout(() => ac.abort(new Error('no data for too long')), ctx.idleMs); }, stop() { clearTimeout(this.t); } };
    idle.arm();
    let res;
    try {
      res = await fetch(at, { headers, redirect: 'manual', signal: ac.signal });
    } catch (e) {
      idle.stop();
      fail('network', `could not reach ${at.host}: ${e.cause?.code || e.cause?.message || e.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      idle.stop();
      await res.body?.cancel();
      const next = new URL(res.headers.get('location') ?? '', at);
      if (at.protocol === 'https:' && next.protocol !== 'https:') fail('untrusted', `a download from ${at.host} redirected away from HTTPS`);
      at = next;
      continue;
    }
    return { res, idle };
  }
  fail('network', `too many redirects from ${new URL(url).host}`);
}

/** Read a body into memory, refusing more than `max` bytes. */
async function readBody({ res, idle }, max, what) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) fail('oversize', `${what} is ${declared} bytes, over the ${max}-byte limit`);
  const chunks = [];
  let n = 0;
  try {
    for await (const c of res.body ?? []) {
      idle.arm();
      n += c.length;
      if (n > max) fail('oversize', `${what} is over the ${max}-byte limit`);
      chunks.push(c);
    }
  } catch (e) {
    if (e instanceof FetchError) throw e;
    fail('network', `reading ${what} failed: ${e.cause?.code || e.message}`);
  } finally {
    idle.stop();
  }
  return Buffer.concat(chunks);
}

function apiError(ctx, res, what) {
  const h = (k) => res.headers.get(k);
  if ((res.status === 403 || res.status === 429) && (h('x-ratelimit-remaining') === '0' || h('retry-after'))) {
    const reset = Number(h('x-ratelimit-reset'));
    const when = reset ? ` It resets at ${new Date(reset * 1000).toISOString()}.` : h('retry-after') ? ` Retry in ${h('retry-after')} s.` : '';
    return new FetchError('rate-limit', `GitHub's API rate limit was reached while reading ${what}`
      + `${ctx.token ? '' : ' (60 requests an hour without a token)'}.${when} Sign in with \`gh auth login\` or set GH_TOKEN, `
      + 'wait for the reset, or install from downloaded files with --from <folder>.');
  }
  if (res.status === 401) return new FetchError('auth', `GitHub refused the token while reading ${what} (401): check GH_TOKEN or \`gh auth status\`, or unset GH_TOKEN to read the public API without one.`);
  if (res.status === 404) return new FetchError('not-found', `${what} was not found (404).`);
  return new FetchError('http', `reading ${what} failed: HTTP ${res.status}.`);
}

async function apiJson(ctx, p, what) {
  const o = await open(ctx, new URL(p, ctx.api), { accept: 'application/vnd.github+json' });
  if (!o.res.ok) {
    o.idle.stop();
    await o.res.body?.cancel();
    throw apiError(ctx, o.res, what);
  }
  const body = await readBody(o, FETCH_LIMITS.apiBytes, what);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    fail('http', `${what}: the response is not JSON.`);
  }
}

/**
 * Download `url` into `part`, resuming a partial file with a Range request. Retries
 * an interrupted transfer up to `attempts` times; a later run resumes what is left.
 */
async function downloadTo(ctx, url, part, size, what, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (have > size) {
      fs.rmSync(part);
      have = 0;
    }
    if (have === size) return;
    try {
      await transfer(ctx, url, part, have, size, what);
      return;
    } catch (e) {
      if (e.code !== 'network' || attempt >= attempts) throw e;
    }
  }
}

async function transfer(ctx, url, part, have, size, what) {
  const o = await open(ctx, url, { range: have ? `bytes=${have}-` : null });
  const { res } = o;
  let start = 0;
  if (res.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
    if (m && Number(m[1]) === have && (m[3] === '*' || Number(m[3]) === size)) start = have;
    else {
      o.idle.stop();
      await res.body?.cancel();
      fs.rmSync(part, { force: true });
      fail('network', `the server resumed ${what} at the wrong place; starting over`);
    }
  } else if (res.status === 416) {
    o.idle.stop();
    await res.body?.cancel();
    fs.rmSync(part, { force: true });
    fail('network', `the server could not resume ${what}; starting over`);
  } else if (res.status !== 200) {
    o.idle.stop();
    await res.body?.cancel();
    fail(res.status === 404 ? 'not-found' : 'http', `downloading ${what} failed: HTTP ${res.status}.`);
  }
  const fd = fs.openSync(part, start ? 'a' : 'w');
  let n = start;
  try {
    for await (const c of res.body ?? []) {
      o.idle.arm();
      n += c.length;
      if (n > size) fail('oversize', `${what} is larger than the ${size} bytes the release lists`);
      for (let off = 0; off < c.length;) off += fs.writeSync(fd, c, off);
    }
  } catch (e) {
    if (e instanceof FetchError) throw e;
    fail('network', `downloading ${what} stopped at ${n} of ${size} bytes (${e.cause?.code || e.message}); run again to resume`);
  } finally {
    o.idle.stop();
    fs.closeSync(fd);
  }
  if (n < size) fail('network', `downloading ${what} stopped at ${n} of ${size} bytes; run again to resume`);
}

// ------------------------------------------------------------------ GitHub release

/** The release (`tag`, or the latest), its tag's commit, and that the commit is on main. */
async function githubRelease(ctx, repo, tag) {
  const what = tag ? `release ${tag} of ${repo}` : `the latest release of ${repo}`;
  const rel = await apiJson(ctx, `/repos/${repo}/releases/${tag ? `tags/${tag}` : 'latest'}`, what);
  if (!rel || typeof rel !== 'object' || rel.draft || !TAG.test(rel.tag_name ?? '') || (tag && rel.tag_name !== tag)) {
    fail('not-found', `${what} is not a published release with a v<X.Y.Z> tag.`);
  }
  tag = rel.tag_name;
  let obj = (await apiJson(ctx, `/repos/${repo}/git/ref/tags/${tag}`, `tag ${tag}`))?.object;
  for (let i = 0; obj?.type === 'tag' && SHA1.test(obj.sha) && i < 3; i++) obj = (await apiJson(ctx, `/repos/${repo}/git/tags/${obj.sha}`, `tag ${tag}`))?.object;
  if (obj?.type !== 'commit' || !SHA1.test(obj.sha ?? '')) fail('not-found', `tag ${tag} of ${repo} does not name a commit.`);
  const commit = obj.sha;
  const cmp = await apiJson(ctx, `/repos/${repo}/compare/${MAIN_REF}...${commit}?per_page=1`, `whether ${tag} is on ${MAIN_BRANCH}`);
  if (!['behind', 'identical'].includes(cmp?.status) || cmp?.merge_base_commit?.sha !== commit) {
    fail('off-main', `${tag} (${short(commit)}) is not on ${repo}'s ${MAIN_BRANCH} branch (compare: ${cmp?.status ?? 'no status'}); only tags on ${MAIN_BRANCH} are releases.`);
  }
  return { tag, commit, assets: Array.isArray(rel.assets) ? rel.assets : [] };
}

/** The release asset called `name`, checked: uploaded, under the release's download URL, within `max` bytes. */
function pickAsset(ctx, repo, tag, assets, name, max) {
  const a = assets.find((x) => x?.name === name);
  if (!a) return null;
  const want = `${ctx.web.origin}/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`;
  if (a.browser_download_url !== want) fail('untrusted', `asset ${name} is not served from ${repo}'s release ${tag}.`);
  if (a.state && a.state !== 'uploaded') fail('no-asset', `asset ${name} is not fully uploaded (${a.state}).`);
  if (!Number.isInteger(a.size) || a.size < 0 || a.size > max) fail('oversize', `asset ${name} is ${a.size} bytes, over the ${max}-byte limit.`);
  const digest = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? '')?.[1] ?? null;
  return { name, url: want, size: a.size, digest };
}

function noAsset(names, have, where, name) {
  const others = have.filter((n) => n.startsWith(`${name}-`) && n.endsWith('.tar.gz')).map((n) => n.slice(name.length + 1, -'.tar.gz'.length));
  return new FetchError('no-asset', `${where} has no ${names.tarball}${others.length ? ` (it has: ${others.join(', ')})` : ''}.`);
}

// ------------------------------------------------------------------ attestation

/** The `gh attestation verify` arguments for a tarball: signed by this repo's release workflow, at the tag. */
export function attestationArgs({ file, repo, tag }) {
  return ['attestation', 'verify', file, '--repo', repo, '--signer-workflow', `${repo}/${RELEASE_WORKFLOW}`,
    '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners', '--format', 'json'];
}

/**
 * Run gh: { result: verified | failed | not-checked, reason? }. Only a gh that cannot
 * check is not-checked: not installed, too old for `attestation verify --source-ref`,
 * or not signed in. Anything gh tried and did not finish (a timeout, too much output,
 * "no attestations found", another error) is failed. `spawn` is for tests.
 */
export function ghAttest({ file, repo, tag, token, gh, env = process.env, spawn = spawnSync }) {
  if (gh === undefined) gh = findGh({ env });
  const opts = { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * MiB, env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' } };
  const help = gh ? spawn(gh, ['attestation', 'verify', '--help'], { ...opts, timeout: 30_000 }) : { error: { code: 'ENOENT' } };
  if (help.error?.code === 'ENOENT') return { result: 'not-checked', reason: 'gh is not installed' };
  if (help.error) return { result: 'failed', reason: `gh did not answer (${help.error.code || help.error.message})` };
  if (!`${help.stdout}${help.stderr}`.includes('--source-ref')) return { result: 'not-checked', reason: 'gh is too old for attestation verify --source-ref (update gh)' };
  if (!token) return { result: 'not-checked', reason: 'gh is not signed in (gh auth login)' };
  const r = spawn(gh, attestationArgs({ file, repo, tag }), { ...opts, timeout: 180_000, env: { ...opts.env, GH_TOKEN: token } });
  if (r.error) return { result: 'failed', reason: `gh attestation verify did not finish (${r.error.code || r.error.message})` };
  if (r.status === 0) {
    try {
      if (JSON.parse(r.stdout).length > 0) return { result: 'verified' };
    } catch { /* fall through */ }
  }
  const line = `${r.stderr || ''}\n${r.stdout || ''}`.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? `exit ${r.status}`;
  return { result: 'failed', reason: line.slice(0, 200) };
}

// ------------------------------------------------------------------ checks

function checkManifest(bytes, want) {
  let m;
  try {
    m = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('manifest', `${want.asset} is not JSON.`);
  }
  const errors = validateManifest(m);
  if (errors.length) fail('manifest', `${want.asset} is not a valid release manifest: ${errors.slice(0, 3).join('; ')}`);
  const mismatch = [['repo', want.repo], ['name', want.name], ['version', want.version], ['commit', want.commit],
    ['platform', want.platform], ['arch', want.arch], ['artifact', want.tarball]].filter(([k, v]) => v !== undefined && m[k] !== v);
  if (mismatch.length) fail('manifest', `${want.asset} is for another release: ${mismatch.map(([k, v]) => `${k} ${JSON.stringify(m[k])}, expected ${JSON.stringify(v)}`).join('; ')}.`);
  return m;
}

/** The most a tarball of this manifest can gunzip to: each file's data and headers (a PAX path record counted for every file), the manifest, the end marker. */
export function unpackedLimit(manifest, manifestBytes) {
  const up = (n) => Math.ceil(n / 512) * 512;
  let n = 1024 + 10240;
  for (const f of [...manifest.files, { path: MANIFEST_FILE, size: manifestBytes }]) n += 1024 + up(f.size) + up(Buffer.byteLength(f.path) + 32);
  return n;
}

/**
 * Gunzip and read a tarball whose digest is already checked (`sha256`: the bytes read
 * must still hash to it), bounded by its manifest, and check its entries: the inner
 * dodd-release.json equals the manifest asset, and the files are exactly the manifest's
 * (path, size, SHA-256). Returns readTar's entries.
 */
export async function readArtifact(tarball, sha256Hex, manifest, manifestBuf) {
  const limit = unpackedLimit(manifest, manifestBuf.length);
  if (limit > FETCH_LIMITS.unpackedBytes) fail('oversize', `the manifest declares ${manifest.totals.bytes} bytes, over the ${FETCH_LIMITS.unpackedBytes}-byte limit.`);
  const packed = fs.readFileSync(tarball);
  if (sha256(packed) !== sha256Hex) fail('digest', `${path.basename(tarball)} changed after its digest was checked.`);
  let tar;
  try {
    tar = await new Promise((ok, no) => zlib.gunzip(packed, { maxOutputLength: limit }, (e, b) => (e ? no(e) : ok(b))));
  } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) fail('oversize', `${path.basename(tarball)} unpacks to more than its manifest allows (${limit} bytes).`);
    fail('manifest', `${path.basename(tarball)} is not a valid gzip file: ${e.message}`);
  }
  let entries;
  try {
    entries = readTar(tar);
  } catch (e) {
    fail('manifest', `${path.basename(tarball)} is not a valid archive: ${e.message}`);
  }
  const inner = entries.filter((e) => e.path === MANIFEST_FILE);
  if (inner.length !== 1 || inner[0].type !== 'file' || !inner[0].data.equals(manifestBuf)) fail('manifest', `the ${MANIFEST_FILE} inside ${path.basename(tarball)} is not the manifest asset.`);
  const want = new Map(manifest.files.map((f) => [f.path, f]));
  for (const e of entries) {
    if (e === inner[0]) continue;
    const f = want.get(e.path);
    if (e.type !== 'file' || !f || f.size !== e.size || sha256(e.data) !== f.sha256) fail('manifest', `${e.path} in ${path.basename(tarball)} does not match the manifest.`);
    want.delete(e.path);
  }
  if (want.size) fail('manifest', `${path.basename(tarball)} lacks ${want.size} file(s) the manifest lists (${[...want.keys()][0]}).`);
  return entries;
}

/** Codes of a file that failed a check (as opposed to a download that stopped). */
const REJECTED = new Set(['sums', 'digest', 'manifest', 'attestation', 'oversize']);

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return true; // a lock being written: treat as held
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** An exclusive lock on a download folder for one run; a lock left by a dead process is taken over. */
function lockDir(dir) {
  const file = path.join(dir, '.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let pid = 0;
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim());
    } catch { /* removed meanwhile */ }
    if (pidAlive(pid)) fail('busy', `${dir} is in use by another run (process ${pid || 'unknown'}); wait for it, or delete ${file} if none runs.`);
    fs.rmSync(file, { force: true });
  }
  fail('busy', `could not lock ${dir}.`);
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Check a cached file against its digest(s); a match renames `<file>.part` into place. */
function settle(part, file, sum, apiDigest, name) {
  const got = sha256File(part);
  if (got !== sum || (apiDigest && apiDigest !== sum)) {
    fs.rmSync(part, { force: true });
    fail('digest', `${name} hashes to ${short(got)}…, but ${got !== sum ? `SHA256SUMS says ${short(sum)}…` : `the Releases API says ${short(apiDigest)}…`}; the download was deleted.`);
  }
  fs.renameSync(part, file);
  return got;
}

// ------------------------------------------------------------------ fetchRelease

/**
 * Fetch and verify one release artifact into `cacheDir/<artifact stem>/`.
 *
 * Options: repo (owner/name, owner Dodd-Zone), name (artifact base name), tag
 * (default: the latest release; required to pick among several in `from`), platform and
 * arch (default: this machine; both null for a platform-neutral pack), from (a folder
 * with the tarball, its manifest asset and SHA256SUMS: offline, no API), token (default
 * resolveToken()), attest (default ghAttest), policy (ATTESTATION_POLICY), api/web
 * (GitHub's origins; tests point them at a local server), idleMs, now.
 *
 * Returns { dir, tarball, manifest, manifestBytes, entries, receipt }. Throws FetchError.
 */
export async function fetchRelease(opts) {
  const {
    repo, name, tag = null, from = null, cacheDir, policy = ATTESTATION_POLICY, attest = ghAttest,
    api = GITHUB_API, web = GITHUB_WEB, idleMs = 60_000, now = () => new Date(),
  } = opts;
  const [platform, arch] = 'platform' in opts ? [opts.platform, opts.arch] : [process.platform, process.arch];
  if (!REPO.test(repo ?? '') || repo.split('/')[0].toLowerCase() !== TRUSTED_OWNER.toLowerCase()) fail('untrusted', `${repo} is not a ${TRUSTED_OWNER} repository.`);
  if (tag !== null && !TAG.test(tag)) fail('usage', `${tag} is not a v<X.Y.Z> tag.`);
  // They name files and the cache folder: the manifest's own rules, so nothing can leave cacheDir.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) fail('usage', `bad artifact name ${JSON.stringify(name)}.`);
  if ((platform === null) !== (arch === null) || (platform !== null && !(/^[a-z0-9]+$/.test(`${platform}`) && /^[a-z0-9]+$/.test(`${arch}`)))) fail('usage', 'bad platform or arch.');
  if (!cacheDir) fail('usage', 'cacheDir is required.');
  if (!['advisory', 'required'].includes(policy)) fail('usage', `unknown attestation policy ${policy}.`);
  const token = from ? null : 'token' in opts ? opts.token : resolveToken();
  const ctx = { api: new URL(api), web: new URL(web), token, idleMs };

  let version;
  let commit;
  let pick;
  if (from) {
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) fail('usage', `--from ${from} is not a folder.`);
    const files = fs.readdirSync(from);
    const tail = platform ? `-${platform}-${arch}.tar.gz` : '.tar.gz';
    const found = files.filter((f) => f.startsWith(`${name}-`) && f.endsWith(tail))
      .map((f) => f.slice(name.length + 1, -tail.length)).filter((v) => /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v) && (!tag || `v${v}` === tag));
    const names0 = assetNames({ name, version: tag ? tag.slice(1) : 'X.Y.Z', platform, arch });
    if (!found.length) throw noAsset(names0, files, `--from ${from}`, name);
    if (found.length > 1) fail('ambiguous', `--from ${from} holds ${found.length} releases (${found.join(', ')}); pick one with --tag.`);
    version = found[0];
    const names = assetNames({ name, version, platform, arch });
    const local = (n, max) => {
      const st = fs.lstatSync(path.join(from, n), { throwIfNoEntry: false });
      if (!st?.isFile()) return null;
      if (st.size > max) fail('oversize', `${n} is ${st.size} bytes, over the ${max}-byte limit.`);
      return { name: n, src: path.join(from, n), size: st.size, digest: null };
    };
    pick = { names, tarball: local(names.tarball, FETCH_LIMITS.tarballBytes), manifest: local(names.manifest, FETCH_LIMITS.manifestBytes), sums: names.sums.map((n) => local(n, FETCH_LIMITS.sumsBytes)).find(Boolean) };
    if (!pick.manifest) fail('no-asset', `--from ${from} has no ${names.manifest}.`);
    if (!pick.sums) fail('sums', `--from ${from} has no ${SUMS_ASSET} (or ${names.tarball}.sha256).`);
  } else {
    const rel = await githubRelease(ctx, repo, tag);
    version = rel.tag.slice(1);
    commit = rel.commit;
    const names = assetNames({ name, version, platform, arch });
    const get = (n, max) => pickAsset(ctx, repo, rel.tag, rel.assets, n, max);
    pick = { names, tarball: get(names.tarball, FETCH_LIMITS.tarballBytes), manifest: get(names.manifest, FETCH_LIMITS.manifestBytes), sums: names.sums.map((n) => get(n, FETCH_LIMITS.sumsBytes)).find(Boolean) };
    if (!pick.tarball) throw noAsset(names, rel.assets.map((a) => a?.name ?? ''), `release ${rel.tag} of ${repo}`, name);
    if (!pick.manifest) fail('no-asset', `release ${rel.tag} of ${repo} has no ${names.manifest}.`);
    if (!pick.sums) fail('sums', `release ${rel.tag} of ${repo} has no ${SUMS_ASSET}.`);
  }
  const { names } = pick;
  const tagName = `v${version}`;
  if (!pick.tarball) throw noAsset(names, [], `--from ${from}`, name);

  const dir = path.join(cacheDir, names.tarball.replace(/\.tar\.gz$/, ''));
  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(dir, names.manifest);
  const tarball = path.join(dir, names.tarball);
  const sumsFile = path.join(dir, SUMS_ASSET);
  const unlock = lockDir(dir);
  try {
    // A receipt only ever sits beside the files it describes: drop the old one first.
    fs.rmSync(path.join(dir, RECEIPT_NAME), { force: true });
    // Copy (offline) or download into <file>.part; nothing is read before its digest matches.
    // Only the tarball resumes a part left by an earlier run; the small files start over.
    const bring = async (a, file, { resume = false } = {}) => {
      const part = `${file}.part`;
      if (!resume || a.src) fs.rmSync(part, { force: true });
      if (a.src) fs.copyFileSync(a.src, part);
      else await downloadTo(ctx, a.url, part, a.size, a.name);
      return part;
    };
    fs.rmSync(sumsFile, { force: true });
    const sumsPart = await bring(pick.sums, sumsFile);
    const sums = parseSums(fs.readFileSync(sumsPart, 'utf8'));
    fs.renameSync(sumsPart, sumsFile);
    const sumOf = (n) => sums.get(n) ?? fail('sums', `${pick.sums.name} has no line for ${n}.`);

    fs.rmSync(manifestFile, { force: true });
    const manifestSha = settle(await bring(pick.manifest, manifestFile), manifestFile, sumOf(names.manifest), pick.manifest.digest, names.manifest);
    const manifestBuf = fs.readFileSync(manifestFile);
    if (sha256(manifestBuf) !== manifestSha) fail('digest', `${names.manifest} changed while it was read.`);
    const manifest = checkManifest(manifestBuf, { asset: names.manifest, repo, name, version, commit, platform, arch, tarball: names.tarball });
    commit ??= manifest.commit;

    const tarSum = sumOf(names.tarball);
    let tarSha;
    if (fs.existsSync(tarball) && sha256File(tarball) === tarSum && (!pick.tarball.digest || pick.tarball.digest === tarSum)) tarSha = tarSum; // a cached copy
    else {
      fs.rmSync(tarball, { force: true });
      const resumed = !pick.tarball.src && fs.existsSync(`${tarball}.part`);
      let part = await bring(pick.tarball, tarball, { resume: true });
      try {
        tarSha = settle(part, tarball, tarSum, pick.tarball.digest, names.tarball);
      } catch (e) {
        // A part left by an earlier run may hold bytes of another upload: one fresh download.
        if (e.code !== 'digest' || !resumed) throw e;
        part = await bring(pick.tarball, tarball);
        tarSha = settle(part, tarball, tarSum, pick.tarball.digest, names.tarball);
      }
    }

    const attestation = from ? { result: 'not-checked', reason: 'offline source (--from)' } : await attest({ file: tarball, repo, tag: tagName, token });
    if (attestation.result === 'failed' || (policy === 'required' && attestation.result !== 'verified')) {
      fail('attestation', `the attestation of ${names.tarball} is ${attestation.result}${attestation.reason ? `: ${attestation.reason}` : ''}.`);
    }

    const entries = await readArtifact(tarball, tarSha, manifest, manifestBuf);
    const receipt = {
      schema: RECEIPT_SCHEMA, repo, name, version, tag: tagName, commit, platform: platform ?? null, arch: arch ?? null,
      source: from ? 'folder' : 'github',
      assets: {
        tarball: { name: names.tarball, size: fs.statSync(tarball).size, sha256: tarSha },
        manifest: { name: names.manifest, size: manifestBuf.length, sha256: manifestSha },
        sums: { name: pick.sums.name, sha256: sha256File(sumsFile) },
      },
      onMain: from ? 'not-checked-offline' : 'verified',
      attestation: { policy, ...attestation },
      verifiedAt: now().toISOString(),
    };
    writeAtomic(path.join(dir, RECEIPT_NAME), `${JSON.stringify(receipt, null, 2)}\n`);
    return { dir, tarball, manifest, manifestBytes: manifestBuf, entries, receipt };
  } catch (e) {
    // Files that failed a check are not kept for the next run; a partial download is.
    if (e instanceof FetchError && REJECTED.has(e.code)) for (const file of [tarball, manifestFile, sumsFile]) fs.rmSync(file, { force: true });
    throw e;
  } finally {
    unlock();
  }
}
