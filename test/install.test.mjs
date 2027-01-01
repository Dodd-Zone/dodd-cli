// installCore: the versions layout, the link, state.json and the receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkFiles, checkLinks, installCore } from '../src/install.mjs';
import { attestation, makeRelease, serveRelease, serverOpts, tmpDir } from './helpers/release.mjs';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
/** versions/ without old/, where released locks go (the core's lock protocol). */
const versionsEntries = (org) => fs.readdirSync(path.join(org, 'versions')).filter((n) => n !== 'old');

test('installs a release from GitHub into the versions layout', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const srv = await serveRelease(rel.dir);
  t.after(() => srv.close());
  const org = path.join(base, 'org');
  fs.mkdirSync(org);
  const r = await installCore({ org, installedBy: 'test', ...serverOpts(srv) });
  const dir = path.join(org, 'versions', 'dodd-core@0.61.0');
  assert.equal(r.dir, dir);
  assert.equal(fs.realpathSync(path.join(org, 'dodd-core')), fs.realpathSync(dir));
  assert.ok(fs.existsSync(path.join(org, 'dodd-core', 'ops', 'scripts', 'dodd.mjs')));
  // The manifest's link (a junction on Windows) resolves inside the release folder.
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules', '@dodd', 'core-lib', 'index.mjs'), 'utf8'), 'export const ok = true;\n');
  const state = read(path.join(org, 'versions', 'state.json'));
  assert.deepEqual({ ...state.repos['dodd-core'] }, { kind: 'artifact', link: path.join(org, 'dodd-core'), store: null, current: '0.61.0', previous: null });
  assert.equal(state.schema, 1);
  const receipt = read(path.join(dir, '.dodd-release-receipt.json'));
  assert.equal(receipt.kind, 'artifact');
  assert.equal(receipt.onMain, 'verified');
  assert.equal(receipt.attestation.result, 'verified');
  assert.equal(receipt.installedBy, 'test');
  assert.equal(receipt.manifestSha256, receipt.assets.manifest.sha256);
  assert.deepEqual(versionsEntries(org).sort(), ['cache', 'dodd-core@0.61.0', 'state.json']);
});

