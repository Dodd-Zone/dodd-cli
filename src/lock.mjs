// The CLI's two locks, on the core's lock protocol (src/locks.mjs is a byte-identical
// copy of the core's packages/core-lib/src/locks.mjs; test/sync-core.test.mjs checks
// it). ~/.dodd/installs.json.lock is shared with the core's `dodd setup`, so both sides
// must take it the same way.
//
// The record is { pid, startedAt, by }. A holder is stale when its process is gone, or,
// with `staleMs`, when it started longer ago than that (a reused pid). An unreadable lock
// younger than UNREADABLE_GRACE_MS is being written and is held; an older one is stale.
// Released locks and taken-over ones go to <dir>/old/, pruned after a week.
import path from 'node:path';
import { pruneTombstones, releaseLock, takeLock } from './locks.mjs';

export class LockError extends Error {
  constructor(message) {
    super(message);
    this.code = 'busy';
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Is a lock record stale? `staleMs` > 0 adds an age limit (for locks held for moments). */
export function holderGone(holder, { staleMs = 0, now = Date.now() } = {}) {
  if (holder.unreadable) return true; // takeLock already keeps a young unreadable lock held
  if (!pidAlive(holder.pid)) return true;
  const started = Date.parse(holder.startedAt ?? '');
  return staleMs > 0 && Number.isFinite(started) && now - started > staleMs;
}

/**
 * Take `file` as a lock; returns the function that releases it. Throws LockError when
 * another live run holds it. `staleMs`: see holderGone.
 */
export function acquireLock(file, what, { staleMs = 0, by = 'dodd-cli' } = {}) {
  const record = { pid: process.pid, startedAt: new Date().toISOString(), by };
  const taken = takeLock(file, record, { isStale: (h) => holderGone(h, { staleMs }) });
  if (!taken.ok) {
    const pid = taken.holder?.pid;
    throw new LockError(`${what} is in use by another dodd run (process ${pid || 'unknown'}, ${taken.why}); wait for it, or delete ${file} if none runs.`);
  }
  return () => {
    releaseLock(file);
    pruneTombstones(path.dirname(file));
  };
}
