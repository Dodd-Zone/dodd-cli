// Read-only subset of the core's ops/scripts/lib/update-transaction.mjs.
// No imports from the installed core: its link can be missing mid-switch.
// Like the core, use .dodd/updates even for a workspace with .jarvis state.
import fs from 'node:fs';
import path from 'node:path';
import { retrying } from './locks.mjs';

export const TXN_SCHEMA = 'dodd.update-txn/1';

const BACK = 'rolling-back';
const NEXT = {
  preparing: ['prepared', 'abandoned'], prepared: ['switching', 'abandoned'],
  switching: ['switched', BACK], switched: ['migrated', BACK], migrated: ['verified', BACK], verified: ['committed', BACK],
  [BACK]: ['rolled-back', 'rollback-incomplete'], 'rollback-incomplete': [BACK],
  committed: [], 'rolled-back': [], abandoned: [],
};
export const TXN_STATES = Object.freeze(Object.keys(NEXT));
/** A journal in any other state blocks a new transaction until recovery finishes it. */
export const FINISHED = Object.freeze(['committed', 'rolled-back', 'abandoned']);

const updatesDir = (ws) => path.join(ws, '.dodd', 'updates');
export const txnRoot = (ws) => path.join(updatesDir(ws), 'txn');

const journalFile = (dir) => path.join(dir, 'journal.json');

const coded = (code, message) => Object.assign(new Error(message), { code });

const isRepo = (r) => r && typeof r.name === 'string' && ['core', 'pack'].includes(r.role) && (r.link === null || typeof r.link === 'string')
  && typeof r.dir === 'string' && /^\d+\.\d+\.\d+$/.test(r.version ?? '');
const isSide = (s) => s && typeof s.lock?.present === 'boolean' && Array.isArray(s.repos) && s.repos.every(isRepo);
/** Why a journal cannot be acted on (`journal-schema`), or null. */
function journalProblem(j) {
  if (j?.schema !== TXN_SCHEMA) return `schema ${JSON.stringify(j?.schema)} is not ${TXN_SCHEMA}`;
  if (typeof j.id !== 'string' || !TXN_STATES.includes(j.state) || !isSide(j.from) || (j.to !== null && !isSide(j.to)) || !Number.isInteger(j.pid) || (j.root !== null && typeof j.root !== 'string')) return 'its fields are not a transaction journal';
  return null;
}
function readJournal(dir) {
  const j = JSON.parse(retrying(() => fs.readFileSync(journalFile(dir), 'utf8')));
  const problem = journalProblem(j);
  if (problem) throw coded('journal-schema', `the journal in ${dir}: ${problem}`);
  return j;
}

/**
 * The oldest unfinished journal of this workspace, or null. One that cannot be read or acted on
 * is pending too, as { id, state: 'invalid', code, message }: it blocks a new transaction.
 */
export function pendingTransaction(workspace) {
  const root = txnRoot(path.resolve(workspace));
  for (const id of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    if (!fs.existsSync(journalFile(path.join(root, id)))) continue;
    let j;
    // `refused`: the disk or another program keeps the file from being read. It may be whole.
    try { j = readJournal(path.join(root, id)); } catch (e) { return { id, state: 'invalid', code: e.code === 'journal-schema' ? e.code : 'journal-unreadable', refused: /^E[A-Z0-9]+$/.test(String(e.code)), message: e.message }; }
    if (!FINISHED.includes(j.state)) return j;
  }
  return null;
}

/**
 * The versions root's pending marker, `<root>/update.pending` ({ workspace, journal }): a
 * transaction of one workspace blocks every workspace on the same root until its journal is
 * finished, even after the update lock was released (`rollback-incomplete`) or went stale. The
 * next begin overwrites it; a marker whose journal is finished or missing blocks nothing.
 */
const markerFile = (root) => path.join(root, 'update.pending');
function rootPending(root) {
  if (!root) return null;
  let m;
  try { m = JSON.parse(fs.readFileSync(markerFile(root), 'utf8')); } catch { return null; }
  if (typeof m?.workspace !== 'string' || typeof m.journal !== 'string') return null;
  const dir = path.join(txnRoot(m.workspace), m.journal);
  if (!fs.existsSync(journalFile(dir))) return null; // the marker of a begin that never wrote its journal
  try { if (FINISHED.includes(readJournal(dir).state)) return null; } catch { /* unreadable or invalid: still pending */ }
  return m;
}

/** As in begin(): this workspace first, then any other one sharing its versions root. */
export function blockingUpdate(workspace, root) {
  const pending = pendingTransaction(workspace);
  if (pending) return { ...pending, workspace };
  const other = rootPending(root);
  return other && { workspace: other.workspace, id: other.journal, state: 'unfinished' };
}
