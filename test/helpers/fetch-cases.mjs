// Fetch scenarios shared by verify.test.mjs and sync-core.test.mjs. Each builds a
// release in its own folder, serves it (or not), and runs `fetchRelease` from the
// module it is given. The result is { code } on a FetchError, else a summary.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { entry } from './tar.mjs';
import { CORE_LINKS, HOST, attestation, coreFiles, makeRelease, serveRelease, serverOpts, tmpDir } from './release.mjs';

const CORE = { repo: 'Dodd-Zone/dodd', name: 'dodd-core', platform: HOST.platform, arch: HOST.arch };

async function run(fetchRelease, opts) {
  try {
    const r = await fetchRelease(opts);
    const { schema, repo, name, version, tag, commit, source, onMain, attestation } = r.receipt;
    return { ok: true, receipt: { schema, repo, name, version, tag, commit, source, onMain, attestation }, files: r.entries.map((e) => e.path).sort() };
  } catch (e) {
    if (!e.code) throw e;
    return { ok: false, code: e.code, message: e.message };
  }
}

/** Serve `dir`, fetch through the server, close it. */
async function online(fetchRelease, dir, base, serve = {}, extra = {}) {
  const srv = await serveRelease(dir, serve);
  try {
    const r = await run(fetchRelease, { ...CORE, cacheDir: path.join(base, 'cache'), ...serverOpts(srv, extra.attest), ...extra.opts });
    return extra.countTarball ? { ...r, tarballGets: srv.requests.filter((q) => q.url.endsWith('.tar.gz')).length } : r;
  } finally {
    await srv.close();
  }
}

/** A run without gh, with this answer from GitHub's list of attestations. */
const withoutGh = (f, base, answer) => {
  const rel = makeRelease(path.join(base, 'rel'));
  return online(f, rel.dir, base, { attestations: answer(rel) }, { attest: async () => ({ result: 'not-checked', reason: 'gh is not installed' }) });
};

