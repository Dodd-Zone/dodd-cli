// Test fixtures: a fake core release (tarball, manifest asset, SHA256SUMS) built from a
// small tree, and a local HTTP server that answers like the GitHub API and release
// downloads for it. Nothing here touches the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { entry, gzip, tar } from './tar.mjs';

export const REPO = 'Dodd-Zone/dodd';
export const COMMIT = '0123456789abcdef0123456789abcdef01234567';
export const HOST = { platform: process.platform, arch: process.arch };
const AVOID_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080, 38472, 38473, 38474, 38475]);
export const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const byPath = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/** A core entry point that records how it was called (FAKE_CORE_OUT) and exits with FAKE_CORE_EXIT. */
export const FAKE_DODD_MJS = `import fs from 'node:fs';
const out = process.env.FAKE_CORE_OUT;
if (out) fs.appendFileSync(out, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), by: process.env.DODD_SETUP_INSTALLED_BY ?? null, home: process.env.DODD_HOME ?? null, jarvis: process.env.JARVIS_HOME ?? null, core: process.env.DODD_CORE ?? null }) + '\\n');
process.exitCode = Number(process.env.FAKE_CORE_EXIT ?? 0);
`;

export function coreFiles() {
  return {
    'ops/scripts/dodd.mjs': FAKE_DODD_MJS,
    'ops/scripts/lib/action-registry.json': `${JSON.stringify({ actions: { start: 'start.mjs', setup: 'setup.mjs' } })}\n`,
    'packages/core-lib/package.json': '{ "name": "@dodd/core-lib" }\n',
    'packages/core-lib/index.mjs': 'export const ok = true;\n',
    'README.md': '# fixture core\n',
  };
}
export const CORE_LINKS = [{ path: 'node_modules/@dodd/core-lib', target: '../../packages/core-lib', type: 'dir' }];

export const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dodd-cli-${tag}-`));

/**
 * Write a release into `dir`. Options: version, platform, arch, files, links, commit,
 * and hostile changes: extra (more tar blocks), innerManifest (other bytes inside the
 * tarball), tamper (change the tarball after the sums are written), sums (other text).
 */
export function makeRelease(dir, o = {}) {
  const { version = '0.61.0', platform = HOST.platform, arch = HOST.arch, files = coreFiles(), links = CORE_LINKS, commit = COMMIT } = o;
  fs.mkdirSync(dir, { recursive: true });
  const list = Object.entries(files).map(([p, c]) => {
    const data = Buffer.from(c);
    return { path: p, mode: p.endsWith('.mjs') && c.startsWith('#!') ? '0755' : '0644', size: data.length, sha256: sha(data), data };
  }).sort(byPath);
  const artifact = platform ? `dodd-core-${version}-${platform}-${arch}.tar.gz` : `dodd-core-${version}.tar.gz`;
  const manifest = {
    schema: 'dodd.release/1', kind: 'core', name: 'dodd-core', repo: REPO, version, tag: `v${version}`, commit,
    sourceDateEpoch: 1765843200, platform, arch, node: { version: '24.0.0', abi: '137' }, buildId: null, artifact,
    links: [...links].sort(byPath), native: [], pruned: [],
    files: list.map(({ path: p, mode, size, sha256 }) => ({ path: p, mode, size, sha256 })),
    totals: { files: list.length, bytes: list.reduce((n, f) => n + f.size, 0) },
  };
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const blocks = [entry({ name: 'dodd-release.json', data: o.innerManifest ?? manifestBuf }), ...list.map((f) => entry({ name: f.path, data: f.data })), ...(o.extra ?? [])];
  const gz = gzip(tar(...blocks));
  const names = { tarball: artifact, manifest: artifact.replace(/\.tar\.gz$/, '.dodd-release.json') };
  fs.writeFileSync(path.join(dir, names.tarball), gz);
  fs.writeFileSync(path.join(dir, names.manifest), manifestBuf);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), o.sums ?? `${sha(gz)}  ${names.tarball}\n${sha(manifestBuf)}  ${names.manifest}\n`);
  if (o.tamper) fs.writeFileSync(path.join(dir, names.tarball), Buffer.concat([gz, Buffer.from('x')]));
  return { dir, names, manifest, manifestBuf, version, commit };
}

/** An entry of GitHub's list of attestations for a release of makeRelease. `change` gets the statement and makes it a wrong one. */
export function attestation(rel, change = () => {}) {
  const [home, ref] = [`https://github.com/${REPO}`, `refs/tags/v${rel.version}`];
  const s = {
    predicateType: 'https://slsa.dev/provenance/v1',
    subject: [{ name: rel.names.tarball, digest: { sha256: sha(fs.readFileSync(path.join(rel.dir, rel.names.tarball))) } }],
    predicate: { buildDefinition: {
      externalParameters: { workflow: { ref, repository: home, path: '.github/workflows/release-artifacts.yml' } },
      internalParameters: { github: { runner_environment: 'github-hosted' } },
      resolvedDependencies: [{ uri: `git+${home}@${ref}`, digest: { gitCommit: rel.commit } }],
    } },
  };
  change(s.predicate.buildDefinition, s);
  return { bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(s)).toString('base64') } } };
}

