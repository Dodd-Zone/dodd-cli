// Keeps the verifier copy in src/verify/ in step with the core (Dodd-Zone/dodd):
//   - the copied code must appear in the core's files unchanged, and
//   - both copies must give the same result for every shared fixture.
// src/locks.mjs must equal the core's packages/core-lib/src/locks.mjs byte for byte.
// Point DODD_CORE_DIR at a core checkout to run it (CI checks out the core's stage).
// Without it, or when the core predates a file, the matching tests are skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as mine from '../src/verify/artifact.mjs';
import { fetchRelease as myFetch } from '../src/verify/fetch.mjs';
import { READ_CASES, WRITE_CASES } from './helpers/cases.mjs';
import { FETCH_CASES, runCase } from './helpers/fetch-cases.mjs';
import { tmpDir } from './helpers/release.mjs';

const coreDir = process.env.DODD_CORE_DIR ? path.resolve(process.env.DODD_CORE_DIR) : null;
const coreFile = (name) => (coreDir ? path.join(coreDir, 'ops', 'scripts', 'lib', name) : null);
const has = (name) => !!coreDir && fs.existsSync(coreFile(name));
const skipArtifact = !has('release-artifact.mjs') && 'set DODD_CORE_DIR to a core checkout with ops/scripts/lib/release-artifact.mjs';
const skipFetch = !has('release-fetch.mjs') && 'the core checkout has no ops/scripts/lib/release-fetch.mjs yet (core PR 4)';
const own = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const lf = (s) => s.replace(/\r\n/g, '\n');

/** The top-level blocks (separated by blank lines) after `marker`. */
const blocks = (text, marker) => lf(text).slice(lf(text).indexOf(marker)).split(/\n\n+(?=\S)/).map((b) => b.trim()).filter(Boolean);

test('artifact.mjs: every copied block is in the core unchanged', { skip: skipArtifact }, () => {
  const core = lf(fs.readFileSync(coreFile('release-artifact.mjs'), 'utf8'));
  const text = lf(own('../src/verify/artifact.mjs'));
  // The constants above the first section (CORE_REPO, MODES, ...) line by line, then every block below it.
  const consts = text.slice(0, text.indexOf('// ---')).split('\n').filter((l) => /^(export )?const /.test(l));
  assert.ok(consts.length >= 8, 'the header constants were found');
  const missing = [...consts, ...blocks(text, '// ---')].filter((b) => !core.includes(b));
  assert.deepEqual(missing.map((b) => b.split('\n')[0]), [], 'these blocks differ from the core');
});

test('fetch.mjs: the code after the imports equals the core', { skip: skipFetch }, () => {
  const cut = (s, imp) => lf(s).slice(lf(s).indexOf(imp) + imp.length);
  const ours = cut(own('../src/verify/fetch.mjs'), "from './artifact.mjs';\n");
  const theirs = cut(fs.readFileSync(coreFile('release-fetch.mjs'), 'utf8'), "from './release-artifact.mjs';\n");
  assert.equal(ours, theirs);
});

const coreLocks = coreDir ? path.join(coreDir, 'packages', 'core-lib', 'src', 'locks.mjs') : null;
test('locks.mjs is the core\'s core-lib locks.mjs, byte for byte', { skip: !(coreLocks && fs.existsSync(coreLocks)) && 'the core checkout has no packages/core-lib/src/locks.mjs' }, () => {
  assert.equal(lf(own('../src/locks.mjs')), lf(fs.readFileSync(coreLocks, 'utf8')));
});

const outcome = (fn) => {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, message: e.message };
  }
};

test('the tar reader and extractor agree with the core on every hostile archive', { skip: skipArtifact }, async () => {
  const core = await import(pathToFileURL(coreFile('release-artifact.mjs')));
  for (const [name, buf, , opts] of READ_CASES) {
    assert.deepEqual(outcome(() => mine.readTar(buf, opts).length), outcome(() => core.readTar(buf, opts).length), name);
  }
  for (const [name, buf] of WRITE_CASES) {
    const base = tmpDir('sync');
    try {
      const a = outcome(() => mine.writeEntries(path.join(base, 'a'), mine.readTar(buf)));
      const b = outcome(() => core.writeEntries(path.join(base, 'b'), core.readTar(buf)));
      assert.deepEqual(a, b, name);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});

test('fetchRelease agrees with the core on every fixture', { skip: skipFetch }, async () => {
  const { fetchRelease: coreFetch } = await import(pathToFileURL(coreFile('release-fetch.mjs')));
  for (const [name, fn] of FETCH_CASES) {
    const strip = (r) => (r.ok ? r : { ok: false, code: r.code, message: r.message.replace(/[A-Za-z]:\\[^ ]*|\/[^ ]*dodd-cli-fetch-[^ ]*/g, '<tmp>') });
    assert.deepEqual(strip(await runCase(myFetch, fn)), strip(await runCase(coreFetch, fn)), name);
  }
});