/** [name, async (fetchRelease) => result]. Each makes and removes its own temp folder. */
export const FETCH_CASES = [
  ['a good release', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base)],
  ['a good release, latest and by tag agree', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, {}, { opts: { tag: 'v0.61.0' } })],
  ['the tarball changed after the sums', (f, base) => online(f, makeRelease(path.join(base, 'rel'), { tamper: true }).dir, base, { digests: false })],
  ['the API digest disagrees with SHA256SUMS', (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'));
    fs.writeFileSync(path.join(rel.dir, 'SHA256SUMS'), fs.readFileSync(path.join(rel.dir, 'SHA256SUMS'), 'utf8').replace(/^[0-9a-f]{64}/, 'a'.repeat(64)));
    return online(f, rel.dir, base);
  }],
  ['the API digest is wrong, SHA256SUMS right', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, { wrongDigest: true })],
  ['an asset URL on another origin', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, { assetBase: 'http://127.0.0.1:9' })],
  ['a resume answered at the wrong offset starts over', (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'));
    const stem = path.join(base, 'cache', rel.names.tarball.replace(/\.tar\.gz$/, ''));
    fs.mkdirSync(stem, { recursive: true });
    fs.writeFileSync(path.join(stem, `${rel.names.tarball}.part`), fs.readFileSync(path.join(rel.dir, rel.names.tarball)).subarray(0, 10));
    return online(f, rel.dir, base, { wrongRange: true }, { countTarball: true });
  }],
  ['an HTTPS redirect to HTTP', async (f, base) => {
    const real = globalThis.fetch;
    globalThis.fetch = async (url) => new Response(null, { status: 302, headers: { location: `http://${new URL(url).host}${new URL(url).pathname}` } });
    try {
      return await run(f, { ...CORE, cacheDir: path.join(base, 'cache'), api: 'https://api.invalid', web: 'https://web.invalid', token: null, attest: async () => ({ result: 'verified' }) });
    } finally {
      globalThis.fetch = real;
    }
  }],
  ['an API redirect to another origin gets no token', async (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'));
    const other = await serveRelease(rel.dir);
    const api = await serveRelease(rel.dir, { redirectApi: other.url });
    try {
      const r = await run(f, { ...CORE, cacheDir: path.join(base, 'cache'), api: api.url, web: other.url, token: 'not-a-real-token', attest: async () => ({ result: 'verified' }), idleMs: 5000 });
      return { ...r, tokenToApi: api.requests.every((q) => q.auth), tokenElsewhere: other.requests.some((q) => q.auth) };
    } finally {
      await api.close();
      await other.close();
    }
  }],
  ['the tag is not on main', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, { compare: 'diverged' })],
  ['the tag is ahead of main', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, { compare: 'ahead' })],
  ['no asset for this platform', (f, base) => online(f, makeRelease(path.join(base, 'rel'), { platform: 'plan9', arch: 'mips' }).dir, base)],
  ['the rate limit', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, { rateLimit: true })],
  ['another owner', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, {}, { opts: { repo: 'Someone/dodd' } })],
  ['the manifest names another commit', (f, base) => online(f, makeRelease(path.join(base, 'rel'), { commit: 'b'.repeat(40) }).dir, base)],
  ['the inner manifest differs', (f, base) => online(f, makeRelease(path.join(base, 'rel'), { innerManifest: '{}' }).dir, base)],
  ['a file the manifest does not list', (f, base) => {
    const extra = Buffer.from('x');
    return online(f, makeRelease(path.join(base, 'rel'), { extra: [entry({ name: 'extra.txt', data: extra })] }).dir, base);
  }],
  ['a gzip bomb', (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'), { files: { 'a.txt': 'small' }, links: [] });
    const bomb = zlib.gzipSync(Buffer.alloc(64 * 2 ** 20));
    fs.writeFileSync(path.join(rel.dir, rel.names.tarball), bomb);
    rewriteSums(rel, bomb);
    return online(f, rel.dir, base);
  }],
  ['the attestation is rejected', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, {}, { attest: async () => ({ result: 'failed', reason: 'no matching attestation' }) })],
  ['no gh: GitHub lists the build', (f, base) => withoutGh(f, base, (rel) => [attestation(rel)])],
  ['no gh: GitHub lists no build', (f, base) => withoutGh(f, base, () => 404)],
  ['no gh: GitHub lists the build of another workflow', (f, base) => withoutGh(f, base, (rel) => [attestation(rel, (b) => { b.externalParameters.workflow.path = '.github/workflows/other.yml'; })])],
  ['no gh: GitHub lists the build of another commit', (f, base) => withoutGh(f, base, (rel) => [attestation({ ...rel, commit: 'c'.repeat(40) })])],
  ['no gh: GitHub lists the build in an unknown form', (f, base) => withoutGh(f, base, () => [{ bundle_url: 'https://example.org/x' }])],
  ['no gh: GitHub gives no answer', (f, base) => withoutGh(f, base, () => 500)],
  ['required policy without gh', (f, base) => online(f, makeRelease(path.join(base, 'rel')).dir, base, {}, { attest: async () => ({ result: 'not-checked' }), opts: { policy: 'required' } })],
  ['required policy: the list is not enough', (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'));
    return online(f, rel.dir, base, { attestations: [attestation(rel)] }, { attest: async () => ({ result: 'not-checked' }), opts: { policy: 'required' } });
  }],
  ['an offline folder', (f, base) => run(f, { ...CORE, from: makeRelease(path.join(base, 'rel')).dir, cacheDir: path.join(base, 'cache') })],
  ['an offline folder without SHA256SUMS', (f, base) => {
    const rel = makeRelease(path.join(base, 'rel'));
    fs.rmSync(path.join(rel.dir, 'SHA256SUMS'));
    return run(f, { ...CORE, from: rel.dir, cacheDir: path.join(base, 'cache') });
  }],
  ['an offline folder with two releases', (f, base) => {
    const dir = path.join(base, 'rel');
    makeRelease(dir);
    fs.copyFileSync(path.join(dir, `dodd-core-0.61.0-${HOST.platform}-${HOST.arch}.tar.gz`), path.join(dir, `dodd-core-0.62.0-${HOST.platform}-${HOST.arch}.tar.gz`));
    return run(f, { ...CORE, from: dir, cacheDir: path.join(base, 'cache') });
  }],
];

function rewriteSums(rel, gz) {
  const sums = path.join(rel.dir, 'SHA256SUMS');
  const sum = crypto.createHash('sha256').update(gz).digest('hex');
  fs.writeFileSync(sums, fs.readFileSync(sums, 'utf8').replace(/^[0-9a-f]{64}(?=  dodd-core-[^\n]*\.tar\.gz$)/m, sum));
}

/** Run one case in a fresh temp folder and remove it afterwards. */
export async function runCase(fetchRelease, fn) {
  const base = tmpDir('fetch');
  try {
    return await fn(fetchRelease, base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

export const EXPECTED_FILES = [...Object.keys(coreFiles()), 'dodd-release.json'].sort();
export { CORE_LINKS };
