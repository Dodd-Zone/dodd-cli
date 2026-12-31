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
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const FROM_SOURCE = `Install from source instead: https://github.com/${CORE_REPO}#readme`;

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
  dodd --version | --help | setup --help
`;

/** Every option of `dodd setup`: the installer's own and those of the core's setup (USAGE in its setup.mjs). */
const SETUP_FLAGS = new Set(['--yes', '-y', '--git', '--no-git', '--no-start']);
const SETUP_VALUES = new Set(['--org', '--tag', '--from', '--ws', '--name', '--packs', '--sync']);
const SETUP_SYNC = ['claude-code', 'codex', 'antigravity'];

const SETUP_HELP = `dodd setup [options]: install the Dodd core release for this machine, then run the core's own setup

  --org <folder>     the org folder to install into (default ~/dodd)
  --yes, -y          no questions
  --tag vX.Y.Z       that core release instead of the latest
  --from <folder>    offline: a folder with the downloaded release files
  --help, -h         this text; nothing is installed

Passed on to the core's setup:
  --ws <folder>      the workspace folder (default <org>/dodd)
  --name <name>      your name in the new workspace
  --packs <id,...|none>
  --sync <claude-code,codex,antigravity|all|none>
  --git | --no-git   put the workspace under Git, or not
  --no-start         don't start the dashboard
  -- <options>       passed on as they are, for an option that a newer core has
`;

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Wrong use of `dodd setup`: the message, then its help. */
export class SetupUsageError extends CliError {
  constructor(message) {
    super(message, 2);
  }
}

/** The known option that `arg` was probably meant to be, or null: one slip in a short name, two in a longer one. */
function nearestOption(arg) {
  const bare = (s) => s.replace(/^[-\u2013\u2014]+/, '').toLowerCase();
  const name = bare(arg);
  if (name.length < 2) return null;
  let best = null;
  let least = name.length <= 4 ? 2 : 3;
  for (const known of [...SETUP_VALUES, ...SETUP_FLAGS, '--help']) {
    if (known === '-y') continue;
    const k = bare(known);
    const d = Array.from({ length: name.length + 1 }, (_, i) => Array.from({ length: k.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
    for (let i = 1; i <= name.length; i++) {
      for (let j = 1; j <= k.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (name[i - 1] === k[j - 1] ? 0 : 1));
        // Two letters swapped are one slip.
        if (i > 1 && j > 1 && name[i - 1] === k[j - 2] && name[i - 2] === k[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    // Of two equally near ones, the one with the same first letter.
    const far = d[name.length][k.length] + (k[0] === name[0] ? 0 : 0.5);
    if (far < least) [best, least] = [known, far];
  }
  return best;
}

/** What to add to the refusal of `arg`: how the option is written, or the one that was probably meant. */
function hint(arg) {
  const [name, ...value] = arg.split('=');
  if (value.length && SETUP_VALUES.has(name)) return ` Write it with a space: ${name} <value>.`;
  if (value.length && SETUP_FLAGS.has(name)) return ` ${name} takes no value.`;
  const near = nearestOption(name);
  return near ? ` Did you mean ${near}?` : '';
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

/** The options of `dodd setup`; anything it doesn't know is refused here, before setup does or asks anything. */
export function parseSetup(argv) {
  const end = argv.indexOf('--');
  const own = end < 0 ? argv : argv.slice(0, end);
  // Behind the `--` too: the core would only print its usage, after everything was installed.
  if (argv.some((a) => a === '--help' || a === '-h')) return { help: true };
  const o = { org: null, yes: false, tag: null, from: null, pass: [] };
  for (let i = 0; i < own.length; i++) {
    let a = own[i];
    let v = null;
    if (a.startsWith('--org=')) [a, v] = ['--org', a.slice(6)];
    if (SETUP_FLAGS.has(a)) {
      if (a === '--yes' || a === '-y') o.yes = true;
      else o.pass.push(a);
      continue;
    }
    if (!SETUP_VALUES.has(a)) {
      throw new SetupUsageError(`${a.startsWith('-') ? 'unknown option' : 'unexpected word'} ${a}: it is not valid for \`dodd setup\`. Nothing was changed.${hint(a)}`);
    }
    v ??= own[++i];
    if (!v || v.startsWith('-')) throw new SetupUsageError(`${a} needs a value. Nothing was changed.`);
    if (a === '--org' || a === '--ws') {
      if (o[a.slice(2)]) throw new SetupUsageError(`${a} is given twice; it takes one folder. Nothing was changed.`);
    }
    // The core's own rules (parseArgs in its setup.mjs), which it applies only after the install.
    if (a === '--name' && (!v.trim() || /[\r\n]/.test(v))) throw new SetupUsageError('--name needs one non-empty line. Nothing was changed.');
    if (a === '--sync' && v !== 'all' && v !== 'none') {
      const wrong = v.split(',').map((s) => s.trim()).filter(Boolean).find((s) => !SETUP_SYNC.includes(s));
      if (wrong) throw new SetupUsageError(`--sync takes ${SETUP_SYNC.join(', ')}, all or none, not ${wrong}. Nothing was changed.`);
    }
    if (a === '--ws') o.ws = path.resolve(v);
    else if (a === '--org' || a === '--tag' || a === '--from') o[a.slice(2)] = v;
    if (a === '--ws' || a === '--name' || a === '--packs' || a === '--sync') o.pass.push(a, v);
  }
  if (o.tag && !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(o.tag)) throw new SetupUsageError(`--tag ${o.tag} is not a v<X.Y.Z> tag. Nothing was changed.`);
  const literal = end < 0 ? [] : argv.slice(end + 1);
  // Behind the `--` these would be ignored here, and setup would install somewhere else.
  const late = literal.find((a) => ['--org', '--ws', '--tag', '--from'].includes(a.split('=')[0]));
  if (late) throw new SetupUsageError(`${late} belongs before the \`--\`. Nothing was changed.`);
  // No core's setup takes a word or a second `--`: only options belong here.
  const stray = literal.length && !literal[0].startsWith('-') ? literal[0] : literal.find((a) => a === '--');
  if (stray) throw new SetupUsageError(`unexpected word ${stray} after the \`--\`: only options go there. Nothing was changed.`);
  // Without the `--` itself, which the core's setup refuses as an option.
  o.pass.push(...literal);
  return o;
}

