// The locks that guard an org's install and ~/.dodd/installs.json, on the core's lock
// protocol (src/locks.mjs, a copy of core-lib's locks.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../src/lock.mjs';
import { installsFile, recordInstall } from '../src/org.mjs';
import { tmpDir } from './helpers/release.mjs';

const CHILD = fileURLToPath(new URL('./helpers/lock-child.mjs', import.meta.url));
const DEAD = 999999999;
const record = (pid, startedAt = new Date().toISOString()) => `${JSON.stringify({ pid, startedAt })}\n`;

const race = (file, holders, n) => {
  const startAt = Date.now() + 1500;
  return Promise.all(Array.from({ length: n }, () => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [CHILD, file, holders, String(startAt)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('exit', () => resolve(JSON.parse(out)));
  })));
};

test('a held lock stops a second run; a released one can be taken again', (t) => {
  const base = tmpDir('lock');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = path.join(base, 'x.lock');
  const release = acquireLock(file, 'x');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  assert.throws(() => acquireLock(file, 'x'), (e) => e.code === 'busy');
  release();
  acquireLock(file, 'x')();
  assert.equal(fs.existsSync(file), false);
});

test('several processes racing for one stale lock: never two holders at once', async (t) => {
  const base = tmpDir('lock');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = path.join(base, 'race.lock');
  const holders = path.join(base, 'holders');
  fs.mkdirSync(holders);
  for (let round = 0; round < 3; round++) {
    fs.writeFileSync(file, record(DEAD)); // left by a process that is gone
    const results = await race(file, holders, 6);
    const held = results.filter((r) => r.held);
    assert.ok(held.length >= 1, JSON.stringify(results));
    assert.deepEqual([...new Set(held.map((r) => r.max))], [1], `round ${round}: ${JSON.stringify(results)}`);
    assert.ok(results.every((r) => r.held || r.code === 'busy'));
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(`${file}.takeover`), false);
  }
});

test('installs.json: not written while a live run holds its lock; a dead or 35-minute-old holder is taken over', (t) => {
  const home = tmpDir('lock');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = installsFile(home);
  recordInstall(home, { org: path.join(home, 'a'), version: '1.0.0', kind: 'artifact' });
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(`${file}.lock`, record(process.pid)); // a live holder
  assert.throws(() => recordInstall(home, { org: path.join(home, 'b'), version: '1.0.0', kind: 'artifact' }), (e) => e.code === 'busy');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.writeFileSync(`${file}.lock`, record(DEAD)); // a dead one
  recordInstall(home, { org: path.join(home, 'b'), version: '1.0.0', kind: 'artifact' });
  fs.writeFileSync(`${file}.lock`, record(process.pid, new Date(Date.now() - 40 * 60 * 1000).toISOString())); // live pid, but old
  recordInstall(home, { org: path.join(home, 'c'), version: '1.0.0', kind: 'artifact' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).installs.length, 3);
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('an unreadable lock is held while young (being written) and stale when old', (t) => {
  const base = tmpDir('lock');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = path.join(base, 'x.lock');
  fs.writeFileSync(file, '');
  assert.throws(() => acquireLock(file, 'x'), (e) => e.code === 'busy');
  const old = new Date(Date.now() - 2 * 60 * 1000);
  fs.utimesSync(file, old, old);
  acquireLock(file, 'x')();
});
