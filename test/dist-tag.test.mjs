import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseDistTag, compareVersions } from '../scripts/dist-tag.mjs';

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