/**
 * Serve `dir` (a release made by makeRelease) like GitHub. Options: version, commit,
 * compare (the compare API status, default behind), rateLimit, digests (report asset
 * digests, default true), and hostile answers: wrongDigest (report a wrong digest for the
 * tarball), wrongRange (answer a resume at the wrong offset), assetBase (another origin
 * in the asset URLs), redirectApi (answer API calls with a redirect to that origin),
 * attestations (GitHub's list for the tarball, or a status in its place; default: none, a 404).
 * others: more releases, [{ dir, version }], with `version` as the latest one; uploading: its files are not complete yet.
 * Returns { url, close, requests }; each request records whether it carried a token.
 */
export async function serveRelease(dir, o = {}) {
  const { version = '0.61.0', commit = COMMIT, compare = 'behind', rateLimit = false, digests = true, repo = REPO, wrongDigest = false, wrongRange = false, assetBase = null, redirectApi = null, attestations = 404, others = [], uploading = false } = o;
  const releases = new Map([{ dir, version }, ...others].map((r) => [`v${r.version}`, r.dir]));
  const requests = [];
  const server = http.createServer((req, res) => {
    res.shouldKeepAlive = false;
    requests.push({ url: req.url, auth: !!req.headers.authorization });
    const json = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname);
    if (p.startsWith('/repos/')) {
      if (redirectApi) {
        res.writeHead(302, { location: `${redirectApi}${req.url}` });
        return res.end();
      }
      if (rateLimit) return json(403, { message: 'rate limit' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1765850000' });
      const release = (tag) => {
        const assets = fs.readdirSync(releases.get(tag)).map((name) => {
          const buf = fs.readFileSync(path.join(releases.get(tag), name));
          const digest = wrongDigest && name.endsWith('.tar.gz') ? 'e'.repeat(64) : sha(buf);
          return { name, size: buf.length, state: uploading && tag === `v${version}` ? 'starter' : 'uploaded', browser_download_url: `${assetBase ?? origin}/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`, ...(digests ? { digest: `sha256:${digest}` } : {}) };
        });
        return { tag_name: tag, draft: false, assets };
      };
      if (p === `/repos/${repo}/releases/latest`) return json(200, release(`v${version}`));
      if (p === `/repos/${repo}/releases`) return json(200, [...releases.keys()].map(release));
      const tag = p.slice(p.lastIndexOf('/') + 1);
      if (p === `/repos/${repo}/releases/tags/${tag}` && releases.has(tag)) return json(200, release(tag));
      if (p === `/repos/${repo}/git/ref/tags/${tag}` && releases.has(tag)) return json(200, { object: { type: 'commit', sha: commit } });
      // refs/heads/main is what the CLI asks; the bare name is what older cores ask.
      if (p === `/repos/${repo}/compare/refs/heads/main...${commit}` || p === `/repos/${repo}/compare/main...${commit}`) return json(200, { status: compare, merge_base_commit: { sha: compare === 'diverged' ? 'f'.repeat(40) : commit } });
      const asked = new RegExp(`^/repos/${repo}/attestations/sha256:([0-9a-f]{64})$`).exec(p)?.[1];
      if (asked && typeof attestations === 'number') return json(attestations, { message: 'no list' });
      if (asked && [...releases.values()].some((from) => fs.readdirSync(from).some((n) => n.endsWith('.tar.gz') && sha(fs.readFileSync(path.join(from, n))) === asked))) return json(200, { attestations });
      return json(404, { message: 'Not Found' });
    }
    const [, from, asset] = p.startsWith(`/${repo}/releases/download/`) ? /\/download\/([^/]+)\/([^/]+)$/.exec(p) ?? [] : [];
    if (releases.has(from)) {
      const file = path.join(releases.get(from), asset);
      if (!fs.existsSync(file)) return json(404, {});
      const buf = fs.readFileSync(file);
      const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
      if (m) {
        const start = wrongRange ? 0 : Number(m[1]);
        res.writeHead(206, { 'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}`, 'content-length': buf.length - start });
        return res.end(buf.subarray(start));
      }
      res.writeHead(200, { 'content-length': buf.length });
      return res.end(buf);
    }
    json(404, {});
  });
  // fetch() refuses the WHATWG "bad ports" (6665-6669 and others), which an ephemeral port
  // can land on; the dashboard's ports are never used. Listen again until the port is usable.
  for (;;) {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    if (!AVOID_PORTS.has(server.address().port)) break;
    await new Promise((ok) => server.close(ok));
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Close every connection too: fetch() pools them, and a later server on the same port
  // must never be answered by this one.
  return { url: origin, requests, close: () => new Promise((ok) => { server.close(ok); server.closeAllConnections(); }) };
}

/** Options that point fetchRelease at a fixture server, with gh replaced by `attest`. */
export const serverOpts = (srv, attest = async () => ({ result: 'verified' })) => ({ api: srv.url, web: srv.url, token: null, attest, idleMs: 5000 });
