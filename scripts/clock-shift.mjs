// clock-shift.mjs — a node `--import` preload that runs the process a year ahead (#386).
//
//   NODE_OPTIONS="--import=file:///…/scripts/clock-shift.mjs" node --test …
//
// qa.mjs's verdict run repeats the test gate under it, so a test that hard-codes a date
// ("valid until 2027-03-01") fails today instead of on that day on main. Only "now" moves:
// `Date.now()`, `new Date()` and `Date()`; an explicit `new Date(x)`, `Date.parse` and
// `Date.UTC` are untouched, and dates node makes itself (fs.Stats) are still `instanceof Date`.
// `performance` keeps the real clock. Loading it twice in one process shifts once.
//
// File times move with it: fs stat calls read every time a year ahead and utimes calls write
// it back a year earlier, so the disk keeps the real clock while a shifted process sees the
// file it just wrote as new — else a hook that prunes week-old state deletes its own write.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const KEY = Symbol.for('claude.clockShift');
export const SHIFT_MS = 365 * 864e5;

const TIMES = ['atime', 'mtime', 'ctime', 'birthtime'];

/** `st` (a Stats or BigIntStats, or undefined) with every time a year ahead, in place. */
function shiftStats(st, Real) {
  if (!st || typeof st !== 'object') return st;
  for (const t of TIMES) {
    const ms = st[`${t}Ms`];
    if (typeof ms === 'bigint') {
      st[`${t}Ms`] = ms + BigInt(SHIFT_MS);
      if (typeof st[`${t}Ns`] === 'bigint') st[`${t}Ns`] += BigInt(SHIFT_MS) * 1_000_000n;
      Object.defineProperty(st, t, { value: new Real(Number(st[`${t}Ms`])), writable: true, enumerable: true, configurable: true });
    } else if (typeof ms === 'number') {
      st[`${t}Ms`] = ms + SHIFT_MS;
      Object.defineProperty(st, t, { value: new Real(st[`${t}Ms`]), writable: true, enumerable: true, configurable: true });
    }
  }
  return st;
}

/** A utimes time (Date, ms-bearing value, or seconds as a number/numeric string) a year earlier. */
function unshiftTime(t, Real) {
  if (t instanceof Real) return new Real(t.getTime() - SHIFT_MS);
  if (typeof t === 'number' || (typeof t === 'string' && t.trim() !== '' && Number.isFinite(Number(t)))) return Number(t) - SHIFT_MS / 1000;
  return t; // anything else: node's own validation reports it
}

function patchFs(Real) {
  const syncStat = (fn) => (...a) => shiftStats(fn(...a), Real);
  const cbStat = (fn) => (...a) => {
    const cb = a.at(-1);
    if (typeof cb === 'function') a[a.length - 1] = (err, st) => cb(err, shiftStats(st, Real));
    return fn(...a);
  };
  const asyncStat = (fn) => async (...a) => shiftStats(await fn(...a), Real);
  const times = (fn) => (target, atime, mtime, ...rest) => fn(target, unshiftTime(atime, Real), unshiftTime(mtime, Real), ...rest);
  const wrap = (obj, names, how) => {
    for (const n of names) if (typeof obj[n] === 'function') obj[n] = how(obj[n]);
  };
  wrap(fs, ['statSync', 'lstatSync', 'fstatSync'], syncStat);
  wrap(fs, ['stat', 'lstat', 'fstat'], cbStat);
  wrap(fs, ['utimesSync', 'lutimesSync', 'futimesSync', 'utimes', 'lutimes', 'futimes'], times);
  wrap(fs.promises, ['stat', 'lstat'], asyncStat);
  wrap(fs.promises, ['utimes', 'lutimes'], times);
  syncBuiltinESMExports(); // `import { statSync } from 'node:fs'` binds the wrapped functions
}

if (!globalThis[KEY]) {
  const Real = globalThis.Date;
  const now = () => Real.now() + SHIFT_MS;
  function Date(...args) {
    if (!new.target) return new Real(now()).toString();
    return Reflect.construct(Real, args.length ? args : [now()], new.target);
  }
  Object.setPrototypeOf(Date, Real); // parse, UTC and the rest
  Date.prototype = Real.prototype;
  Date.now = now;
  globalThis.Date = Date;
  patchFs(Real);
  globalThis[KEY] = { real: Real, shiftMs: SHIFT_MS };
}
