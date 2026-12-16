// Lint without dependencies: every script parses, imports are node: built-ins or
// relative files only, package.json declares no dependencies, and text files use LF
// with no trailing spaces.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const problems = [];
const skip = new Set(['.git', 'node_modules', '.core']); // .core: the core checkout CI reads for the sync test

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

const files = walk(root);
for (const f of files) {
  const rel = path.relative(root, f).split(path.sep).join('/');
  if (!/\.(mjs|js|json|md|yml)$/.test(f) && !['LICENSE', '.gitignore', '.gitattributes'].includes(rel)) continue;
  const text = fs.readFileSync(f, 'utf8');
  if (text.includes('\r')) problems.push(`${rel}: CRLF line endings`);
  if (/[ \t]+$/m.test(text)) problems.push(`${rel}: trailing whitespace`);
  if (!/\.(mjs|js)$/.test(f)) continue;
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`${rel}: ${r.stderr.trim().split('\n').slice(0, 4).join(' ')}`);
  for (const m of text.matchAll(/(?:^|\n)\s*import\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1] ?? m[2];
    if (!spec.startsWith('node:') && !spec.startsWith('.')) problems.push(`${rel}: imports ${spec} (only node: built-ins and relative files)`);
  }
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies']) {
  if (pkg[k] && Object.keys(pkg[k]).length) problems.push(`package.json: ${k} must stay empty (zero-dependency package)`);
}
if (pkg.scripts?.preinstall || pkg.scripts?.install || pkg.scripts?.postinstall) problems.push('package.json: no install scripts');

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`lint: ok (${files.length} files)`);
