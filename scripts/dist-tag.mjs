// Chooses the npm dist-tag for a release so a tag never moves to an older version.
//
//   node scripts/dist-tag.mjs --current <name>                 current dist-tags, as JSON
//   node scripts/dist-tag.mjs <version> '<dist-tags JSON>'    the tag to publish under
//   node scripts/dist-tag.mjs --shows <name> <tag> <version>  exit 0 once <tag> is <version>
//
// The second form prints `latest` for a release and `next` for a pre-release (1.2.0-rc.1). A version older
// than what that tag points to now (for example 0.1.2 published after 0.2.0) gets
// `backport` (or `backport-next` for a pre-release): it is still published, but
// `latest`/`next` stay where they are. The tags JSON is required: '{}' means a package
// that was never published.
//
// The current tags come from the registry's dist-tags endpoint, not from `npm view`,
// whose cached data can be several minutes old.
// Used by .github/workflows/publish.yml around `npm publish`; tested in
// test/dist-tag.test.mjs.

import { pathToFileURL } from 'node:url';

// semver 2.0.0 version without build metadata: no leading zeros, no empty identifiers.
const NUM = '(?:0|[1-9]\\d*)';
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?$`);

export function isVersion(v) {
  return typeof v === 'string' && SEMVER.test(v);
}

export const REGISTRY = 'https://registry.npmjs.org';

// The package's current dist-tags. Only a 404 means never published ({}); any other
// status, a bad answer, a timeout or a network error throws.
export async function fetchDistTags(name, { fetch = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const url = `${REGISTRY}/-/package/${name.replaceAll('/', '%2f')}/dist-tags`;
  let res;
  let text;
  try {
    res = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return {};
    if (res.status === 200) text = await res.text();
  } catch (err) {
    throw new Error(`cannot read ${url}: ${err.cause?.message ?? err.message}`);
  }
  if (res.status !== 200) throw new Error(`${url} answered HTTP ${res.status}`);
  let tags;
  try {
    tags = JSON.parse(text);
  } catch {
    throw new Error(`${url} did not answer with JSON`);
  }
  // A published package always has `latest`, so a 200 without it (even {}) is a bad answer.
  if (typeof tags?.latest !== 'string') throw new Error(`${url} answered without a latest tag`);
  return tags;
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

// The command line: returns what to print, throws to exit 1.
export async function run(args, options) {
  if (args[0] === '--current') {
    if (!args[1]) throw new Error('--current needs a package name');
    return JSON.stringify(await fetchDistTags(args[1], options));
  }
  if (args[0] === '--shows') {
    const [, name, tag, version] = args;
    if (!name || !tag || !isVersion(version)) throw new Error('--shows needs a package name, a tag and a version');
    const current = (await fetchDistTags(name, options))[tag];
    if (current !== version) throw new Error(`${tag} is ${current ?? 'not set'}, not ${version}`);
    return `${name}@${version} is on npm under ${tag}.`;
  }
  const [version, tagsJson] = args;
  if (!tagsJson || !tagsJson.trim()) throw new Error('the current dist-tags JSON is required (use {} for a new package)');
  return chooseDistTag(version, JSON.parse(tagsJson));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.stdout.write(`${await run(process.argv.slice(2))}\n`);
  } catch (err) {
    process.stderr.write(`dist-tag: ${err.message}\n`);
    process.exitCode = 1;
  }
}
