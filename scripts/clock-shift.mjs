// clock-shift.mjs — a node `--import` preload that runs the process a year ahead (#386).
//
//   NODE_OPTIONS="--import=file:///…/scripts/clock-shift.mjs" node --test …
//
// qa.mjs's verdict run repeats the test gate under it, so a test that hard-codes a date
// ("valid until 2027-03-01") fails today instead of on that day on main. Only "now" moves:
// `Date.now()`, `new Date()` and `Date()`; an explicit `new Date(x)`, `Date.parse` and
// `Date.UTC` are untouched, and dates node makes itself (fs.Stats) are still `instanceof Date`.
// `performance` keeps the real clock. Loading it twice in one process shifts once.

const KEY = Symbol.for('claude.clockShift');
export const SHIFT_MS = 365 * 864e5;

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
  globalThis[KEY] = { real: Real, shiftMs: SHIFT_MS };
}
