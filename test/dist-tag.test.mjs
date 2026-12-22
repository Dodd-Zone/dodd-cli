import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chooseDistTag, compareVersions, fetchDistTags, run } from '../scripts/dist-tag.mjs';

const root = path.resolve(import.meta.dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
const NAME = '@dodd-zone/dodd';
const answer = (status, body = '') => async () => new Response(body, { status });

test('compareVersions follows semver precedence', () => {
  // Ascending, as npm's semver.compare sorts them: spec examples plus hyphenated and
  // numeric identifiers (identifiers compare in ASCII order, so rc.1 < rc-1).
  const order = [
    '0.1.0-1', '0.1.0-2', '0.1.0-10', '0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.2',
    '0.1.0-alpha.10', '0.1.0-alpha.beta', '0.1.0-alpha-x.1', '0.1.0-beta', '0.1.0-beta.2',
    '0.1.0-beta.11', '0.1.0-rc.1', '0.1.0-rc-1', '0.1.0-rc-2', '0.1.0', '0.1.1', '0.2.0',
    '0.10.0', '1.0.0-0', '1.0.0', '10.0.0'
  ];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
    }
  }
});

test('a release goes to latest, a pre-release to next', () => {
  assert.equal(chooseDistTag('0.2.0', { latest: '0.1.1' }), 'latest');
  assert.equal(chooseDistTag('0.2.0-rc.1', { latest: '0.1.1' }), 'next');
  assert.equal(chooseDistTag('0.2.0-rc.2', { latest: '0.1.1', next: '0.2.0-rc.1' }), 'next');
});

test('the first publish and a missing next tag use the normal tag', () => {
  assert.equal(chooseDistTag('0.1.0', {}), 'latest');
  assert.equal(chooseDistTag('0.3.0-rc.1', { latest: '0.2.0' }), 'next');
});

test('a bad registry answer stops the run', () => {
  assert.throws(() => chooseDistTag('0.1.0'), /must be an object/);
  assert.throws(() => chooseDistTag('0.1.0', []), /must be an object/);
  assert.throws(() => chooseDistTag('0.1.0', { next: '0.1.0-rc.1' }), /without latest/);
  assert.throws(() => chooseDistTag('0.1.0', { latest: 'garbage' }), /not a version/);
  assert.throws(() => chooseDistTag('0.1.0-rc.1', { latest: '0.0.9', next: '' }), /not a version/);
});

test('republishing the current version keeps the tag', () => {
  assert.equal(chooseDistTag('0.1.1', { latest: '0.1.1' }), 'latest');
});

test('an older version never moves latest or next back', () => {
  assert.equal(chooseDistTag('0.1.2', { latest: '0.2.0' }), 'backport');
  assert.equal(chooseDistTag('0.2.0-rc.1', { latest: '0.2.0', next: '0.2.0-rc.2' }), 'backport-next');
  assert.equal(chooseDistTag('0.1.0-rc.1', { latest: '0.0.9', next: '0.1.0-rc-2' }), 'backport-next');
});

test('a malformed version is refused', () => {
  assert.throws(() => chooseDistTag('v0.2.0', {}), /not an X\.Y\.Z version/);
  assert.throws(() => chooseDistTag('0.2', {}), /not an X\.Y\.Z version/);
  for (const bad of ['01.2.3', '1.0.0-01', '1.0.0-rc..1', '1.0.0-']) {
    assert.throws(() => chooseDistTag(bad, {}), /not an X\.Y\.Z version/, bad);
  }
});

test('the current tags come from the dist-tags endpoint', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([url, init]);
    return new Response('{"latest":"0.1.1"}');
  };
  assert.deepEqual(await fetchDistTags(NAME, { fetch }), { latest: '0.1.1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://registry.npmjs.org/-/package/@dodd-zone%2fdodd/dist-tags');
  assert.equal(calls[0][1].redirect, 'error');
  assert.ok(calls[0][1].signal instanceof AbortSignal);
});

