// The `dodd` bin: argument handling, the org lookup, the forwarder, and a full
// rehearsal of `node ./bin/dodd.js setup --yes --from <fixture folder>` into a temp org.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { forwardEnv, gitNotice, parseSetup, takeOrg } from '../src/cli.mjs';
import { classifyOrg, readInstalls, recordInstall, resolveOrg } from '../src/org.mjs';
import { FAKE_DODD_MJS, makeRelease, tmpDir } from './helpers/release.mjs';

const BIN = fileURLToPath(new URL('../bin/dodd.js', import.meta.url));

function dodd(args, { home, cwd, out, exit, env: extra = {} } = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, FAKE_CORE_OUT: out ?? '', FAKE_CORE_EXIT: exit ?? '', ...extra };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: cwd ?? home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const calls = (out) => (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('--org is taken out of the forwarded arguments, also as --org=, never after --', () => {
  assert.deepEqual(takeOrg(['start', '--org', '/srv/dodd', '--port', '1']), { org: '/srv/dodd', rest: ['start', '--port', '1'] });
  assert.deepEqual(takeOrg(['--org=C:\\Users\\me\\dodd', 'doctor']), { org: 'C:\\Users\\me\\dodd', rest: ['doctor'] });
  assert.deepEqual(takeOrg(['run', '--', '--org', 'x']), { org: null, rest: ['run', '--', '--org', 'x'] });
  assert.throws(() => takeOrg(['start', '--org']), /needs a folder/);
  assert.throws(() => takeOrg(['--org', 'a', '--org', 'b']), /twice/);
  assert.deepEqual(parseSetup(['--yes', '--from', 'D:\\dl', '--tag', 'v0.61.0', '--no-start']),
    { org: null, yes: true, tag: 'v0.61.0', from: 'D:\\dl', pass: ['--no-start'] });
  assert.throws(() => parseSetup(['--tag', 'latest']), /not a v<X.Y.Z> tag/);
  assert.throws(() => parseSetup(['--ws', 'one', '--ws', 'two']), /--ws is given twice/);
});

test('setup knows its own options and those of the core by name; more goes after --', () => {
  const core = ['--name', 'Me', '--packs', 'none', '--sync', 'all', '--git', '--no-git', '--no-start'];
  assert.deepEqual(parseSetup(core).pass, core);
  assert.deepEqual(parseSetup(['--no-start', '--', '--new-in-core', 'x']).pass, ['--no-start', '--new-in-core', 'x']);
  for (const help of ['--help', '-h']) assert.deepEqual(parseSetup(['--yes', '--', help]), { help: true });
  for (const late of ['--org', '--ws', '--tag', '--from=x']) assert.throws(() => parseSetup(['--yes', '--', late, 'x']), /belongs before the `--`/);
  assert.throws(() => parseSetup(['--org', '-y']), /--org needs a value/);
  assert.throws(() => parseSetup(['--nmae', 'Me']), /unknown option --nmae: .*Did you mean --name\?/);
  assert.throws(() => parseSetup(['--yse']), /Did you mean --yes\?/);
  for (const none of ['--dry-run', '--port', '--core']) assert.throws(() => parseSetup([none]), (e) => e.message.includes(`unknown option ${none}`) && !/Did you mean/.test(e.message));
  assert.throws(() => parseSetup(['--tag=v0.61.0']), /Write it with a space: --tag <value>\./);
  assert.throws(() => parseSetup(['--yes=1']), /--yes takes no value\./);
});

test('setup names the install from source when the release has no build for this system', (t) => {
  const base = tmpDir('no-build');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const rel = makeRelease(path.join(base, 'downloads'), { platform: 'plan9', arch: 'mips' });
  const r = dodd(['setup', '--yes', '--from', rel.dir], { home });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /has no dodd-core-.*\(it has: 0\.61\.0-plan9-mips\)\. Install from source instead: https:/);
  assert.ok(!fs.existsSync(path.join(home, 'dodd', 'dodd-core')));
  // The wrong folder is no reason to install from source.
  const nothing = path.join(base, 'nothing');
  fs.mkdirSync(nothing);
  const wrong = dodd(['setup', '--yes', '--from', nothing], { home });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /--from .* has no dodd-core-/);
  assert.doesNotMatch(wrong.stderr, /Install from source/);
});

