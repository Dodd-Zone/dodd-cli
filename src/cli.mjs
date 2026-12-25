// The `dodd` command. `dodd setup` installs the core (download, verify, extract, link)
// and hands over to the core's own setup; every other command is forwarded to
// <org>/dodd-core/ops/scripts/dodd.mjs, the core's entry point.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn, spawnSync } from 'node:child_process';
import { CORE_REPO, PLATFORMS } from './verify/release-artifact.mjs';
import { FetchError } from './verify/fetch.mjs';
import { InstallError, withInstallLock } from './install.mjs';
import { LockError } from './lock.mjs';
import { OrgError, checkCore, classifyOrg, defaultOrg, orgWorkspace, readOwnedJson, recordInstall, resolveOrg } from './org.mjs';

export const MIN_NODE = 24;
/** Exit code when the core is installed but has no `setup` action yet (core PR 8). */
export const EXIT_NO_CORE_SETUP = 3;
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `${PKG.name} ${PKG.version}: install and run Dodd (https://dodd.zone)

  dodd setup [--org <folder>] [--yes] [--tag vX.Y.Z] [--from <folder>]
      Install the Dodd core release for this machine into the org folder
      (default ~/dodd), verify it, then run the core's own setup.
  dodd <command> [args]   [--org <folder>]
      Run a core command (start, open, update, rollback, doctor, ...) through
      <org>/dodd-core/ops/scripts/dodd.mjs. The org is --org, else the
      recorded org you are in, else the last one setup recorded. The command
      runs on that org's core and workspace (the folder you are in when it is
      one of the org's workspaces): --org wins over DODD_HOME and DODD_CORE.
  dodd --version | --help
`;

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Remove `--org <dir>` / `--org=<dir>` before a `--`; returns { org, rest }. */
export function takeOrg(argv) {
  const rest = [];
  let org = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === '--org' || a.startsWith('--org=')) {
      const v = a === '--org' ? argv[++i] : a.slice(6);
      if (!v || v.startsWith('--')) throw new CliError('--org needs a folder.', 2);
      if (org) throw new CliError('--org is given twice.', 2);
      org = v;
    } else rest.push(a);
  }
  return { org, rest };
}

export function parseSetup(argv) {
  const { org, rest } = takeOrg(argv);
  const o = { org, yes: false, tag: null, from: null, pass: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') {
      o.pass.push(...rest.slice(i));
      break;
    }
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--tag' || a === '--from') {
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw new CliError(`${a} needs a value.`, 2);
      o[a.slice(2)] = v;
    } else if (a === '--ws') {
      const v = rest[++i];
      if (!v || v.startsWith('--') || o.ws) throw new CliError('--ws needs one workspace folder.', 2);
      o.ws = path.resolve(v);
      o.pass.push(a, v);
    } else o.pass.push(a);
  }
  if (o.tag && !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(o.tag)) throw new CliError(`--tag ${o.tag} is not a v<X.Y.Z> tag.`, 2);
  return o;
}

function checkHost(io) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) throw new CliError(`Dodd needs Node ${MIN_NODE} or newer; this is Node ${process.versions.node}. Install it from https://nodejs.org and run setup again.`);
  const platform = io.platform ?? `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) throw new CliError(`There is no Dodd release for ${platform} (releases: ${PLATFORMS.join(', ')}). Install from source instead: https://github.com/${CORE_REPO}#readme`);
}

/** What a PC without Git misses, said before anything is installed; null when Git runs. */
export function gitNotice(run = spawnSync) {
  if (run('git', ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 }).status === 0) return null;
  return 'Git was not found. Dodd starts without it, but packs, finding a project by its folder and the history of your content need it. '
    + 'Get it from https://git-scm.com, open a new terminal and run setup again, or go on without it.';
}

async function ask(io, question, def) {
  if (!io.interactive) return def;
  const rl = readline.createInterface({ input: io.stdin, output: io.stdout });
  try {
    const a = (await rl.question(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
    return a ? a === 'y' || a === 'yes' : def;
  } finally {
    rl.close();
  }
}

/** Run a node script with inherited stdio; resolves to its exit code. Ctrl+C goes to the child. */
export function runNode(script, args, { env = process.env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env, cwd });
    const ignore = () => {};
    process.on('SIGINT', ignore);
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      process.off('SIGINT', ignore);
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1));
    });
  });
}

/** Does this core have a `setup` action (core PR 8)? */
export function coreHasSetup(org) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(org, 'dodd-core', 'ops', 'scripts', 'lib', 'action-registry.json'), 'utf8'));
    return Object.hasOwn(reg.actions ?? {}, 'setup');
  } catch {
    return false;
  }
}

