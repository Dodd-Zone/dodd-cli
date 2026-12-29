// Fetch and verify a release artifact (docs/shipping.md, "Upgrading", "Release
// artifacts from GitHub"). It finds a release of a Dodd-Zone repository through the
// GitHub Releases API (or in a local folder, `--from`), picks this platform's
// tarball, downloads it with resume into <org>/versions/cache/, and checks it before
// anything reads it:
//
//   1. the tag names a commit, and that commit is on the repo's main branch (compare API);
//   2. SHA256SUMS, the manifest asset and the tarball hash to the digests the Releases
//      API lists (when it has them), and the manifest asset and tarball to their
//      SHA256SUMS lines;
//   3. the manifest is valid and names this repo, version, tag commit and platform;
//   4. `gh attestation verify`, when gh can run it; else GitHub's public list of attestations
//      must name the tarball, this repo's release workflow, the tag and its commit (ATTESTATION_POLICY);
//   5. only then is the tarball gunzipped (bounded by the manifest's size) and read:
//      its dodd-release.json must equal the manifest asset byte for byte and its
//      files must be exactly the manifest's.
//
// One run at a time per artifact (a lock file in its cache folder). The receipt of what
// was checked is removed when a run starts and written only when every check passed.
// It extracts and runs nothing: installing the entries is the versions layout's step.
// Dependency-free on purpose: the bootstrap CLI carries a copy.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { CORE_REPO, MANIFEST_FILE, artifactFileName, readTar, sha256File, validateManifest } from './release-artifact.mjs';
import { pruneTombstones, releaseLock, takeLock } from '../locks.mjs';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';
/** The host gh is asked about: never GH_HOST's (an Enterprise host would get the wrong token). */
export const GITHUB_HOST = 'github.com';
/** Only releases of this owner's repositories are fetched (TRUSTED_SOURCES' `dodd-zone` owner). */
export const TRUSTED_OWNER = CORE_REPO.split('/')[0];
export const MAIN_BRANCH = 'main';
/** Fully qualified, so a tag that happens to be called `main` cannot stand in for the branch. */
export const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
export const SUMS_ASSET = 'SHA256SUMS';
/** The workflow that builds and attests release artifacts. */
export const RELEASE_WORKFLOW = '.github/workflows/release-artifacts.yml';
/** The kind of attestation that says where a file was built. GitHub also lists other kinds (an SBOM, a release). */
export const PROVENANCE = 'https://slsa.dev/provenance/v1';
export const RECEIPT_SCHEMA = 'dodd.release-receipt/1';
export const RECEIPT_NAME = 'receipt.json';
/** Fetch locks live in <cacheDir>/.locks/, one per artifact (tombstones in .locks/old/), outside the artifact folders. */
export const LOCKS_DIR = '.locks';
/**
 * Owner question Q3, default advisory: where gh cannot check the attestation (gh missing or
 * too old, no token), GitHub's public list must name the file, and that is recorded as `listed`;
 * an offline source is `not-checked`. Anything else that is not `verified` stops the fetch.
 * `required` also stops on these two.
 */
export const ATTESTATION_POLICY = 'advisory';
const MiB = 2 ** 20;
export const FETCH_LIMITS = Object.freeze({
  apiBytes: 32 * MiB, sumsBytes: 64 * 1024, manifestBytes: 64 * MiB, tarballBytes: 2 ** 30,
  /** The most a tarball may gunzip to (in memory), whatever its manifest says. A core artifact is about 260 MB. */
  unpackedBytes: 2 * 2 ** 30,
});
const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA1 = /^[0-9a-f]{40}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