test('setup with something it does not know prints the help and does nothing', (t) => {
  const base = tmpDir('unknown');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'downloads'));
  const home = path.join(base, 'home');
  const out = path.join(base, 'calls.jsonl');
  // A setup that would go through: without the check each of these installs into this home.
  const good = ['--yes', '--from', rel.dir];
  const run = (args) => {
    fs.mkdirSync(home);
    const r = dodd(args, { home, out, env: { LOCALAPPDATA: path.join(home, 'local') } });
    const left = fs.readdirSync(home);
    fs.rmSync(home, { recursive: true, force: true });
    assert.deepEqual([left, calls(out)], [[], []], `${args.join(' ')} left something`);
    return r;
  };
  for (const [args, message] of [
    [['--helpp', ...good], /^dodd: unknown option --helpp: it is not valid for `dodd setup`\. Nothing was changed\. Did you mean --help\?\n/],
    [['-x', ...good], /^dodd: unknown option -x: /],
    [[...good, '--no-strat'], /^dodd: unknown option --no-strat: .* Did you mean --no-start\?\n/],
    [[...good, 'mydodd'], /^dodd: unexpected word mydodd: /],
    [[...good, '--plan'], /^dodd: unknown option --plan: /],
    [[...good, '--', 'mydodd'], /^dodd: unexpected word mydodd after the `--`: /],
    [[...good, '--', '--'], /^dodd: unexpected word -- after the `--`: /],
    [[...good, '--', '--new-in-core', 'x', '--', 'y'], /^dodd: unexpected word -- after the `--`: /],
    [[...good, '--sync', 'claude'], /^dodd: --sync takes claude-code, codex, antigravity, all or none, not claude\. /],
    [[...good, '--name', '  '], /^dodd: --name needs one non-empty line\. /],
    [[...good, '--name'], /^dodd: --name needs a value\. /],
  ]) {
    const r = run(['setup', ...args]);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, message);
    assert.match(r.stderr, /\n\ndodd setup \[options\]: [\s\S]*--no-start/);
    assert.equal(r.stdout, '');
  }
  for (const args of [['setup', '--help'], ['setup', '-h'], ['setup', ...good, '--help'], ['setup', '--nonsense', '--help'], ['setup', ...good, '--', '--help'], ['--org', path.join(home, 'org'), 'setup', '--help']]) {
    const r = run(args);
    assert.deepEqual([r.code, r.stderr], [0, ''], args.join(' '));
    assert.match(r.stdout, /^dodd setup \[options\]: /);
  }
});