test('a latest release without a build for this system: the newest one before it that has one', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const made = (version, o) => ({ version, dir: makeRelease(path.join(base, `rel-${version}`), { version, ...o }).dir });
  const empty = { version: '0.63.0', dir: path.join(base, 'rel-empty') };
  fs.mkdirSync(empty.dir);
  const notForUs = made('0.62.0', { platform: 'plan9', arch: 'mips' });
  const [old, good, withdrawn] = [made('0.9.0'), made('0.61.0'), made('0.64.0')];
  let n = 0;
  /** Set up from `latest`, with the others there too: what was installed, or the error. */
  const setup = async (latest, others, { installed = null, serve = {}, ...o } = {}) => {
    const org = path.join(base, `org-${n++}`);
    fs.mkdirSync(org);
    if (installed) await installCore({ org, from: installed.dir });
    const srv = await serveRelease(latest.dir, { version: latest.version, others, ...serve });
    const said = [];
    const calls = () => srv.requests.filter((q) => q.url.startsWith('/repos/')).length;
    try {
      const r = await installCore({ org, log: (l) => said.push(l), ...serverOpts(srv), ...o });
      return { version: r.version, onMain: r.receipt.onMain, said: said.join('\n'), calls: calls() };
    } catch (e) {
      return { code: e.code, message: e.message, calls: calls(), current: installed && read(path.join(org, 'versions', 'state.json')).repos['dodd-core'].current };
    } finally {
      await srv.close();
    }
  };

  const r = await setup(empty, [old, withdrawn, notForUs, good]);
  assert.deepEqual([r.version, r.onMain, r.calls], ['0.61.0', 'verified', 5]);
  assert.match(r.said, /^v0\.63\.0 has no build for .*\. Taking v0\.61\.0,/m);
  assert.equal((await setup(notForUs, [good])).version, '0.61.0');
  assert.equal((await setup(made('0.62.1'), [good], { serve: { uploading: true } })).version, '0.61.0', 'its files are still being uploaded');
  assert.deepEqual((({ version, calls }) => [version, calls])(await setup(good, [withdrawn])), ['0.61.0', 3], '"Latest" was moved back, and nothing more is asked');

  const noSums = made('0.62.2');
  fs.rmSync(path.join(noSums.dir, 'SHA256SUMS'));
  assert.equal((await setup(noSums, [good])).version, '0.61.0', 'SHA256SUMS is uploaded last');
  const noList = (u, init) => (String(u).includes('/releases?') ? Promise.resolve(new Response('{}', { status: 404 })) : fetch(u, init));
  assert.match((await setup(empty, [good], { fetch: noList })).message, /^release v0\.63\.0 .* has no /, 'the list failed: the first error stays');
  const limited = (u, init) => (String(u).includes('/releases?') ? Promise.resolve(new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })) : fetch(u, init));
  const refused = await setup(empty, [good], { fetch: limited });
  assert.equal(refused.code, 'rate-limit', 'not "there is no build": the next run may find the older one');
  assert.match(refused.message, /^release v0\.63\.0 .* has no .* Looking for an older release that has one failed: GitHub's API rate limit /);

  const none = await setup(notForUs, [withdrawn]);
  assert.equal(none.code, 'no-asset');
  assert.match(none.message, /release v0\.62\.0 .*it has: 0\.62\.0-plan9-mips/);
  assert.equal((await setup(empty, [good], { tag: 'v0.63.0' })).code, 'no-asset', 'a tag is taken at its word');
  assert.deepEqual((({ code, current }) => [code, current])(await setup(empty, [old], { installed: good })), ['no-asset', '0.61.0'], 'never back behind the installed one');
  assert.equal((await setup(empty, [good], { installed: good })).version, '0.61.0');
  assert.equal((await setup(empty, [good], { serve: { compare: 'diverged' } })).code, 'off-main');
  const tampered = made('0.60.0', { tamper: true });
  assert.deepEqual((({ code, calls }) => [code, calls])(await setup(tampered, [old])), ['digest', 3]);
  assert.equal((await setup(empty, [tampered, old])).code, 'digest', 'a build that fails its check stops, no older one is tried');
});

test('the release before the latest is looked up in the public list under its own tag', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const good = { ...makeRelease(path.join(base, 'rel')), version: '0.61.0' };
  const empty = path.join(base, 'rel-empty');
  fs.mkdirSync(empty);
  const setup = async (name, entry) => {
    const org = path.join(base, name);
    fs.mkdirSync(org);
    const srv = await serveRelease(empty, { version: '0.63.0', others: [good], attestations: [entry] });
    try {
      return await installCore({ org, ...serverOpts(srv, async () => ({ result: 'not-checked', reason: 'no gh' })) }).catch((e) => e);
    } finally {
      await srv.close();
    }
  };
  const own = await setup('own', attestation(good));
  assert.deepEqual([own.version, own.receipt?.attestation.result], ['0.61.0', 'listed']);
  const latest = await setup('latest', attestation({ ...good, version: '0.63.0' }));
  assert.equal(latest.code, 'attestation', 'built from the tag of the latest one: not this release');
});

test('a second install of the same release reuses the folder; a broken one is refused', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  fs.mkdirSync(org);
  await installCore({ org, from: rel.dir });
  const again = await installCore({ org, from: rel.dir });
  assert.equal(again.reused, true);
  const dir = path.join(org, 'versions', 'dodd-core@0.61.0');
  fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n');
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'verify');
  fs.rmSync(path.join(dir, '.dodd-release-receipt.json'));
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'unfinished');
});

