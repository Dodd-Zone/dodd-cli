// A lock file for one run: created exclusively, holding the owner's pid. A lock left by
// a process that no longer runs is taken over; a live one makes the caller stop.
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

/** Take `file` as a lock; returns the function that releases it. Throws LockError when held. */
export function acquireLock(file, what) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let pid = 0;
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim());
    } catch { /* removed meanwhile */ }
    if (pidAlive(pid)) throw new LockError(`${what} is in use by another dodd run (process ${pid || 'unknown'}); wait for it, or delete ${file} if none runs.`);
    fs.rmSync(file, { force: true });
  }
  throw new LockError(`could not lock ${what}.`);
}