function checkHost(io) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) throw new CliError(`Dodd needs Node ${MIN_NODE} or newer; this is Node ${process.versions.node}. Install it from https://nodejs.org and run setup again.`);
  const platform = io.platform ?? `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) throw new CliError(`There is no Dodd release for ${platform} (releases: ${PLATFORMS.join(', ')}). ${FROM_SOURCE}`);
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

export async function setup(argv, io) {
  const o = parseSetup(argv);
  if (o.help) {
    io.stdout.write(SETUP_HELP);
    return 0;
  }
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
  // Outside the lock: the core's setup may install packs (taking this same lock) or start the dashboard.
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
    // `dodd --org X setup` is `dodd setup --org X`.
    if (argv[0] === '--org' || argv[0]?.startsWith('--org=')) {
      const org = argv.slice(0, argv[0] === '--org' ? 2 : 1);
      takeOrg(org); // refuses a missing folder
      argv = argv.slice(org.length);
      if (argv.length) argv = [argv[0], ...org, ...argv.slice(1)];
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
    if (cmd === 'setup') return await setup(argv.slice(1), io);
    return await forward(argv, io);
  } catch (e) {
    if (e instanceof CliError || e instanceof FetchError || e instanceof InstallError || e instanceof OrgError || e instanceof LockError) {
      // A release can lack the build for this system: the ones for Macs are optional. A --from folder
      // without any build (the wrong folder) and a file that is still being uploaded are something else.
      const source = e instanceof FetchError && e.code === 'no-asset' && /^release |\(it has: /.test(e.message) ? ` ${FROM_SOURCE}` : '';
      io.stderr.write(`dodd: ${e.message}${source}\n${e instanceof SetupUsageError ? `\n${SETUP_HELP}` : ''}`);
      return e.exitCode ?? 1;
    }
    // Anything else is a bug or the file system: say what, without a stack unless asked.
    io.stderr.write(`dodd: unexpected error: ${e?.message ?? e}${process.env.DODD_DEBUG ? `\n${e?.stack ?? ''}` : ' (set DODD_DEBUG=1 for details)'}\n`);
    return 1;
  }
}
