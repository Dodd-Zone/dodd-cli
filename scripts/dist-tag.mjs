// Chooses the npm dist-tag for a release so a tag never moves to an older version.
//
//   node scripts/dist-tag.mjs <version> '<dist-tags JSON from npm view>'
//
// Prints `latest` for a release, `next` for a pre-release (1.2.0-rc.1), or `backport`
// when the version is older than what that tag points to now (for example 0.1.2 published
// after 0.2.0): the version is still published, but `latest`/`next` stay where they are.
// Used by .github/workflows/publish.yml; tested in test/dist-tag.test.mjs.

import { pathToFileURL } from 'node:url';

// Semver precedence for X.Y.Z[-pre]: negative when a < b. Build metadata is not used.
export function compareVersions(a, b) {
  const parse = (v) => {
    const dash = v.indexOf('-');
    const core = dash < 0 ? v : v.slice(0, dash);
    return { nums: core.split('.').map(Number), pre: dash < 0 ? null : v.slice(dash + 1).split('.') };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === null || y.pre === null) return (x.pre === null) - (y.pre === null);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export function chooseDistTag(version, currentTags = {}) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`${version} is not an X.Y.Z version`);
  const wanted = version.includes('-') ? 'next' : 'latest';
  const current = currentTags[wanted];
  if (current && compareVersions(version, current) < 0) return 'backport';
  return wanted;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [version, tagsJson] = process.argv.slice(2);
  try {
    const tags = tagsJson ? JSON.parse(tagsJson) : {};
    process.stdout.write(`${chooseDistTag(version, tags)}\n`);
  } catch (err) {
    process.stderr.write(`dist-tag: ${err.message}\n`);
    process.exit(1);
  }
}
