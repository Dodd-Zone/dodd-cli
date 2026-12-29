// The verifier copy against a local fixture server (no network): the order of trust is
// release -> tag commit on main -> SHA256SUMS -> manifest -> attestation -> archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchRelease, findGh, ghAttest, lockFileFor, parseSums } from '../src/verify/fetch.mjs';
import { EXPECTED_FILES, FETCH_CASES, runCase } from './helpers/fetch-cases.mjs';
import { HOST, makeRelease, serveRelease, serverOpts, tmpDir } from './helpers/release.mjs';

const CORE = { repo: 'Dodd-Zone/dodd', name: 'dodd-core', platform: HOST.platform, arch: HOST.arch };

/** What each shared case must give: true (verified) or the FetchError code. */
const EXPECT = {
  'a good release': true,
  'a good release, latest and by tag agree': true,
  'the tarball changed after the sums': 'digest',
  'the API digest disagrees with SHA256SUMS': 'digest',
  'the API digest is wrong, SHA256SUMS right': 'digest',
  'an asset URL on another origin': 'untrusted',
  'a resume answered at the wrong offset starts over': true,
  'an HTTPS redirect to HTTP': 'untrusted',
  'an API redirect to another origin gets no token': true,
  'the tag is not on main': 'off-main',
  'the tag is ahead of main': 'off-main',
  'no asset for this platform': 'no-asset',
  'the rate limit': 'rate-limit',
  'another owner': 'untrusted',
  'the manifest names another commit': 'manifest',
  'the inner manifest differs': 'manifest',
  'a file the manifest does not list': 'manifest',
  'a gzip bomb': 'oversize',
  'the attestation is rejected': 'attestation',
  'no gh: GitHub lists the build': true,
  'no gh: GitHub lists no build': 'attestation',
  'no gh: GitHub lists the build of another workflow': 'attestation',
  'no gh: GitHub lists the build of another commit': 'attestation',
  'no gh: GitHub lists the build in an unknown form': true,
  'no gh: GitHub gives no answer': 'http',
  'required policy without gh': 'attestation',
  'required policy: the list is not enough': 'attestation',
  'an offline folder': true,
  'an offline folder without SHA256SUMS': 'sums',
  'an offline folder with two releases': 'ambiguous',
};

test('every shared case has an expectation', () => assert.deepEqual(FETCH_CASES.map(([n]) => n).sort(), Object.keys(EXPECT).sort()));

for (const [name, fn] of FETCH_CASES) {
  test(`fetchRelease: ${name}`, async () => {
    const r = await runCase(fetchRelease, fn);
    if (EXPECT[name] === true) {
      assert.equal(r.ok, true, r.message);
      assert.deepEqual(r.files, EXPECTED_FILES);
      assert.equal(r.receipt.version, '0.61.0');
      if ('tarballGets' in r) assert.equal(r.tarballGets, 2, 'the bad resume, then a fresh download');
      if ('tokenToApi' in r) assert.deepEqual([r.tokenToApi, r.tokenElsewhere], [true, false], 'the token goes to the API origin only');
    } else assert.equal(r.code, EXPECT[name], r.message ?? JSON.stringify(r));
  });
}

test('the receipt records how each fact was checked', async () => {
  const online = await runCase(fetchRelease, FETCH_CASES.find(([n]) => n === 'a good release')[1]);
  assert.equal(online.receipt.source, 'github');
  assert.equal(online.receipt.onMain, 'verified');
  assert.deepEqual(online.receipt.attestation, { policy: 'advisory', result: 'verified' });
  const offline = await runCase(fetchRelease, FETCH_CASES.find(([n]) => n === 'an offline folder')[1]);
  assert.equal(offline.receipt.source, 'folder');
  assert.equal(offline.receipt.onMain, 'not-checked-offline');
  assert.equal(offline.receipt.attestation.result, 'not-checked');
  const noGh = async (name) => (await runCase(fetchRelease, FETCH_CASES.find(([n]) => n === `no gh: GitHub lists the build${name}`)[1])).receipt.attestation;
  const listed = await noGh('');
  assert.equal(listed.result, 'listed');
  assert.match(listed.reason, /^gh is not installed; .*the signature was not checked$/);
  assert.equal((await noGh(' in an unknown form')).result, 'not-checked');
});

test('the rate-limit message says what to do', async () => {
  const r = await runCase(fetchRelease, FETCH_CASES.find(([n]) => n === 'the rate limit')[1]);
  assert.match(r.message, /gh auth login|GH_TOKEN/);
  assert.match(r.message, /--from/);
});

test('SHA256SUMS lines are strict', () => {
  assert.equal(parseSums(`${'a'.repeat(64)}  x.tar.gz\n`).get('x.tar.gz'), 'a'.repeat(64));
  assert.throws(() => parseSums(`${'a'.repeat(64)}  ../x.tar.gz\n`), /malformed/);
  assert.throws(() => parseSums(`${'a'.repeat(64)}  x\n${'b'.repeat(64)}  x\n`), /two digests/);
});

