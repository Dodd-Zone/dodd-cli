// The tar reader and the extractor against hostile archives. Every case must throw
// before anything is written outside a new, empty folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readTar, writeEntries } from '../src/verify/release-artifact.mjs';
import { entry, pax, tar } from './helpers/tar.mjs';
import { READ_CASES, WRITE_CASES } from './helpers/cases.mjs';
import { tmpDir } from './helpers/release.mjs';

test('a well-formed archive reads and extracts', () => {
  const buf = tar(entry({ name: 'dir', type: '5' }), entry({ name: 'dir/a.txt', data: 'hello' }), pax({ path: `long/${'n'.repeat(120)}.txt` }),
    entry({ name: 'ignored-by-pax', data: 'long' }), entry({ name: 'b.txt', prefix: 'deep/er', data: 'pre' }));
  const entries = readTar(buf);
  assert.deepEqual(entries.map((e) => [e.path, e.type]), [['dir', 'dir'], ['dir/a.txt', 'file'], [`long/${'n'.repeat(120)}.txt`, 'file'], ['deep/er/b.txt', 'file']]);
  const root = path.join(tmpDir('tar'), 'out');
  writeEntries(root, entries);
  assert.equal(fs.readFileSync(path.join(root, 'dir', 'a.txt'), 'utf8'), 'hello');
  assert.equal(fs.readFileSync(path.join(root, 'deep', 'er', 'b.txt'), 'utf8'), 'pre');
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

for (const [name, buf, re, opts] of READ_CASES) {
  test(`readTar refuses: ${name}`, () => assert.throws(() => readTar(buf, opts), re));
}

for (const [name, buf, re] of WRITE_CASES) {
  test(`writeEntries refuses: ${name}`, () => {
    const base = tmpDir('tar');
    const root = path.join(base, 'out');
    assert.throws(() => writeEntries(root, readTar(buf)), re);
    assert.deepEqual(fs.readdirSync(base), [], 'nothing was written');
    fs.rmSync(base, { recursive: true, force: true });
  });
}

test('writeEntries refuses a folder that is not empty (a planted link cannot redirect a write)', () => {
  const base = tmpDir('tar');
  const root = path.join(base, 'out');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(root);
  fs.symlinkSync(outside, path.join(root, 'dir'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => writeEntries(root, readTar(tar(entry({ name: 'dir/evil', data: 'x' })))), /not empty/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.rmSync(base, { recursive: true, force: true });
});