test('the org comes from --org, then the recorded org holding the cwd, then the recorded default', (t) => {
  const base = tmpDir('org');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [a, b] = ['a', 'b'].map((n) => path.join(base, n));
  for (const o of [a, b]) fs.mkdirSync(path.join(o, 'dodd', 'content'), { recursive: true });
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  assert.equal(resolveOrg({ cwd: home, home }), null);
  recordInstall(home, { org: a, version: '0.61.0', kind: 'artifact' });
  assert.deepEqual(resolveOrg({ cwd: home, home }), { org: a, source: 'installs.json' });
  // b holds the cwd but is not recorded: the default wins.
  assert.deepEqual(resolveOrg({ cwd: path.join(b, 'dodd', 'content'), home }), { org: a, source: 'installs.json' });
  recordInstall(home, { org: b, version: '0.61.0', kind: 'artifact' });
  recordInstall(home, { org: a, version: '0.61.0', kind: 'artifact' }); // a is the default again
  assert.deepEqual(resolveOrg({ cwd: path.join(b, 'dodd', 'content'), home }), { org: b, source: 'cwd' });
  assert.deepEqual(resolveOrg({ explicit: b, cwd: home, home }), { org: b, source: '--org' });
  // One entry per org, also when Windows spells it in another case.
  if (process.platform === 'win32') recordInstall(home, { org: a.toUpperCase(), version: '0.62.0', kind: 'artifact' });
  assert.equal(readInstalls(home).installs.length, 2);
  // Fields the core's setup added survive a rewrite; entries that are not objects stay.
  const file = path.join(home, '.dodd', 'installs.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.installs.find((i) => i.org === b).workspace = path.join(b, 'dodd');
  rec.installs.push('junk');
  fs.writeFileSync(file, JSON.stringify(rec));
  recordInstall(home, { org: b, version: '0.62.0', kind: 'artifact' });
  const after = readInstalls(home).installs;
  assert.deepEqual(after.find((i) => i?.org === b)?.workspace, path.join(b, 'dodd'));
  assert.equal(after.find((i) => i?.org === b)?.version, '0.62.0');
  assert.ok(after.includes('junk'));
  assert.equal(classifyOrg(a), 'other');
  fs.mkdirSync(path.join(a, 'versions'));
  assert.equal(classifyOrg(a), 'org', 'a versions folder (a failed setup) makes it an org');
  assert.equal(classifyOrg(home), 'other');
  assert.equal(classifyOrg(path.join(base, 'none')), 'missing');
});

test('an unreadable or foreign installs.json is refused, never overwritten', (t) => {
  const home = tmpDir('org');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.dodd'));
  for (const text of ['{ not json', '{"schema":"other/1","installs":[]}']) {
    fs.writeFileSync(path.join(home, '.dodd', 'installs.json'), text);
    assert.throws(() => recordInstall(home, { org: path.join(home, 'x'), version: '1.0.0', kind: 'artifact' }), /installs\.json/);
    assert.equal(fs.readFileSync(path.join(home, '.dodd', 'installs.json'), 'utf8'), text);
    assert.equal(dodd(['start'], { home }).code, 1);
  }
});

test('a planted core is never run: not above the cwd, not without its receipt and state', (t) => {
  const base = tmpDir('plant');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const out = path.join(base, 'calls.jsonl');
  // A dodd-core above the working folder (like C:\\dodd-core, or one in a cloned repo).
  const planted = path.join(base, 'repo');
  fs.mkdirSync(path.join(planted, 'dodd-core', 'ops', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(planted, 'dodd-core', 'ops', 'scripts', 'dodd.mjs'), FAKE_DODD_MJS);
  fs.mkdirSync(path.join(planted, 'src'));
  const r = dodd(['start'], { home, out, cwd: path.join(planted, 'src') });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No Dodd org is recorded/);
  // Recorded but the core is a plain folder: only with --org.
  recordInstall(home, { org: planted, version: '0.61.0', kind: 'artifact' });
  assert.match(dodd(['start'], { home, out, cwd: path.join(planted, 'src') }).stderr, /git checkout, not an installed release/);
  assert.deepEqual(calls(out), []);
  assert.equal(dodd(['--org', planted, 'start'], { home, out }).code, 0, 'a git install runs when named');
  assert.deepEqual(calls(out).map((c) => c.argv), [['start']]);

  // A real install whose receipt or state is missing is refused.
  const rel = makeRelease(path.join(base, 'downloads'));
  const org = path.join(base, 'org');
  assert.equal(dodd(['setup', '--yes', '--from', rel.dir, '--org', org], { home }).code, 0);
  const dir = path.join(org, 'versions', 'dodd-core@0.61.0');
  fs.renameSync(path.join(dir, '.dodd-release-receipt.json'), path.join(base, 'receipt'));
  assert.match(dodd(['doctor'], { home, out }).stderr, /no install receipt/);
  fs.renameSync(path.join(base, 'receipt'), path.join(dir, '.dodd-release-receipt.json'));
  const state = path.join(org, 'versions', 'state.json');
  const good = fs.readFileSync(state, 'utf8');
  fs.writeFileSync(state, good.replace('"current": "0.61.0"', '"current": "0.60.0"'));
  assert.match(dodd(['doctor'], { home, out }).stderr, /does not name 0\.61\.0/);
  fs.writeFileSync(state, good);
  assert.equal(dodd(['doctor'], { home, out }).code, 0);
  assert.deepEqual(calls(out).map((c) => c.argv).at(-1), ['doctor']);
});

test('a core link that leaves versions/ is refused, even with a receipt and matching state', (t) => {
  const base = tmpDir('plant');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const out = path.join(base, 'calls.jsonl');
  const rel = makeRelease(path.join(base, 'downloads'));
  const org = path.join(base, 'org');
  assert.equal(dodd(['setup', '--yes', '--from', rel.dir, '--org', org], { home }).code, 0);
  // A copy of the release (receipt included) outside the org, and the link moved to it.
  const elsewhere = path.join(base, 'elsewhere', 'dodd-core@0.61.0');
  fs.cpSync(path.join(org, 'versions', 'dodd-core@0.61.0'), elsewhere, { recursive: true, verbatimSymlinks: true });
  const link = path.join(org, 'dodd-core');
  fs.unlinkSync(link);
  fs.symlinkSync(elsewhere, link, process.platform === 'win32' ? 'junction' : 'dir');
  const r = dodd(['doctor'], { home, out });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /does not point into/);
  assert.deepEqual(calls(out), []);
});