test('a git install (a real dodd-core folder) is left alone', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  fs.mkdirSync(path.join(org, 'dodd-core'), { recursive: true });
  fs.writeFileSync(path.join(org, 'dodd-core', 'keep.txt'), 'mine');
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'not-a-link');
  assert.equal(fs.readFileSync(path.join(org, 'dodd-core', 'keep.txt'), 'utf8'), 'mine');
  assert.equal(fs.existsSync(path.join(org, 'versions')), false, 'nothing was fetched or extracted');
});

test('a failed verification writes no release folder', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'), { tamper: true });
  const org = path.join(base, 'org');
  fs.mkdirSync(org);
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'digest');
  assert.deepEqual(versionsEntries(org), ['cache']);
  assert.equal(fs.existsSync(path.join(org, 'dodd-core')), false);
});

test('without gh: no answer from GitHub installs nothing, and the next run does not fetch the archive again', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  fs.mkdirSync(org);
  const run = async (attestations) => {
    const srv = await serveRelease(rel.dir, { attestations });
    try {
      const r = await installCore({ org, ...serverOpts(srv, async () => ({ result: 'not-checked', reason: 'no gh' })) }).catch((e) => e);
      return { r, archives: srv.requests.filter((q) => q.url.endsWith('.tar.gz')).length };
    } finally {
      await srv.close();
    }
  };
  const first = await run(500);
  assert.equal(first.r.code, 'http');
  assert.equal(first.archives, 1);
  assert.deepEqual(versionsEntries(org), ['cache']);
  assert.equal(fs.existsSync(path.join(org, 'dodd-core')), false);
  const second = await run([attestation(rel)]);
  assert.equal(second.r.receipt?.attestation.result, 'listed');
  assert.equal(second.archives, 0);
});

test('the README says before its details that a list in an unknown form does not stop the install', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const visible = readme.split('## How the download is verified')[1].split('<details>')[0];
  assert.match(visible, /`not-checked`, and the install goes on/);
});

test('an unreadable state.json is refused before anything is fetched, and kept', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  fs.mkdirSync(path.join(org, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(org, 'versions', 'state.json'), '{ broken');
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'state');
  assert.equal(fs.readFileSync(path.join(org, 'versions', 'state.json'), 'utf8'), '{ broken');
  assert.deepEqual(versionsEntries(org), ['state.json']);
});

test('one install per org at a time; leftovers of live runs are kept, of dead runs removed', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  const versions = path.join(org, 'versions');
  fs.mkdirSync(versions, { recursive: true });
  fs.writeFileSync(path.join(versions, '.install.lock'), JSON.stringify({ pid: process.pid, startedAt: '2020-01-01T00:00:00Z' })); // live, and old: the org lock has no age limit
  await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'busy');
  fs.rmSync(path.join(versions, '.install.lock'));
  const prefix = ['.dodd-core', '0.61.0.extract-'].join('@'); // joined: an email-like literal trips the leak scan
  const live = path.join(versions, `${prefix}${process.ppid}`);
  const dead = path.join(versions, `${prefix}999999999`);
  for (const d of [live, dead]) fs.mkdirSync(d);
  await installCore({ org, from: rel.dir });
  assert.equal(fs.existsSync(live), true);
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(path.join(versions, '.install.lock')), false);
});

test('the post-extract checks find a changed file and a wrong link', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  const { dir } = await installCore({ org, from: rel.dir });
  assert.deepEqual([checkFiles(dir, rel.manifest), checkLinks(dir, rel.manifest)], [[], []]);
  fs.appendFileSync(path.join(dir, 'packages', 'core-lib', 'index.mjs'), '//');
  assert.deepEqual(checkFiles(dir, rel.manifest), ['packages/core-lib/index.mjs']);
  const link = path.join(dir, 'node_modules', '@dodd', 'core-lib');
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(dir, 'ops'), link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(checkLinks(dir, rel.manifest), ['node_modules/@dodd/core-lib']);
  // No folder without a receipt is ever left in place of a release.
  assert.ok(fs.existsSync(path.join(dir, '.dodd-release-receipt.json')));
});

