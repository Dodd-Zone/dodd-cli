// A lock file for one run: created exclusively, holding the owner's pid. A lock left by
// a process that no longer runs is taken over; a live one makes the caller stop.
//
// Taking over is serialized by a second, short-lived lock, `<file>.break`: only a
// process holding it may delete the main lock, and only after reading the dead pid
// again while it holds it. A live lock is never moved or deleted by anyone but its
// owner, so of several processes racing for one stale lock exactly one holds it.
import fs from 'node:fs';
import path from 'node:path';

export class LockError extends Error {
  constructor(message) {
    super(message);
    this.code = 'busy';
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // a lock being written: treat as held
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Windows answers EPERM, EACCES or EBUSY while another process deletes or reads the
// same file: wait a moment and look again.
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 20));

/**
 * The pid in a lock file: null when there is no file, 0 when it cannot be read (yet).
 * It reads `<pid>`, `<pid> <nonce>` or JSON with a `pid`, so a lock the core's
 * `dodd setup` wrote on the same file is understood too.
 */
const readPid = (file) => {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    return e.code === 'ENOENT' ? null : 0;
  }
  if (text.startsWith('{')) {
    try {
      const pid = JSON.parse(text)?.pid;
      return Number.isInteger(pid) && pid > 0 ? pid : 0;
    } catch {
      return 0;
    }
  }
  const m = /^(\d+)(?:\s|$)/.exec(text);
  return m ? Number(m[1]) : 0;
};

const ageMs = (file) => {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

/** Create `file` holding our pid; true when created, false when it exists (or is busy for a moment). */
function create(file) {
  try {
    fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (TRANSIENT.has(e.code)) {
      pause();
      return false;
    }
    throw e;
  }
}

/**
 * Take `file` as a lock; returns the function that releases it. Throws LockError when
 * held. `staleMs`: a lock older than this is stale even when its pid runs (a reused pid);
 * only for locks held for moments, like installs.json's.
 */
export function acquireLock(file, what, { staleMs = 0 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const breaker = `${file}.break`;
  const busy = (pid) => new LockError(`${what} is in use by another dodd run (process ${pid || 'unknown'}); wait for it, or delete ${file} if none runs.`);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (create(file)) return () => fs.rmSync(file, { force: true });
    const pid = readPid(file);
    if (pid === null || pid === 0) {
      pause(); // released or being written meanwhile: look again
      continue;
    }
    const stale = (p) => !pidAlive(p) || (staleMs > 0 && ageMs(file) > staleMs);
    if (!stale(pid)) throw busy(pid);
    // A dead owner: break the lock, one process at a time.
    if (!create(breaker)) {
      const b = readPid(breaker);
      if (b !== null && b !== 0 && !pidAlive(b)) fs.rmSync(breaker, { force: true }); // a breaker that died mid-break
      pause();
      continue;
    }
    try {
      const again = readPid(file);
      if (again !== null && again !== 0 && stale(again)) fs.rmSync(file, { force: true });
    } finally {
      fs.rmSync(breaker, { force: true });
    }
  }
  throw new LockError(`could not lock ${what}: other runs keep taking it, or ${file} is empty; delete it if no dodd run is going on.`);
}