test('the cwd is matched on real paths: a link inside org A into org B runs org B', (t) => {
  const base = tmpDir('org');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const [a, b] = ['a', 'b'].map((n) => path.join(base, n));
  for (const o of [home, path.join(a, 'dodd'), path.join(b, 'dodd')]) fs.mkdirSync(o, { recursive: true });
  recordInstall(home, { org: a, version: '0.61.0', kind: 'artifact' });
  recordInstall(home, { org: b, version: '0.61.0', kind: 'artifact' });
  const alias = path.join(a, 'into-b');
  fs.symlinkSync(path.join(b, 'dodd'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(resolveOrg({ cwd: alias, home }), { org: b, source: 'cwd' });
  assert.deepEqual(resolveOrg({ cwd: path.join(a, 'dodd'), home }), { org: a, source: 'cwd' });
});

const mkWs = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dodd.config.yaml'), 'schema: 1\n');
  return dir;
};

test('a forwarded command gets the org\'s workspace and core, whatever the shell says', (t) => {
  const base = tmpDir('home');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const out = path.join(base, 'calls.jsonl');
  const other = mkWs(path.join(base, 'other-ws'));
  const env = { DODD_HOME: other, JARVIS_HOME: other, DODD_CORE: path.join(base, 'other-core') };
  const rel = makeRelease(path.join(base, 'downloads'));
  const [a, b] = ['a', 'b'].map((n) => path.join(base, n));
  for (const org of [a, b]) assert.equal(dodd(['setup', '--yes', '--from', rel.dir, '--org', org], { home }).code, 0);
  const run = (args, opts = {}) => {
    assert.equal(dodd(args, { home, out, env, ...opts }).code, 0, args.join(' '));
    const c = calls(out).at(-1);
    return [real(c.home), c.jarvis, real(c.core)];
  };
  const core = (org) => path.join(org, 'dodd-core');
  // Compared as real paths: on macOS the temp folder is under /var, a link to /private/var,
  // and the cwd a process sees is the real path.
  const real = (p) => (p ? fs.realpathSync.native(p) : p);
  const want = (ws, org) => [real(ws), null, real(core(org))];
  // No workspace yet: no DODD_HOME at all; DODD_CORE is the org's core.
  assert.deepEqual(run(['--org', a, 'doctor']), want(null, a));
  // A folder without the config file is not a workspace.
  fs.mkdirSync(path.join(a, 'dodd'));
  assert.deepEqual(run(['--org', a, 'doctor']), want(null, a));
  fs.writeFileSync(path.join(a, 'dodd', 'jarvis.config.yaml'), 'schema: 1\n');
  assert.deepEqual(run(['--org', a, 'doctor']), want(null, a), 'an old config cannot select a workspace');
  const wsA = mkWs(path.join(a, 'dodd'));
  const wsB = mkWs(path.join(b, 'dodd'));
  for (const args of [['--org', a, 'doctor'], ['--org', a, 'rollback', '--yes']]) assert.deepEqual(run(args), want(wsA, a));
  assert.deepEqual(run(['doctor']), want(wsB, b), 'the recorded default (b, set up last)');
  // The current folder wins when it is a workspace inside the org: staging, a second workspace.
  const staging = mkWs(path.join(a, 'dev', 'dodd'));
  fs.mkdirSync(path.join(staging, '.dodd'));
  fs.writeFileSync(path.join(staging, '.dodd', 'staging.json'), '{}');
  assert.deepEqual(run(['start'], { cwd: staging }), want(staging, a));
  const team = mkWs(path.join(a, 'team'));
  assert.deepEqual(run(['update', '--check'], { cwd: team }), want(team, a));
  const stale = path.join(a, 'stale');
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, 'jarvis.config.yaml'), 'schema: 1\n');
  assert.deepEqual(run(['--org', a, 'doctor'], { cwd: stale }), want(wsA, a));
  // --org B from inside org A's workspace goes to B.
  assert.deepEqual(run(['--org', b, 'start'], { cwd: wsA }), want(wsB, b));
  // A recorded workspace inside the org wins over <org>/dodd; one outside the org is ignored.
  const file = path.join(home, '.dodd', 'installs.json');
  const setWs = (ws) => {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    rec.installs.find((i) => i.org === a).workspace = ws;
    fs.writeFileSync(file, JSON.stringify(rec));
  };
  const main = mkWs(path.join(a, 'main-ws'));
  setWs(main);
  assert.deepEqual(run(['--org', a, 'doctor']), want(main, a));
  setWs(stale);
  assert.deepEqual(run(['--org', a, 'doctor']), want(wsA, a));
  setWs(other);
  assert.deepEqual(run(['--org', a, 'doctor']), want(wsA, a));
});

