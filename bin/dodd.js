#!/usr/bin/env node
// Kept to syntax old Node versions can parse, so an old Node gets a clear message.
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  process.stderr.write(`dodd: Dodd needs Node 24 or newer; this is Node ${process.versions.node}. Install it from https://nodejs.org.\n`);
  process.exit(1);
}
import('../src/cli.mjs').then(({ main }) => main(process.argv.slice(2))).then(
  (code) => { process.exitCode = code; },
  (e) => {
    process.stderr.write(`dodd: unexpected error: ${e && e.message ? e.message : e}${process.env.DODD_DEBUG && e && e.stack ? `\n${e.stack}` : ''}\n`);
    process.exitCode = 1;
  },
);