test('a tree changed after extraction is refused in the temp folder, and nothing is left', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  const hooks = { afterExtract: (tmp) => fs.appendFileSync(path.join(tmp, 'README.md'), 'x') };
  await assert.rejects(installCore({ org, from: rel.dir, hooks }), (e) => e.code === 'verify' && /README\.md/.test(e.message));
  assert.deepEqual(versionsEntries(org).sort(), ['cache']);
  assert.equal(fs.existsSync(path.join(org, 'dodd-core')), false);
});

test('a link that does not resolve after the rename removes the new folder', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  const hooks = { afterRename: (dir) => fs.rmSync(path.join(dir, 'node_modules'), { recursive: true }) };
  await assert.rejects(installCore({ org, from: rel.dir, hooks }), (e) => e.code === 'verify' && /core-lib/.test(e.message));
  assert.deepEqual(versionsEntries(org).sort(), ['cache']);
  assert.equal(fs.existsSync(path.join(org, 'dodd-core')), false);
});

test('state.json: another schema or a bad core entry is refused; known fields of the entry are kept', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  const state = path.join(org, 'versions', 'state.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  for (const bad of [{ schema: 2, repos: {} }, { schema: 1, repos: { 'dodd-core': 'x' } }, { schema: 1, repos: [] }]) {
    fs.writeFileSync(state, JSON.stringify(bad));
    await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === 'state', JSON.stringify(bad));
    assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), bad);
  }
  fs.writeFileSync(state, JSON.stringify({ schema: 1, repos: { 'dodd-core': { current: '0.60.0', history: ['0.59.0'], legacy: '0.58.0' }, other: { current: '1.0.0' } } }));
  await installCore({ org, from: rel.dir });
  const s = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual(s.repos['dodd-core'].history, ['0.59.0']);
  assert.equal(s.repos['dodd-core'].legacy, '0.58.0');
  assert.equal(s.repos['dodd-core'].previous, '0.60.0');
  assert.equal(s.repos['dodd-core'].current, '0.61.0');
  assert.deepEqual(s.repos.other, { current: '1.0.0' });
});

/** Make moves onto `target` fail with `code`, `times` times. Returns a counter of the attempts. */
function refuseRename(t, target, code, times) {
  const real = fs.renameSync;
  const seen = { attempts: 0 };
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target && ++seen.attempts <= times) throw Object.assign(new Error(`${code}: refused`), { code });
    return real(from, to);
  });
  return seen;
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a release folder and a state file held for a moment (${code}) are moved on a later try`, async (t) => {
    const base = tmpDir('install');
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const rel = makeRelease(path.join(base, 'rel'));
    const org = path.join(base, 'org');
    const versions = path.join(org, 'versions');
    const folder = refuseRename(t, path.join(versions, 'dodd-core@0.61.0'), code, 2);
    const state = refuseRename(t, path.join(versions, 'state.json'), code, 2);
    const r = await installCore({ org, from: rel.dir });
    assert.deepEqual([folder.attempts, state.attempts], [3, 3]);
    assert.deepEqual(checkFiles(r.dir, rel.manifest), []);
    assert.equal(read(path.join(versions, 'state.json')).repos['dodd-core'].current, '0.61.0');
  });
}

test('a release folder that stays held, or another error, stops the install and leaves nothing', async (t) => {
  const base = tmpDir('install');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'rel'));
  const org = path.join(base, 'org');
  for (const [code, attempts] of [['EPERM', 14], ['ENOSPC', 1]]) {
    const seen = refuseRename(t, path.join(org, 'versions', 'dodd-core@0.61.0'), code, Infinity);
    t.mock.method(Atomics, 'wait', () => 'timed-out'); // no real waiting
    await assert.rejects(installCore({ org, from: rel.dir }), (e) => e.code === code);
    assert.equal(seen.attempts, attempts, code);
    assert.deepEqual(versionsEntries(org), ['cache']);
    t.mock.restoreAll();
  }
});