test('only a 404 means never published', async () => {
  assert.deepEqual(await fetchDistTags(NAME, { fetch: answer(404, '"Not Found"') }), {});
  for (const status of [201, 301, 401, 403, 410, 429, 500, 502, 503]) {
    await assert.rejects(fetchDistTags(NAME, { fetch: answer(status, '{"latest":"0.1.1"}') }), new RegExp(`HTTP ${status}`));
  }
});

test('a bad answer is not read as tags', async () => {
  for (const body of ['', '<html>', '{"latest":']) {
    await assert.rejects(fetchDistTags(NAME, { fetch: answer(200, body) }), /did not answer with JSON/, body);
  }
  for (const body of ['{}', '[]', 'null', '"Not Found"', '{"next":"1.0.0-rc.1"}', '{"latest":1}']) {
    await assert.rejects(fetchDistTags(NAME, { fetch: answer(200, body) }), /without a latest tag/, body);
  }
});

test('a network error or a timeout stops', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') });
  };
  await assert.rejects(fetchDistTags(NAME, { fetch: offline }), /cannot read .*ENOTFOUND/);

  // Never answers: only the abort signal ends it (the interval keeps the event loop alive).
  const hang = (url, { signal }) => new Promise((resolve, reject) => {
    const alive = setInterval(() => {}, 1000);
    signal.addEventListener('abort', () => {
      clearInterval(alive);
      reject(signal.reason);
    });
  });
  await assert.rejects(fetchDistTags(NAME, { fetch: hang, timeoutMs: 20 }), /cannot read .*timeout/i);

  const cutOff = async () => ({ status: 200, text: async () => { throw new Error('terminated'); } });
  await assert.rejects(fetchDistTags(NAME, { fetch: cutOff }), /cannot read .*terminated/);
});

test('the command line reads the tags, chooses the tag and waits for it', async () => {
  const fetch = answer(200, '{"latest":"0.2.0"}');
  const current = await run(['--current', NAME], { fetch });
  assert.equal(current, '{"latest":"0.2.0"}');
  assert.equal(await run(['0.1.2', current]), 'backport');
  assert.match(await run(['--shows', NAME, 'latest', '0.2.0'], { fetch }), /under latest/);
  await assert.rejects(run(['--shows', NAME, 'latest', '0.3.0'], { fetch }), /latest is 0\.2\.0, not 0\.3\.0/);
  await assert.rejects(run(['--shows', NAME, 'backport', '0.1.2'], { fetch }), /backport is not set/);
  await assert.rejects(run(['--shows', NAME, 'latest'], { fetch }), /--shows needs/);
  await assert.rejects(run(['--current'], { fetch }), /needs a package name/);
  await assert.rejects(run(['0.1.2']), /JSON is required/);

  const script = path.join(root, 'scripts/dist-tag.mjs');
  const bad = spawnSync(process.execPath, [script, '0.1.2'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^dist-tag: /);
});

test('publish.yml reads the tags through the script, before and after publishing', () => {
  const publish = workflow.indexOf('npm publish --provenance');
  const current = workflow.indexOf('CURRENT_TAGS=$(node scripts/dist-tag.mjs --current "$NAME")');
  const shows = workflow.indexOf('node scripts/dist-tag.mjs --shows "$NAME" "$DIST_TAG" "$VERSION"');
  assert.ok(current > 0 && current < publish && shows > publish);
  assert.doesNotMatch(workflow, /npm view [^\n]*dist-tags/);
});

test('the tag check in publish.yml cannot read a version as a node option', () => {
  const [, code] = /node --input-type=module -e "([^"]+)" -- "\$\{TAG#v\}"/.exec(workflow) ?? [];
  assert.ok(code, 'publish.yml passes "${TAG#v}" after --');
  const check = (v) => spawnSync(process.execPath, ['--input-type=module', '-e', code, '--', v], { cwd: root, encoding: 'utf8' });
  assert.equal(check('1.2.3').status, 0);
  for (const v of ['--version', '--help', '-p', '1.2']) {
    const r = check(v);
    assert.equal(r.status, 1, v);
    assert.equal(r.stdout, '', v);
  }
});