export class FetchError extends Error {
  /** `code`: rate-limit, not-found, auth, http, network, no-asset, ambiguous, untrusted, off-main, sums, digest, manifest, oversize, attestation, busy, io, usage. */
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
const apiDigest = (d) => /^sha256:([0-9a-fA-F]{64})$/.exec(d ?? '')?.[1].toLowerCase() ?? null;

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
 * The absolute path of gh, from PATH's absolute entries only: never the current folder
 * (Windows searches it first when a bare `gh` is spawned, so a planted gh.exe there
 * would get the token and could answer `verified`), an empty entry or a relative one.
 * Windows looks for gh.exe only (a .cmd shim needs a shell). Null when there is none.
 */
export function findGh({ env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const win = platform === 'win32';
  const impl = win ? path.win32 : path.posix;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const absolute = (d) => (win ? /^([A-Za-z]:[\\/]|\\\\[^\\/])/.test(d) : d.startsWith('/'));
  const here = impl.resolve(cwd);
  for (const raw of (key ? env[key] : '').split(impl.delimiter)) {
    const d = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!d || !absolute(d)) continue;
    const dir = impl.resolve(d);
    if (win ? dir.toLowerCase() === here.toLowerCase() : dir === here) continue;
    const p = impl.join(dir, win ? 'gh.exe' : 'gh');
    try {
      if (fs.statSync(p).isFile()) {
        if (!win) fs.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch { /* not here */ }
  }
  return null;
}

/** A token for github.com's API when one is at hand: GH_TOKEN, GITHUB_TOKEN, else `gh auth token --hostname github.com`; null without one. Never printed. */
export function resolveToken({ env = process.env, gh = findGh({ env }), run = spawnSync } = {}) {
  const t = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  if (t) return t;
  if (!gh) return null;
  const r = run(gh, ['auth', 'token', '--hostname', GITHUB_HOST], { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

const overDeadline = (ctx) => {
  if (Date.now() > ctx.deadline) fail('network', `the fetch took longer than ${Math.round(ctx.deadlineMs / 60_000)} min; run again to resume`);
};

/** GET with manual redirects (never from HTTPS to HTTP), an idle timeout, and the token only for the API origin. */
async function open(ctx, url, { accept = '*/*', range = null } = {}) {
  let at = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    overDeadline(ctx);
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
      res = await ctx.fetch(at, { headers, redirect: 'manual', signal: ac.signal });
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
async function readBody(ctx, { res, idle }, max, what) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) fail('oversize', `${what} is ${declared} bytes, over the ${max}-byte limit`);
  const chunks = [];
  let n = 0;
  try {
    for await (const c of res.body ?? []) {
      idle.arm();
      overDeadline(ctx);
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
  if (res.status === 401 && !ctx.token) return new FetchError('auth', `GitHub wants a sign-in for ${what} (401): sign in with \`gh auth login\` or set GH_TOKEN, or install from downloaded files with --from <folder>.`);
  if (res.status === 401) return new FetchError('auth', `GitHub refused the token while reading ${what} (401): check GH_TOKEN or \`gh auth status\`, or unset GH_TOKEN to read the public API without one.`);
  if (res.status === 404) return new FetchError('not-found', `${what} was not found (404).`);
  return new FetchError('http', `reading ${what} failed: HTTP ${res.status}.`);
}

/**
 * An API GET as JSON; a 5xx is retried once, and so is a broken connection: GitHub or a proxy may have closed the
 * one kept from an earlier question while a hash or gh held this program up. Not after an idle timeout.
 */
async function apiJson(ctx, p, what) {
  for (let attempt = 1; ; attempt++) {
    const asked = Date.now();
    let o;
    try {
      o = await open(ctx, new URL(p, ctx.api), { accept: 'application/vnd.github+json' });
    } catch (e) {
      if (e.code === 'network' && attempt < 2 && Date.now() - asked < ctx.idleMs) continue;
      throw e;
    }
    if (!o.res.ok) {
      o.idle.stop();
      await o.res.body?.cancel();
      if (o.res.status >= 500 && attempt < 2) continue;
      throw apiError(ctx, o.res, what);
    }
    const body = await readBody(ctx, o, FETCH_LIMITS.apiBytes, what);
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      fail('http', `${what}: the response is not JSON.`);
    }
  }
}

/**
 * Download `url` into `part`, resuming a partial file with a Range request. Retries an
 * interrupted transfer (or a 5xx) up to `attempts` times; a later run resumes what is left.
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
  const refuse = async (code, msg, { restart = false } = {}) => {
    o.idle.stop();
    await res.body?.cancel();
    if (restart) fs.rmSync(part, { force: true });
    fail(code, msg);
  };
  let start = 0;
  if (res.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
    if (m && Number(m[1]) === have && (m[3] === '*' || Number(m[3]) === size)) start = have;
    else await refuse('network', `the server resumed ${what} at the wrong place; starting over`, { restart: true });
  } else if (res.status === 416) await refuse('network', `the server could not resume ${what}; starting over`, { restart: true });
  else if (res.status >= 500) await refuse('network', `downloading ${what} failed: HTTP ${res.status}`);
  else if (res.status !== 200) await refuse(res.status === 404 ? 'not-found' : 'http', `downloading ${what} failed: HTTP ${res.status}.`);
  const fd = fs.openSync(part, start ? 'a' : 'w');
  let n = start;
  try {
    for await (const c of res.body ?? []) {
      o.idle.arm();
      overDeadline(ctx);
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

/** The release (`tag`, or the latest non-prerelease): { tag, assets }. */
async function findRelease(ctx, repo, tag) {
  const what = tag ? `release ${tag} of ${repo}` : `the latest release of ${repo}`;
  const rel = await apiJson(ctx, `/repos/${repo}/releases/${tag ? `tags/${tag}` : 'latest'}`, what);
  if (!rel || typeof rel !== 'object' || rel.draft || (!tag && rel.prerelease) || !TAG.test(rel.tag_name ?? '') || (tag && rel.tag_name !== tag)) {
    fail('not-found', `${what} is not a published release with a v<X.Y.Z> tag.`);
  }
  return { tag: rel.tag_name, assets: Array.isArray(rel.assets) ? rel.assets : [] };
}

/** The tag's commit (annotated tags peeled), checked to be on main. */
async function tagCommitOnMain(ctx, repo, tag) {
  let obj = (await apiJson(ctx, `/repos/${repo}/git/ref/tags/${tag}`, `tag ${tag}`))?.object;
  for (let i = 0; obj?.type === 'tag' && SHA1.test(obj.sha) && i < 3; i++) obj = (await apiJson(ctx, `/repos/${repo}/git/tags/${obj.sha}`, `tag ${tag}`))?.object;
  if (obj?.type !== 'commit' || !SHA1.test(obj.sha ?? '')) fail('not-found', `tag ${tag} of ${repo} does not name a commit.`);
  const commit = obj.sha;
  const cmp = await apiJson(ctx, `/repos/${repo}/compare/${MAIN_REF}...${commit}?per_page=1`, `whether ${tag} is on ${MAIN_BRANCH}`);
  if (!['behind', 'identical'].includes(cmp?.status) || cmp?.merge_base_commit?.sha !== commit) {
    fail('off-main', `${tag} (${short(commit)}) is not on ${repo}'s ${MAIN_BRANCH} branch (compare: ${cmp?.status ?? 'no status'}); only tags on ${MAIN_BRANCH} are releases.`);
  }
  return commit;
}

/** The release asset called `name`, checked: uploaded, under the release's download URL, 1 to `max` bytes. */
function pickAsset(ctx, repo, tag, assets, name, max) {
  const a = assets.find((x) => x?.name === name);
  if (!a) return null;
  const want = `${ctx.web.origin}/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`;
  if (a.browser_download_url !== want) fail('untrusted', `asset ${name} is not served from ${repo}'s release ${tag}.`);
  if (a.state && a.state !== 'uploaded') fail('no-asset', `asset ${name} is not fully uploaded (${a.state}).`);
  if (!Number.isInteger(a.size) || a.size < 1 || a.size > max) fail(a.size === 0 ? 'no-asset' : 'oversize', `asset ${name} is ${a.size} bytes${a.size === 0 ? ' (empty)' : `, over the ${max}-byte limit`}.`);
  return { name, url: want, size: a.size, digest: apiDigest(a.digest) };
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
 * Run gh: { result: verified | failed | not-checked, reason? }. Only "gh cannot do the
 * check" is not-checked: gh missing, a gh too old for --source-ref, or no token. Anything
 * else that is not a verified result (a rejection, no attestation, a timeout) is failed.
 */
export function ghAttest({ file, repo, tag, token, env = process.env, gh = findGh({ env }), run = spawnSync }) {
  const genv = { ...env, GH_HOST: GITHUB_HOST, GH_PROMPT_DISABLED: '1', ...(token ? { GH_TOKEN: token } : {}) };
  const opts = { encoding: 'utf8', windowsHide: true, env: genv };
  const help = gh ? run(gh, ['attestation', 'verify', '--help'], { ...opts, timeout: 30_000 }) : { error: { code: 'ENOENT' } };
  if (help.error?.code === 'ENOENT') return { result: 'not-checked', reason: 'gh was not found on PATH or could not be run' };
  if (help.error) return { result: 'failed', reason: `gh did not run (${help.error.code || help.error.message})` };
  // Too old only when gh answered and lacks the flag, or says it does not know the command; any other error is a failure.
  const tooOld = (help.status === 0 && !`${help.stdout}${help.stderr}`.includes('--source-ref')) || (help.status !== 0 && /unknown (command|flag)/i.test(`${help.stderr}`));
  if (tooOld) return { result: 'not-checked', reason: 'gh is too old for attestation verify --source-ref (update gh)' };
  if (help.status !== 0) return { result: 'failed', reason: `gh attestation verify --help failed: ${`${help.stderr || ''}`.split(/\r?\n/).find((x) => x.trim())?.trim().slice(0, 200) ?? `exit ${help.status}`}` };
  if (!token) return { result: 'not-checked', reason: 'gh is not signed in (gh auth login)' };
  const r = run(gh, attestationArgs({ file, repo, tag }), { ...opts, timeout: 180_000, maxBuffer: 16 * MiB });
  if (r.error) return { result: 'failed', reason: `gh attestation verify did not finish (${r.error.code || r.error.message})` };
  if (r.status === 0) {
    try {
      if (JSON.parse(r.stdout).length > 0) return { result: 'verified' };
    } catch { /* fall through */ }
  }
  const line = `${r.stderr || ''}\n${r.stdout || ''}`.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? `exit ${r.status}`;
  return { result: 'failed', reason: line.slice(0, 200) };
}

/**
 * The same question without gh: does GitHub's public list name this file, as built by this repo's release
 * workflow, on GitHub's machines, from this tag at this commit? { result: listed | failed | not-checked, reason }.
 * The signature is not checked, so it is never `verified`: this stops files that somebody exchanged who may
 * write releases but not attestations. An entry of another kind (an SBOM, a release) says nothing about the build
 * and counts for nothing: GitHub is asked for the build kind only, because it adds a release entry by itself to each
 * file of an immutable release, with a link in place of the bundle. An entry in a form not known here is `not-checked`:
 * if GitHub changes the form, installs and updates must go on. No answer throws, as every other question to the API does.
 */
export async function listedAttestation(ctx, { repo, tag, commit, sha256: digest, name }) {
  const ask = (as) => apiJson(as, `/repos/${repo}/attestations/sha256:${digest}?per_page=100&predicate_type=provenance`, `the attestations of ${name}`);
  let list;
  try {
    // The list is public: a token without the right to it (GitHub answers 401, 403 or 404) must not be in the way.
    list = (await ask(ctx).catch((e) => { if (!['auth', 'http', 'not-found'].includes(e.code) || !ctx.token) throw e; return ask({ ...ctx, token: null }); }))?.attestations;
  } catch (e) {
    if (e.code !== 'not-found') throw e;
    list = [];
  }
  if (!Array.isArray(list)) return { result: 'not-checked', reason: 'GitHub lists its attestations in a form not known here' };
  // A statement, false (another kind) or null (a form not known here).
  const statements = list.map((a) => {
    try {
      const s = JSON.parse(Buffer.from(a.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
      if (typeof s.predicateType === 'string' && !s.predicateType.startsWith('https://slsa.dev/provenance/')) return false;
      return s.predicateType === PROVENANCE && Array.isArray(s.subject) && s.predicate.buildDefinition.externalParameters.workflow ? s : null;
    } catch {
      return null;
    }
  });
  const home = `https://${GITHUB_HOST}/${repo}`;
  const ref = `refs/tags/${tag}`;
  const names = (s) => {
    const { externalParameters: { workflow: w }, internalParameters, resolvedDependencies } = s.predicate.buildDefinition;
    return s.subject.some((x) => x?.name === name && x.digest?.sha256 === digest)
      && w.repository === home && w.path === RELEASE_WORKFLOW && w.ref === ref
      && internalParameters?.github?.runner_environment === 'github-hosted'
      && Array.isArray(resolvedDependencies) && resolvedDependencies.some((d) => d?.uri === `git+${home}@${ref}` && d.digest?.gitCommit === commit);
  };
  if (statements.some((s) => s && names(s))) return { result: 'listed', reason: 'GitHub lists this file as built from this tag; the signature was not checked' };
  if (statements.includes(null)) return { result: 'not-checked', reason: 'GitHub lists its attestations in a form not known here' };
  return { result: 'failed', reason: statements.some(Boolean) ? `GitHub lists it as built by another workflow, tag or commit than ${tag}` : 'GitHub lists no build attestation for this file' };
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
 * Gunzip and read a tarball whose digest is already checked (`sha256Hex`: the bytes read
 * must still hash to it), bounded by its manifest, and check its entries: the inner
 * dodd-release.json equals the manifest asset, and the files are exactly the manifest's
 * (regular files; path, size, SHA-256). Returns { entries, size } (size: the bytes read).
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
  return { entries, size: packed.length };
}

const tmpName = (file) => `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
function writeAtomic(file, text) {
  const tmp = tmpName(file);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Check a cached file against its digest(s); a match renames `<file>.part` into place. */
function settle(part, file, sum, fromApi, name) {
  const got = sha256File(part);
  if (got !== sum || (fromApi && fromApi !== sum)) {
    fs.rmSync(part, { force: true });
    fail('digest', `${name} hashes to ${short(got)}…, but ${got !== sum ? `SHA256SUMS says ${short(sum)}…` : `the Releases API says ${short(fromApi)}…`}; the download was deleted. Run it again to fetch it anew.`);
  }
  fs.renameSync(part, file);
  return got;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The lock file of one artifact's fetch. */
export const lockFileFor = (cacheDir, stem) => path.join(cacheDir, LOCKS_DIR, `${stem}.lock`);

/**
 * Take one artifact's fetch lock with the core's lock module (locks.mjs: one winner by
 * hard link, takeover of a stale lock one taker at a time through `<file>.takeover`).
 * Stale: its process no longer runs, or it cannot be read and is older than
 * UNREADABLE_GRACE_MS. No age limit: a download may outlast any. Returns the release
 * function; throws FetchError `busy` naming the file to delete.
 */
export function lockArtifact(file) {
  const taken = takeLock(file, { pid: process.pid, startedAt: new Date().toISOString(), by: 'fetch-release' }, {
    isStale: (h) => !!h.unreadable || !Number.isInteger(h.pid) || !alive(h.pid),
  });
  if (!taken.ok) {
    const pid = taken.holder?.pid;
    fail('busy', `another fetch of ${path.basename(file, '.lock')} is running${Number.isInteger(pid) ? ` (process ${pid})` : ` (${taken.why})`}; wait for it, or delete ${file} if none runs.`);
  }
  return () => {
    releaseLock(file);
    pruneTombstones(path.dirname(file));
  };
}

const samePath = (a, b) => {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

// ------------------------------------------------------------------ listReleases

const versionOrder = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).slice(0, 3).map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/**
 * The releases of a repo that carry this platform's artifact, newest first, for an update check
 * (docs/shipping.md, "Upgrading"): [{ version, commit }] and `rejected` [{ version, reason }].
 * Online: one Releases API page (published, not prereleases, a v<X.Y.Z> tag, the tarball, its
 * manifest and SHA256SUMS uploaded), then, newest first, the tag of each release above `current`
 * is checked to be on main (compare API) until one passes (at most `checkOnMain`); the releases
 * below the first one that passes are not offered (`want`: check only that version). Offline (`from`): the tarballs in that folder
 * with their manifest asset, whose commit is read from it (fetchRelease checks everything later).
 * Takes the same repo, name, platform, arch, api, web, fetch and token options as fetchRelease.
 */
export async function listReleases(opts) {
  const { repo, name, current = null, want = null, from = null, api = GITHUB_API, web = GITHUB_WEB, checkOnMain = 3 } = opts;
  const [platform, arch] = 'platform' in opts ? [opts.platform, opts.arch] : [process.platform, process.arch];
  if (!REPO.test(repo ?? '') || repo.split('/')[0].toLowerCase() !== TRUSTED_OWNER.toLowerCase()) fail('untrusted', `${repo} is not a ${TRUSTED_OWNER} repository.`);
  const names = (version) => assetNames({ name, version, platform, arch });
  const above = (v) => !current || versionOrder(v, current) > 0;
  const releases = [];
  const rejected = [];
  if (from) {
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) fail('usage', `--from ${from} is not a folder.`);
    const files = fs.readdirSync(from);
    const tail = platform ? `-${platform}-${arch}.tar.gz` : '.tar.gz';
    for (const version of files.filter((f) => f.startsWith(`${name}-`) && f.endsWith(tail))
      .map((f) => f.slice(name.length + 1, -tail.length)).filter((v) => /^\d+\.\d+\.\d+$/.test(v))) {
      let commit = null;
      try {
        const m = JSON.parse(fs.readFileSync(path.join(from, names(version).manifest), 'utf8'));
        if (m.version === version && SHA1.test(m.commit ?? '')) commit = m.commit;
      } catch { /* no manifest asset: fetchRelease refuses it */ }
      if (commit) releases.push({ version, commit });
      else rejected.push({ version, reason: `${names(version).manifest} is missing or not this release's manifest` });
    }
    releases.sort((a, b) => versionOrder(b.version, a.version));
    return { releases, rejected, source: 'folder' };
  }
  const token = 'token' in opts ? opts.token : resolveToken();
  const ctx = { api: new URL(api), web: new URL(web), token, idleMs: opts.idleMs ?? 60_000, deadlineMs: 5 * 60_000, deadline: Date.now() + 5 * 60_000, fetch: opts.fetch ?? globalThis.fetch };
  const list = await apiJson(ctx, `/repos/${repo}/releases?per_page=100`, `the releases of ${repo}`);
  const candidates = [];
  for (const rel of Array.isArray(list) ? list : []) {
    if (!rel || rel.draft || rel.prerelease || !/^v\d+\.\d+\.\d+$/.test(rel.tag_name ?? '')) continue;
    const version = rel.tag_name.slice(1);
    const n = names(version);
    try {
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const get = (x, max) => pickAsset(ctx, repo, rel.tag_name, assets, x, max);
      if (!get(n.tarball, FETCH_LIMITS.tarballBytes)) continue; // no artifact for this platform: not a release for it
      if (!get(n.manifest, FETCH_LIMITS.manifestBytes) || !n.sums.some((s) => get(s, FETCH_LIMITS.sumsBytes))) throw new FetchError('no-asset', `release ${rel.tag_name} lacks its manifest or ${SUMS_ASSET}`);
      candidates.push(version);
    } catch (e) {
      if (!(e instanceof FetchError)) throw e;
      rejected.push({ version, reason: e.message });
    }
  }
  candidates.sort((a, b) => versionOrder(b, a));
  let checked = 0;
  for (const version of want ? candidates.filter((v) => v === want) : candidates) {
    if (!above(version)) break;
    if (checked++ >= checkOnMain) break;
    try {
      releases.push({ version, commit: await tagCommitOnMain(ctx, repo, `v${version}`) });
      break;
    } catch (e) {
      if (e.code !== 'off-main' && e.code !== 'not-found') throw e;
      rejected.push({ version, reason: e.message });
    }
  }
  // Releases at or below `current` are listed (no commit: nothing installs them from a check).
  for (const version of candidates.filter((v) => !above(v))) releases.push({ version, commit: null });
  return { releases, rejected, source: 'github' };
}

/**
 * A release already in the cache, read again without the network (a rollback to a release folder
 * GC removed): the receipt's presence proves nothing, so the tarball, the manifest asset and
 * SHA256SUMS are hashed again and must equal the receipt's digests, the SHA256SUMS lines must name
 * the same digests, and `expect.sha256` (the tarball digest the update recorded) must match when
 * given; then the tarball is read as fetchRelease reads it. Returns what fetchRelease returns.
 */
export async function verifyCached({ cacheDir, name, version, platform = process.platform, arch = process.arch, expect = {} }) {
  const names = assetNames({ name, version, platform, arch });
  const dir = path.join(cacheDir, names.tarball.replace(/\.tar\.gz$/, ''));
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(path.join(dir, RECEIPT_NAME), 'utf8'));
  } catch {
    fail('not-found', `${names.tarball} is not in the cache (${dir}).`);
  }
  const a = receipt?.assets;
  if (receipt?.schema !== RECEIPT_SCHEMA || receipt.name !== name || receipt.version !== version || a?.tarball?.name !== names.tarball || a?.manifest?.name !== names.manifest) {
    fail('manifest', `the cache receipt in ${dir} is not for ${names.tarball}.`);
  }
  if (expect.sha256 && a.tarball.sha256 !== expect.sha256) fail('digest', `the cached ${names.tarball} is not the build the update installed (${short(a.tarball.sha256)}…, expected ${short(expect.sha256)}…).`);
  const hashed = (file, want, what) => {
    const got = fs.existsSync(file) ? sha256File(file) : null;
    if (got !== want) fail('digest', `the cached ${what} ${got ? `hashes to ${short(got)}…, not` : 'is missing; its receipt names'} ${short(want)}…: the cache was changed; it is not used.`);
  };
  hashed(path.join(dir, SUMS_ASSET), a.sums.sha256, SUMS_ASSET);
  const sums = parseSums(fs.readFileSync(path.join(dir, SUMS_ASSET), 'utf8'));
  if (sums.get(names.tarball) !== a.tarball.sha256 || sums.get(names.manifest) !== a.manifest.sha256) fail('sums', `the cached ${SUMS_ASSET} does not name the receipt's digests.`);
  const tarball = path.join(dir, names.tarball);
  hashed(tarball, a.tarball.sha256, names.tarball);
  const manifestFile = path.join(dir, names.manifest);
  hashed(manifestFile, a.manifest.sha256, names.manifest);
  const manifestBuf = fs.readFileSync(manifestFile);
  const manifest = checkManifest(manifestBuf, { asset: names.manifest, repo: receipt.repo, name, version, commit: receipt.commit, platform, arch, tarball: names.tarball });
  const read = await readArtifact(tarball, a.tarball.sha256, manifest, manifestBuf);
  return { dir, tarball, manifest, manifestBytes: manifestBuf, entries: read.entries, receipt };
}

// ------------------------------------------------------------------ fetchRelease

/**
 * Fetch and verify one release artifact into `cacheDir/<artifact stem>/`.
 *
 * Options: repo (owner/name, owner Dodd-Zone), name (artifact base name), tag
 * (default: the latest release; required to pick among several in `from`), platform and
 * arch (default: this machine; both null for a platform-neutral pack), from (a folder
 * with the tarball, its manifest asset and SHA256SUMS: offline, no API), token (default
 * resolveToken()), attest (default ghAttest), policy (ATTESTATION_POLICY), idleMs and
 * deadlineMs (default 60 s and 30 min), now; api, web and fetch (GitHub's origins and
 * the HTTP client; tests replace them).
 *
 * Returns { dir, tarball, manifest, manifestBytes, entries, receipt }. Throws FetchError: a
 * file-system error (a cache path that is a file, a lock that is a folder, no permission)
 * comes back as code `io`, never raw.
 */
export async function fetchRelease(opts) {
  try {
    return await fetchUnwrapped(opts);
  } catch (e) {
    if (e instanceof FetchError || !/^E[A-Z0-9]+$/.test(e?.code ?? '')) throw e;
    throw new FetchError('io', `a file operation failed (${e.code}${e.path ? ` on ${e.path}` : ''}); check the cache folder and the --from folder.`);
  }
}

async function fetchUnwrapped(opts) {
  const {
    repo, name, tag = null, from = null, cacheDir, policy = ATTESTATION_POLICY, attest = ghAttest,
    api = GITHUB_API, web = GITHUB_WEB, idleMs = 60_000, deadlineMs = 30 * 60_000, now = () => new Date(),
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
  const ctx = { api: new URL(api), web: new URL(web), token, idleMs, deadlineMs, deadline: Date.now() + deadlineMs, fetch: opts.fetch ?? globalThis.fetch };

  // Which release: this fixes the version, and so the cache folder.
  let version;
  let rel = null;
  let files = [];
  if (from) {
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) fail('usage', `--from ${from} is not a folder.`);
    files = fs.readdirSync(from);
    const tail = platform ? `-${platform}-${arch}.tar.gz` : '.tar.gz';
    const found = files.filter((f) => f.startsWith(`${name}-`) && f.endsWith(tail))
      .map((f) => f.slice(name.length + 1, -tail.length)).filter((v) => /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v) && (!tag || `v${v}` === tag));
    if (!found.length) throw noAsset(assetNames({ name, version: tag ? tag.slice(1) : 'X.Y.Z', platform, arch }), files, `--from ${from}`, name);
    if (found.length > 1) fail('ambiguous', `--from ${from} holds ${found.length} releases (${found.join(', ')}); pick one with --tag.`);
    version = found[0];
  } else {
    rel = await findRelease(ctx, repo, tag);
    version = rel.tag.slice(1);
  }
  const names = assetNames({ name, version, platform, arch });
  const dir = path.join(cacheDir, names.tarball.replace(/\.tar\.gz$/, ''));
  if (from && samePath(from, dir)) fail('usage', `--from ${from} is the cache folder itself; point it at the folder the files were downloaded to.`);
  fs.mkdirSync(dir, { recursive: true });
  const unlock = lockArtifact(lockFileFor(cacheDir, path.basename(dir)));
  const receiptFile = path.join(dir, RECEIPT_NAME);
  try {
    fs.rmSync(receiptFile, { force: true });
    const res = await verifyInto(ctx, { repo, name, version, platform, arch, from, files, rel, names, dir, policy, attest, token });
    res.receipt.verifiedAt = now().toISOString();
    writeAtomic(receiptFile, `${JSON.stringify(res.receipt, null, 2)}\n`);
    return res;
  } catch (e) {
    fs.rmSync(receiptFile, { force: true });
    throw e;
  } finally {
    unlock();
  }
}

async function verifyInto(ctx, { repo, name, version, platform, arch, from, files, rel, names, dir, policy, attest, token }) {
  const tagName = `v${version}`;
  let commit;
  let pick;
  if (from) {
    const local = (n, max) => {
      if (!files.includes(n)) return null;
      const st = fs.lstatSync(path.join(from, n), { throwIfNoEntry: false });
      if (!st?.isFile()) return null;
      if (st.size < 1 || st.size > max) fail(st.size ? 'oversize' : 'no-asset', `${n} is ${st.size} bytes${st.size ? `, over the ${max}-byte limit` : ' (empty)'}.`);
      return { name: n, src: path.join(from, n), size: st.size, digest: null };
    };
    pick = { tarball: local(names.tarball, FETCH_LIMITS.tarballBytes), manifest: local(names.manifest, FETCH_LIMITS.manifestBytes), sums: names.sums.map((n) => local(n, FETCH_LIMITS.sumsBytes)).find(Boolean) };
    if (!pick.tarball) throw noAsset(names, files, `--from ${from}`, name);
    if (!pick.manifest) fail('no-asset', `--from ${from} has no ${names.manifest}.`);
    if (!pick.sums) fail('sums', `--from ${from} has no ${SUMS_ASSET} (or ${names.tarball}.sha256).`);
  } else {
    const get = (n, max) => pickAsset(ctx, repo, rel.tag, rel.assets, n, max);
    pick = { tarball: get(names.tarball, FETCH_LIMITS.tarballBytes), manifest: get(names.manifest, FETCH_LIMITS.manifestBytes), sums: names.sums.map((n) => get(n, FETCH_LIMITS.sumsBytes)).find(Boolean) };
    if (!pick.tarball) throw noAsset(names, rel.assets.map((a) => a?.name ?? ''), `release ${rel.tag} of ${repo}`, name);
    if (!pick.manifest) fail('no-asset', `release ${rel.tag} of ${repo} has no ${names.manifest}.`);
    if (!pick.sums) fail('sums', `release ${rel.tag} of ${repo} has no ${SUMS_ASSET}.`);
    commit = await tagCommitOnMain(ctx, repo, rel.tag);
  }

  // Copy (offline) or download into <file>.part; nothing is read before its digest matches.
  // Only the tarball resumes a part left by an earlier run; the small files start over.
  const bring = async (a, file, { resume = false } = {}) => {
    const part = `${file}.part`;
    if (!resume || a.src) fs.rmSync(part, { force: true });
    if (a.src) fs.copyFileSync(a.src, part);
    else await downloadTo(ctx, a.url, part, a.size, a.name);
    return part;
  };
  const sumsFile = path.join(dir, SUMS_ASSET);
  fs.rmSync(sumsFile, { force: true });
  const sumsPart = await bring(pick.sums, sumsFile);
  const sumsBuf = fs.readFileSync(sumsPart);
  if (pick.sums.digest && sha256(sumsBuf) !== pick.sums.digest) {
    fs.rmSync(sumsPart, { force: true });
    fail('digest', `${pick.sums.name} does not hash to the digest the Releases API lists; the download was deleted.`);
  }
  const sums = parseSums(sumsBuf.toString('utf8'));
  fs.renameSync(sumsPart, sumsFile);
  const sumOf = (n) => sums.get(n) ?? fail('sums', `${pick.sums.name} has no line for ${n}.`);

  const manifestFile = path.join(dir, names.manifest);
  const tarball = path.join(dir, names.tarball);
  // From here a failure leaves no manifest or tarball that failed a check under its final name.
  const discard = () => [manifestFile, tarball].forEach((f) => fs.rmSync(f, { force: true }));
  fs.rmSync(manifestFile, { force: true });
  const manifestSha = settle(await bring(pick.manifest, manifestFile), manifestFile, sumOf(names.manifest), pick.manifest.digest, names.manifest);
  const manifestBuf = fs.readFileSync(manifestFile);
  let manifest;
  try {
    if (sha256(manifestBuf) !== manifestSha) fail('digest', `${names.manifest} changed while it was read.`);
    manifest = checkManifest(manifestBuf, { asset: names.manifest, repo, name, version, commit, platform, arch, tarball: names.tarball });
  } catch (e) {
    discard();
    throw e;
  }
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

  let attestation;
  let read;
  try {
    attestation = from ? { result: 'not-checked', reason: 'offline source (--from)' } : await attest({ file: tarball, repo, tag: tagName, token });
    if (!from && attestation.result === 'not-checked' && policy !== 'required') {
      const listed = await listedAttestation(ctx, { repo, tag: tagName, commit, sha256: tarSha, name: names.tarball });
      attestation = { ...listed, reason: `${attestation.reason ? `${attestation.reason}; ` : ''}${listed.reason}` };
    }
    if (attestation.result !== 'verified' && (!['listed', 'not-checked'].includes(attestation.result) || policy === 'required')) {
      fail('attestation', `the attestation of ${names.tarball} is ${attestation.result}${attestation.reason ? `: ${attestation.reason}` : ''}; the download was deleted. Run it again to fetch it anew.`);
    }
    read = await readArtifact(tarball, tarSha, manifest, manifestBuf);
  } catch (e) {
    // Without an answer from GitHub nothing is wrong with the files: the next run needs no second download.
    if (!['network', 'rate-limit', 'http', 'auth'].includes(e.code)) discard();
    else e.message = `${e.message.replace(/\.$/, '')}. The download is kept: the next run does not fetch it again.`;
    throw e;
  }
  const receipt = {
    schema: RECEIPT_SCHEMA, repo, name, version, tag: tagName, commit, platform: platform ?? null, arch: arch ?? null,
    source: from ? 'folder' : 'github',
    assets: {
      tarball: { name: names.tarball, size: read.size, sha256: tarSha },
      manifest: { name: names.manifest, size: manifestBuf.length, sha256: manifestSha },
      sums: { name: pick.sums.name, size: sumsBuf.length, sha256: sha256(sumsBuf) },
    },
    onMain: from ? 'not-checked-offline' : 'verified',
    attestation: { policy, ...attestation },
  };
  return { dir, tarball, manifest, manifestBytes: manifestBuf, entries: read.entries, receipt };
}
