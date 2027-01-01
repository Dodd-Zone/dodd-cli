// Exclusive lock files with exactly one winner (agent-coordination design,
// principle 3). Plain ESM so release.mjs and the plugin hooks run it under bare
// node; types in locks.d.mts.
//
//   take:     the record is written to a temp file, then hard-linked to the lock
//             name. link() fails with EEXIST when the name exists, so exactly one
//             taker wins and a reader never sees a half-written lock. (Where hard
//             links are not supported, an exclusive-create write is the fallback.)
//   takeover: takers of a stale lock go one at a time through <file>.takeover
//             (exclusive create); the one holding it reads the lock again, and only
//             if it is still the record judged stale renames it to a unique
//             tombstone in <dir>/old/ and takes the name. The others wait and look
//             again, then see the new holder. (Without the guard, a slow taker
//             could rename away the fresh lock a faster one had just made.)
//   update:   the holder rewrites its record atomically (temp file plus rename).
//   release:  the holder moves the file to <dir>/old/.
//
// Windows refuses a rename onto or away from a file another process has open for
// a moment (EPERM, EBUSY, EACCES): those are retried a few times with a backoff.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRIES = 3;
/** A lock file that cannot be parsed and is younger than this is being written: held. One dated further ahead isn't new: the clock was set back since. */
export const UNREADABLE_GRACE_MS = 60_000;

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run fn, again after a short backoff while Windows refuses it for a moment (EPERM, EBUSY, EACCES). */
export function retrying(fn, { retries = RETRIES } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      if (!RETRYABLE.has(e?.code) || attempt >= retries) throw e;
      sleepMs(50 * (attempt + 1));
    }
  }
}

const rand = () => crypto.randomBytes(4).toString('hex');
const tmpName = (file) => `${file}.${process.pid}.${Date.now()}.${rand()}.tmp`;

/** Where tombstones and released locks go: <dir>/old/<name>.<time>.<random><ext>. */
export function tombstonePath(file, now = new Date()) {
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  return path.join(path.dirname(file), 'old', `${base}.${now.toISOString().replace(/[:.]/g, '-')}.${rand()}${ext}`);
}

/**
 * The lock's record, or null when there is no lock. A file that does not parse
 * comes back as { unreadable: true, mtimeMs }.
 */
export function readLock(file) {
  let text;
  let st;
  try {
    st = fs.statSync(file);
    text = retrying(() => fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const rec = JSON.parse(text);
    if (rec && typeof rec === 'object') return rec;
  } catch {
    /* torn or hand-edited */
  }
  return { unreadable: true, mtimeMs: st.mtimeMs };
}

/** Create the lock with the record, or false when it exists. */
function create(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpName(file);
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  try {
    try {
      fs.linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e?.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes(e?.code)) throw e;
    }
    // No hard links here: an exclusive create (a reader may briefly see it empty).
    try {
      fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e?.code === 'EEXIST') return false;
      throw e;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Take the lock. `isStale(holder)` decides whether an existing lock may be taken
 * over (an unreadable lock younger than UNREADABLE_GRACE_MS is never stale: its
 * writer is still at it). Returns
 *   { ok: true, record, previous }    taken; previous is the record taken over, or null
 *   { ok: false, holder, why }        held by someone else
 */
export function takeLock(file, record, { isStale = () => false, now = () => timeBeside(file) } = {}) {
  const judge = (holder) => {
    const fresh = holder.unreadable && Math.abs(now() - holder.mtimeMs) < UNREADABLE_GRACE_MS;
    const verdict = fresh ? false : isStale(holder);
    const stale = typeof verdict === 'object' && verdict !== null ? verdict.stale : !!verdict;
    return { stale, why: (typeof verdict === 'object' && verdict?.why) || (fresh ? 'the lock is being written' : 'held') };
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (let round = 0; round < 4; round++) {
    if (create(file, record)) return { ok: true, record, previous: null };
    const holder = readLock(file);
    if (!holder) continue; // released between our create and read: try again
    const v = judge(holder);
    if (!v.stale) return { ok: false, holder, why: v.why };
    // Takers of a stale lock go one at a time (<file>.takeover, exclusive create):
    // without it, a slow taker that judged the old record stale could rename away
    // the fresh lock a faster taker had just made. The rest wait and look again.
    const guard = `${file}.takeover`;
    if (!takeGuard(guard)) {
      waitWhileExists(guard, 3000);
      continue;
    }
    try {
      const again = readLock(file);
      if (!again) {
        if (create(file, record)) return { ok: true, record, previous: holder };
        continue;
      }
      if (!same(again, holder)) continue; // it changed meanwhile: judge it again
      const tomb = tombstonePath(file);
      try {
        fs.mkdirSync(path.dirname(tomb), { recursive: true });
        retrying(() => fs.renameSync(file, tomb));
      } catch (e) {
        if (e?.code === 'ENOENT') continue;
        if (e?.code !== 'EACCES' && e?.code !== 'EPERM') throw e;
        // old/ can belong to another user (a container's root): the lock goes without a trace, or it would block for good.
        // The tries above took a moment: a lock that is another one by now stays.
        if (!same(readLock(file), holder)) continue;
        retrying(() => fs.rmSync(file, { force: true }));
      }
      if (create(file, record)) return { ok: true, record, previous: holder };
    } finally {
      fs.rmSync(guard, { force: true });
    }
  }
  const holder = readLock(file);
  return { ok: false, holder, why: holder ? judge(holder).why : 'another process took it first' };
}

/** The time by the clock that dates the files beside `file`: two systems on one folder can have clocks that differ. */
export function timeBeside(file) {
  const probe = `${file}.${rand()}.now`;
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
    return fs.statSync(probe).mtimeMs;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/** The takeover guard: exclusive create; one left by a crashed taker (older than 30 s, or as far ahead, by the folder's clock) is removed first. */
function takeGuard(guard) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(guard, `${process.pid}\n`, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      try {
        if (Math.abs(timeBeside(guard) - fs.statSync(guard).mtimeMs) > 30_000) fs.rmSync(guard, { force: true });
        else return false;
      } catch {
        /* gone: try again */
      }
    }
  }
  return false;
}

function waitWhileExists(f, maxMs) {
  const until = Date.now() + maxMs;
  while (fs.existsSync(f) && Date.now() < until) sleepMs(20);
}

/** Rewrite the lock's record (the holder only; the caller checks). Atomic. */
export function updateLock(file, record) {
  const tmp = tmpName(file);
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  try {
    retrying(() => fs.renameSync(tmp, file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Move the lock to <dir>/old/. True when there was one to move. */
export function releaseLock(file) {
  const tomb = tombstonePath(file);
  try {
    fs.mkdirSync(path.dirname(tomb), { recursive: true });
    retrying(() => fs.renameSync(file, tomb));
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}

/** Drop tombstones in <dir>/old/ older than maxAgeMs. Never throws. */
export function pruneTombstones(dir, maxAgeMs = 7 * 86_400_000, now = Date.now()) {
  const old = path.join(dir, 'old');
  let names = [];
  try {
    names = fs.readdirSync(old);
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const f = path.join(old, n);
      if (now - fs.statSync(f).mtimeMs > maxAgeMs) fs.rmSync(f, { force: true });
    } catch {
      /* gone */
    }
  }
}