export async function setup(argv, io, orgFromMain = null) {
  const o = parseSetup(argv);
  if (orgFromMain && o.org) throw new CliError('--org is given twice.', 2);
  o.org ??= orgFromMain;
  checkHost(io);
  const org = path.resolve(o.org ?? defaultOrg(io.home));
  const kind = classifyOrg(org);
  const say = (s) => io.stdout.write(`${s}\n`);
  if (kind === 'other') {
    const msg = `${org} exists and is not a Dodd org folder.`;
    // --yes accepts a folder the user named; never one they did not.
    const ok = o.yes ? !!o.org : io.interactive && await ask(io, `${msg} Install Dodd into it anyway?`, false);
    if (!ok) throw new CliError(`${msg} Pick another folder with --org <folder>${o.yes ? ', or name this one with --org to use it' : ''}.`);
  }
  // setup (unlike forwarded commands) ignores the recorded workspace and shell defaults.
  const ws = o.ws ?? path.join(org, 'dodd');
  const link = path.join(org, 'dodd-core');
  const notice = (io.gitNotice ?? gitNotice)();
  if (notice) say(notice);
  // Never hold the shared lock while waiting for a terminal, or create an org on cancellation.
  const installing = !fs.existsSync(link);
  if (installing && !o.yes && !(await ask(io, `Install the Dodd core into ${org}?`, true))) throw new CliError('Setup cancelled.');
  const entry = await withInstallLock(org, ws, async (install) => {
    if (fs.existsSync(link)) {
      say(`The Dodd core is already installed in ${org}; use \`dodd update\` to change its version.`);
      // Record it (again) when it is a verified release install, so forwarding finds it.
      const current = readOwnedJson(path.join(org, 'versions', 'state.json'), 'the versions state')?.repos?.['dodd-core'];
      if (current?.kind === 'artifact') {
        checkCore(org, { explicit: false });
        recordInstall(io.home, { org, version: current.current, kind: 'artifact' });
      }
    } else {
      if (!installing) throw new CliError(`${link} changed during setup. Run setup again.`);
      const r = await install({ tag: o.tag, from: o.from ? path.resolve(o.from) : null, installedBy: `${PKG.name}@${PKG.version}`, log: say, ...io.fetchOpts });
      recordInstall(io.home, { org, version: r.version, kind: 'artifact' });
      say(`Installed Dodd core ${r.version} in ${org}.`);
    }
    return checkCore(org, { explicit: !!o.org });
  });
  // Core setup may install packs (taking this same lock) or launch a long-running dashboard.
  if (!coreHasSetup(org)) {
    say(`This core has no setup step yet, so the workspace was not created. Run \`dodd setup --org ${JSON.stringify(org)}\` again after updating the core, or follow https://github.com/${CORE_REPO}/blob/main/docs/setup.md.`);
    return EXIT_NO_CORE_SETUP;
  }
  // The handover contract with the core's setup action (core PR 8).
  say('Handing over to the core setup.');
  return runNode(entry, ['setup', '--org', org, ...(o.yes ? ['--yes'] : []), ...o.pass], {
    env: { ...forwardEnv(process.env, org, null), DODD_SETUP_INSTALLED_BY: `${PKG.name}@${PKG.version}` },
  });
}

/**
 * The environment of a forwarded command. Older cores (including v0.61.1) also
 * honor JARVIS_HOME. Strip it even when no workspace is selected. Otherwise values
 * left in the shell (start.bat and the core's own child processes set them) would point
 * the command at another org. They are removed (on Windows in any letter case) and set
 * to this org's: DODD_CORE to <org>/dodd-core, DODD_HOME to the workspace when there is
 * one (none: the core looks next to its core). A --ws typed by hand still wins in the core.
 */
export function forwardEnv(base, org, ws, platform = process.platform) {
  const drop = new Set(['DODD_HOME', 'JARVIS_HOME', 'DODD_CORE']);
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!drop.has(platform === 'win32' ? k.toUpperCase() : k)) env[k] = v;
  env.DODD_CORE = path.join(org, 'dodd-core');
  if (ws) env.DODD_HOME = ws;
  return env;
}

export async function forward(argv, io) {
  const { org: explicit, rest } = takeOrg(argv);
  const found = resolveOrg({ explicit, cwd: io.cwd, home: io.home });
  if (!found) throw new CliError('No Dodd org is recorded in ~/.dodd/installs.json. Run `dodd setup` first, or pass --org <folder>.');
  const entry = checkCore(found.org, { explicit: found.source === '--org' });
  return runNode(entry, rest, { cwd: io.cwd, env: forwardEnv(process.env, found.org, orgWorkspace(found.org, { home: io.home, cwd: io.cwd })) });
}

/** Run the CLI; resolves to an exit code. `io` lets tests replace the console and the home folder. */
export async function main(argv, io = {}) {
  let cwd = null;
  try {
    cwd = process.cwd();
  } catch { /* the folder was deleted under the shell */ }
  io = {
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, cwd, home: os.homedir(), fetchOpts: {},
    ...io,
  };
  io.interactive ??= !!(io.stdin.isTTY && io.stdout.isTTY);
  try {
    if (!io.cwd || !fs.existsSync(io.cwd)) throw new CliError('the current folder no longer exists; cd to an existing folder and run dodd again.');
    // `dodd --org X setup` is setup too: take --org off the front first.
    let orgFirst = null;
    if (argv[0] === '--org' || argv[0]?.startsWith('--org=')) {
      const { org, rest } = takeOrg(argv.slice(0, argv[0] === '--org' ? 2 : 1));
      orgFirst = org;
      argv = [...rest, ...argv.slice(argv[0] === '--org' ? 2 : 1)];
    }
    const [cmd] = argv;
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      io.stdout.write(HELP);
      return cmd ? 0 : 2;
    }
    if (cmd === '--version' || cmd === '-v') {
      io.stdout.write(`${PKG.version}\n`);
      return 0;
    }
    if (cmd === 'setup') return await setup(argv.slice(1), io, orgFirst);
    return await forward(orgFirst ? ['--org', orgFirst, ...argv] : argv, io);
  } catch (e) {
    if (e instanceof CliError || e instanceof FetchError || e instanceof InstallError || e instanceof OrgError || e instanceof LockError) {
      io.stderr.write(`dodd: ${e.message}\n`);
      return e.exitCode ?? 1;
    }
    // Anything else is a bug or the file system: say what, without a stack unless asked.
    io.stderr.write(`dodd: unexpected error: ${e?.message ?? e}${process.env.DODD_DEBUG ? `\n${e?.stack ?? ''}` : ' (set DODD_DEBUG=1 for details)'}\n`);
    return 1;
  }
}