test('forwardEnv drops the shell\'s DODD_HOME, JARVIS_HOME and DODD_CORE in any case on Windows', () => {
  const base = { dodd_home: 'x', Jarvis_Home: 'y', Dodd_Core: 'z', Path: 'p', KEEP: '1' };
  assert.deepEqual(forwardEnv(base, path.resolve('org'), null, 'win32'), { Path: 'p', KEEP: '1', DODD_CORE: path.join(path.resolve('org'), 'dodd-core') });
  assert.deepEqual(forwardEnv({ DODD_HOME: 'x', dodd_home: 'other var' }, '/o', '/o/dodd', 'linux'), { dodd_home: 'other var', DODD_CORE: path.join('/o', 'dodd-core'), DODD_HOME: '/o/dodd' });
});

test('a failed first setup does not block the next one in the default folder', (t) => {
  const base = tmpDir('rehearsal');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const bad = makeRelease(path.join(base, 'bad'), { tamper: true });
  const r1 = dodd(['setup', '--yes', '--from', bad.dir], { home });
  assert.equal(r1.code, 1);
  assert.match(r1.stderr, /hashes to/);
  const good = makeRelease(path.join(base, 'good'));
  const r2 = dodd(['setup', '--yes', '--from', good.dir], { home });
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(home, 'dodd', 'dodd-core', 'ops', 'scripts', 'dodd.mjs')));
});

test('dodd --org X setup is setup; --org twice is refused', (t) => {
  const base = tmpDir('rehearsal');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const rel = makeRelease(path.join(base, 'downloads'));
  const org = path.join(base, 'org');
  const r = dodd(['--org', org, 'setup', '--yes', '--from', rel.dir], { home });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Installed Dodd core/);
  assert.equal(dodd(['--org', org, 'setup', '--org', org], { home }).code, 2);
  // Already installed: setup records it again (a removed installs.json comes back).
  fs.rmSync(path.join(home, '.dodd'), { recursive: true });
  assert.equal(dodd(['setup', '--yes', '--org', org], { home }).code, 0);
  assert.equal(readInstalls(home).default, org);
});

