// One contender in the lock race (test/lock.test.mjs): wait for the start time, try the
// lock, and while holding it count how many processes say they hold it too.
import fs from 'node:fs';
import path from 'node:path';
import { acquireLock } from '../../src/lock.mjs';

const [file, holders, startAt] = process.argv.slice(2);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < Number(startAt)) sleep(1);
let release;
try {
  release = acquireLock(file, 'the test lock');
} catch (e) {
  process.stdout.write(JSON.stringify({ held: false, code: e.code }));
  process.exit(0);
}
const mine = path.join(holders, `${process.pid}`);
fs.writeFileSync(mine, '');
let max = 0;
for (let i = 0; i < 20; i++) {
  max = Math.max(max, fs.readdirSync(holders).length);
  sleep(10);
}
fs.rmSync(mine);
release();
process.stdout.write(JSON.stringify({ held: true, max }));