test('on-main is checked against refs/heads/main, never a bare name', async (t) => {
  const base = tmpDir('fetch');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const srv = await serveRelease(rel.dir);
  t.after(() => srv.close());
  await fetchRelease({ ...CORE, cacheDir: path.join(base, 'cache'), ...serverOpts(srv) });
  const compares = srv.requests.filter((r) => r.url.includes('/compare/')).map((r) => r.url.split('?')[0]);
  assert.deepEqual(compares, [`/repos/Dodd-Zone/dodd/compare/refs/heads/main...${rel.commit}`]);
});

test('a failed run leaves no receipt and no rejected files; a good run after it works', async (t) => {
  const base = tmpDir('fetch');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cacheDir = path.join(base, 'cache');
  const good = makeRelease(path.join(base, 'good'));
  const first = await fetchRelease({ ...CORE, from: good.dir, cacheDir });
  assert.ok(fs.existsSync(path.join(first.dir, 'receipt.json')));
  // Same names, other bytes: the attestation now fails after the digests passed.
  const srv = await serveRelease(good.dir);
  t.after(() => srv.close());
  await assert.rejects(fetchRelease({ ...CORE, cacheDir, ...serverOpts(srv, async () => ({ result: 'failed', reason: 'x' })) }), (e) => e.code === 'attestation');
  const left = fs.readdirSync(first.dir);
  assert.ok(!left.includes('receipt.json'), `no receipt after a failed run: ${left}`);
  assert.ok(!left.includes(good.names.tarball), `the rejected tarball is gone: ${left}`);
  const again = await fetchRelease({ ...CORE, cacheDir, ...serverOpts(srv) });
  assert.equal(again.receipt.attestation.result, 'verified');
});

test('a download folder is locked for the whole run', async (t) => {
  const base = tmpDir('fetch');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const cacheDir = path.join(base, 'cache');
  const lock = lockFileFor(cacheDir, rel.names.tarball.replace(/\.tar\.gz$/, ''));
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); // a live process holds it
  await assert.rejects(fetchRelease({ ...CORE, from: rel.dir, cacheDir }), (e) => e.code === 'busy');
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999, startedAt: new Date().toISOString() })); // a dead one: taken over
  const r = await fetchRelease({ ...CORE, from: rel.dir, cacheDir });
  assert.equal(r.receipt.version, '0.61.0');
  assert.equal(fs.existsSync(lock), false);
});

test('gh: only a missing, too old or signed-out gh is not-checked; anything gh did not finish is failed', () => {
  const fake = (help, verify) => (cmd, args, opts) => {
    assert.equal(opts.env.GH_HOST, 'github.com');
    return args[2] === '--help' ? help : verify;
  };
  const run = (help, verify, token = 't') => ghAttest({ file: 'f', repo: 'Dodd-Zone/dodd', tag: 'v1.0.0', token, gh: 'fake-gh', run: fake(help, verify) });
  const helpOk = { status: 0, stdout: '  --source-ref string', stderr: '' };
  assert.equal(run({ error: { code: 'ENOENT' } }).result, 'not-checked');
  assert.equal(run({ status: 0, stdout: 'old help', stderr: '' }).result, 'not-checked');
  assert.equal(run(helpOk, null, null).result, 'not-checked');
  assert.equal(run(helpOk, { status: 0, stdout: '[{"verificationResult":{}}]' }).result, 'verified');
  assert.equal(run(helpOk, { error: { code: 'ETIMEDOUT' } }).result, 'failed');
  assert.equal(run(helpOk, { error: { code: 'ENOBUFS' } }).result, 'failed');
  assert.equal(run(helpOk, { status: 1, stdout: '', stderr: 'no attestations found' }).result, 'failed');
  assert.equal(run({ error: { code: 'ETIMEDOUT' } }).result, 'failed');
});

test('gh is found on PATH by absolute entries only, never in the current folder', (t) => {
  // Under the cwd, so that a relative PATH entry can reach it (a temp folder may be on another drive).
  const base = fs.mkdtempSync(path.join(process.cwd(), '.test-gh-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  fs.writeFileSync(path.join(base, name), '', { mode: 0o755 }); // executable: POSIX finds only those
  const key = process.platform === 'win32' ? 'Path' : 'PATH';
  const rel = path.relative(process.cwd(), base);
  assert.ok(!path.isAbsolute(rel));
  assert.equal(findGh({ env: { [key]: ['', '.', rel].join(path.delimiter) } }), null);
  assert.equal(findGh({ env: { [key]: [rel, base].join(path.delimiter) } }), path.join(base, name));
  assert.equal(findGh({ platform: 'win32', env: { PATH: '.;gh-dir' } }), null);
});
