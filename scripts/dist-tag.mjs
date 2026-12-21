// Chooses the npm dist-tag for a release so a tag never moves to an older version.
//
//   node scripts/dist-tag.mjs <version> '<dist-tags JSON from npm view>'
//
// Prints `latest` for a release and `next` for a pre-release (1.2.0-rc.1). A version older
// than what that tag points to now (for example 0.1.2 published after 0.2.0) gets
// `backport` (or `backport-next` for a pre-release): it is still published, but
// `latest`/`next` stay where they are. The tags JSON is required: pass '{}' only for a
// package that was never published (npm view answered E404).
// Used by .github/workflows/publish.yml right before `npm publish`; tested in
// test/dist-tag.test.mjs.

import { pathToFileURL } from 'node:url';

// semver 2.0.0 version without build metadata: no leading zeros, no empty identifiers.
const NUM = '(?:0|[1-9]\\d*)';
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?$`);

export function isVersion(v) {
  return typeof v === 'string' && SEMVER.test(v);
}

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

export function chooseDistTag(version, currentTags) {
  if (!isVersion(version)) throw new Error(`${version} is not an X.Y.Z version`);
  if (!currentTags || typeof currentTags !== 'object' || Array.isArray(currentTags)) {
    throw new Error('the current dist-tags must be an object');
  }
  // A published package always has `latest`; anything else is a bad registry answer.
  if (Object.keys(currentTags).length > 0 && !('latest' in currentTags)) {
    throw new Error('the registry returned dist-tags without latest');
  }
  const pre = version.includes('-');
  const wanted = pre ? 'next' : 'latest';
  const current = currentTags[wanted];
  if (current === undefined) return wanted;
  if (!isVersion(current)) throw new Error(`the current ${wanted} tag (${current}) is not a version`);
  if (compareVersions(version, current) < 0) return pre ? 'backport-next' : 'backport';
  return wanted;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [version, tagsJson] = process.argv.slice(2);
  try {
    if (!tagsJson || !tagsJson.trim()) throw new Error('the current dist-tags JSON is required (use {} for a new package)');
    const tags = JSON.parse(tagsJson);
    process.stdout.write(`${chooseDistTag(version, tags)}\n`);
  } catch (err) {
    process.stderr.write(`dist-tag: ${err.message}\n`);
    process.exit(1);
  }
}