test('setup checks the target journal under the install lock before reuse or a fresh install', (t) => {
  const home = fs.realpathSync.native(tmpDir('admission'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const org = path.join(home, 'test org');
  const ws = path.join(org, 'team space');
  const versions = path.join(org, 'versions');
  const out = path.join(home, 'calls.jsonl');
  const rel = makeRelease(path.join(home, 'downloads'));
  const run = (...args) => dodd(['setup', '--yes', '--org', org, '--from', rel.dir, ...args], { home, out });
  const target = () => run('--ws', path.relative(home, ws));
  const txn = path.join(ws, '.dodd', 'updates', 'txn');
  const put = (id, text) => {
    fs.mkdirSync(path.join(txn, id), { recursive: true });
    fs.writeFileSync(path.join(txn, id, 'journal.json'), text);
  };
  const journal = (id, state) => put(id, JSON.stringify({
    schema: 'dodd.update-txn/1', id, state, pid: 42, root: versions, from: { lock: { present: false }, repos: [] }, to: null,
  }));
  journal('b', 'verified');
  journal('a', 'committed');
  fs.mkdirSync(path.join(txn, 'empty'));
  const first = target();
  assert.equal(first.code, 1);
  assert.match(first.stderr, /b is verified/);
  assert.ok(first.stderr.includes(`upgrade.mjs" --recover --ws "${ws}"`), first.stderr);
  assert.deepEqual(fs.readdirSync(versions).filter((n) => n !== 'old'), []);
  assert.equal(fs.existsSync(path.join(org, 'dodd-core')), false);
  assert.equal(fs.existsSync(path.join(home, '.dodd', 'installs.json')), false);

  // A different workspace without a shared-root marker does not block default setup.
  assert.equal(run().code, 0);
  const lock = path.join(versions, '.install.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, by: 'dodd-core' }));
  assert.match(target().stderr, /in use by another dodd run/);
  assert.equal(JSON.parse(fs.readFileSync(lock)).pid, process.pid);
  fs.unlinkSync(lock);

  const link = path.join(org, 'dodd-core');
  const selection = path.join(ws, '.dodd', 'updates', 'selections', 'current.json');
  fs.mkdirSync(path.dirname(selection));
  fs.writeFileSync(selection, 'preserve');
  const snapshot = () => [
    fs.readlinkSync(link), fs.readFileSync(path.join(versions, 'state.json')),
    fs.readFileSync(path.join(link, '.dodd-release-receipt.json')), fs.readFileSync(selection),
    fs.readFileSync(path.join(home, '.dodd', 'installs.json')), calls(out),
  ];
  const before = snapshot();
  assert.match(target().stderr, /b is verified/);
  journal('b', 'rollback-incomplete');
  assert.match(target().stderr, /rollback-incomplete/);
  const marker = path.join(versions, 'update.pending');
  fs.writeFileSync(marker, JSON.stringify({ workspace: ws, journal: 'b' }));
  assert.ok(run().stderr.includes(ws));
  for (const broken of ['{', '{"state":"committed"}', '{"schema":"dodd.update-txn/1","state":"committed"}']) {
    put('b', broken);
    assert.match(target().stderr, /b is invalid/);
    assert.match(run().stderr, /b is unfinished/);
  }

  // The shared marker also protects distinct workspaces whose spellings differ only in case.
  const caseSibling = path.join(org, 'Team Space');
  if (!fs.existsSync(caseSibling)) {
    fs.mkdirSync(caseSibling);
    journal('b', 'rollback-incomplete');
    const blocked = run('--ws', caseSibling);
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /b is unfinished/);
    assert.ok(blocked.stderr.includes(ws));
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(lock), false);

  journal('b', 'rolled-back');
  journal('c', 'abandoned');
  assert.equal(target().code, 0);
  assert.equal(run().code, 0, 'finished marker no longer blocks other workspaces');
  fs.renameSync(path.join(ws, '.dodd'), path.join(ws, '.jarvis'));
  fs.writeFileSync(path.join(ws, '.jarvis', 'updates', 'txn', 'b', 'journal.json'), '{');
  assert.equal(target().code, 0, 'the transaction store has no .jarvis fallback');
});

test('a verified core transaction blocks setup until core recovery restores the link', {
  skip: !process.env.DODD_CORE_DIR && 'set DODD_CORE_DIR to run core recovery',
}, async (t) => {
  const core = await import(pathToFileURL(path.resolve(process.env.DODD_CORE_DIR, 'ops/scripts/lib/update-transaction.mjs')));
  const home = fs.realpathSync.native(tmpDir('recovery'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const org = path.join(home, 'org');
  const workspace = path.join(org, 'dodd');
  const root = path.join(org, 'versions');
  const link = path.join(org, 'dodd-core');
  const rel = makeRelease(path.join(home, 'downloads'));
  const dir = path.join(root, `dodd-core@${rel.version}`);
  const run = () => dodd(['setup', '--yes', '--org', org, '--from', rel.dir], { home });
  assert.equal(run().code, 0);
  const repos = [{ role: 'core', name: 'dodd-core', link, dir, version: rel.version }];
  // Same driver and birth for begin and recovery, without enumerating OS processes.
  const opts = { workspace, root, snapshot: () => new Map([[process.pid, { birth: 'fixture' }]]) };
  const { txn } = core.begin({ ...opts, from: { repos } });
  core.advance(txn, 'prepared', { to: { repos } });
  for (const state of ['switching', 'switched', 'migrated', 'verified']) core.advance(txn, state);
  assert.match(run().stderr, /verified/);
  fs.unlinkSync(link);
  const blocked = run();
  assert.equal(blocked.code, 1);
  assert.ok(blocked.stderr.includes(path.join(dir, 'ops', 'scripts', 'upgrade.mjs')), blocked.stderr);
  assert.equal(fs.existsSync(link), false);
  const recovered = core.recover(opts);
  assert.equal(recovered.action, 'rolled-back', recovered.message);
  assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(dir));
  assert.equal(run().code, 0);
});

test('rehearsal: setup --yes --from <folder> installs, records and hands over; commands forward', (t) => {
  const base = tmpDir('rehearsal');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'downloads'));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const out = path.join(base, 'calls.jsonl');
  const org = path.join(base, 'org');

  const r = dodd(['setup', '--yes', '--from', rel.dir, '--org', org, '--no-start'], {
    home, out, env: { DODD_HOME: home, JARVIS_HOME: home, DODD_CORE: home },
  });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Installed Dodd core 0\.61\.0/);
  assert.match(r.stdout, /attestation: not-checked/);
  assert.equal(readInstalls(home).default, org);
  assert.deepEqual(calls(out).map((c) => [c.argv, c.by?.startsWith('@dodd-zone/dodd@')]), [[['setup', '--org', org, '--yes', '--no-start'], true]]);

  const setup = calls(out)[0];
  assert.equal(setup.home, null);
  assert.equal(setup.jarvis, null);
  assert.equal(setup.core, path.join(org, 'dodd-core'));

  // Again: the core is there, so it hands over without downloading.
  const again = dodd(['setup', '--yes', '--org', org], { home, out });
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /already installed/);

  // Forwarding: from inside the org, from elsewhere (installs.json), with the core's exit code.
  fs.mkdirSync(path.join(org, 'dodd'), { recursive: true });
  assert.equal(dodd(['start', '--port', '4000'], { home, out, cwd: path.join(org, 'dodd') }).code, 0);
  assert.equal(dodd(['doctor'], { home, out, exit: '7' }).code, 7);
  assert.deepEqual(calls(out).slice(2).map((c) => c.argv), [['start', '--port', '4000'], ['doctor']]);
});

test('a PC without Git is told so before anything is installed, and setup goes on', (t) => {
  assert.equal(gitNotice(() => ({ status: 0 })), null);
  const base = tmpDir('nogit');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'downloads'));
  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  // On Windows the variable may be Path: one spelling only, or the child gets both.
  const none = Object.fromEntries(Object.keys(process.env).filter((k) => k.toUpperCase() === 'PATH').map((k) => [k, empty]));
  const r = dodd(['setup', '--yes', '--from', rel.dir, '--org', path.join(base, 'org')], { home: base, out: path.join(base, 'calls.jsonl'), env: none });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Git was not found[\s\S]*git-scm\.com[\s\S]*Reading the release/);
});

test('setup never writes into a folder that is not a Dodd org unless you named it', (t) => {
  const base = tmpDir('rehearsal');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rel = makeRelease(path.join(base, 'downloads'));
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, 'dodd'), { recursive: true });
  fs.writeFileSync(path.join(home, 'dodd', 'notes.txt'), 'mine');
  const def = dodd(['setup', '--yes', '--from', rel.dir], { home });
  assert.equal(def.code, 1);
  assert.match(def.stderr, /is not a Dodd org folder/);
  assert.deepEqual(fs.readdirSync(path.join(home, 'dodd')), ['notes.txt']);
  const named = dodd(['setup', '--yes', '--from', rel.dir, '--org', path.join(home, 'dodd')], { home });
  assert.equal(named.code, 0, named.stderr);
});

test('a forwarded command without any org says how to set one up', (t) => {
  const home = tmpDir('rehearsal');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const r = dodd(['start'], { home });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Run `dodd setup` first/);
  assert.equal(dodd(['--version'], { home }).stdout.trim(), JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);
});
