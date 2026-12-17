// Test preload: the calendar clock reads CLOCK_SHIFT_DAYS days ahead (or
// behind, when negative), so a suite can be run as if today were later.
//
//   CLOCK_SHIFT_DAYS=40 node --import ./scripts/lib/clock-shift-preload.js scripts/test-x.js
//   CLOCK_SHIFT_DAYS=40 NODE_OPTIONS="--require /abs/scripts/lib/clock-shift-preload.js" node scripts/test-x.js
//
// Only the second form carries the shift into every node process the suite
// starts (a booted server, a child script) and every worker thread (node runs
// a --require preload in a worker, never an --import one), so a server, its
// workers and its test read one clock; scripts/lib/date-rot.js builds it.
// Under the first, a child that inherits the env runs unshifted beside a
// shifted parent, a mix no real run has: use it for a single process only.
//
// What moves: Date.now(), `new Date()` with no argument, `Date()` called as
// a function (its string) and performance.timeOrigin (the instant
// performance.now() counts from). What does not: a Date built from a value (a
// fixture stays the instant it names), Date.parse, Date.UTC,
// performance.now(), process.hrtime and every timer, so a span, a deadline or
// a timeout is as long as it was (scripts/test-wall-clock-timing.js: spans are
// timed on the ours clock, scripts/lib/ours-clock.js, which this preload does
// not touch). A process outside node (git, a shell's `date`) and a file's
// mtime keep the real clock (UNSHIFTABLE in scripts/lib/date-rot.js names the
// suites that compare one with Date.now()).
//
// A child given an env of its own (a suite that spawns a script with only
// PATH and HOME) is given CLOCK_SHIFT_DAYS and the preload too, so the shift
// follows every node child as it follows the default env.
//
// A suite that passes unshifted and fails shifted compares a fixed date with
// the real clock: scripts/test-date-rot.js runs a named set under a shift and
// fails on any difference.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const days = Number(process.env.CLOCK_SHIFT_DAYS || 0);
if (Number.isFinite(days) && days !== 0 && !globalThis.__clockShiftMs) {
  const SHIFT_MS = Math.round(days * 86_400_000);
  const RealDate = globalThis.Date;
  const realNow = RealDate.now.bind(RealDate);
  const shiftedNow = () => realNow() + SHIFT_MS;
  // A plain function, so it answers both `new Date()` and `Date()`; built on
  // the real constructor, so an instance is a real Date (instanceof, the
  // internal slot every Date method reads, a subclass's super() call).
  function Date(...args) {
    if (new.target === undefined) return new RealDate(shiftedNow()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [shiftedNow()] : args, new.target);
  }
  Object.setPrototypeOf(Date, RealDate); // Date.parse, Date.UTC and any static read through
  Object.defineProperty(Date, "prototype", { value: RealDate.prototype, writable: false });
  Object.defineProperty(Date, "now", { value: function now() { return shiftedNow(); }, writable: true, configurable: true });
  Object.defineProperty(Date, "length", { value: RealDate.length });
  Object.defineProperty(globalThis, "__clockShiftMs", { value: SHIFT_MS, enumerable: false });
  globalThis.Date = Date;
  // performance.timeOrigin is the calendar instant performance.now() counts
  // from, so it moves with the calendar: Date.now() - performance.timeOrigin
  // stays the process's age (src/health-ready.js reads it so).
  const origin = performance.timeOrigin + SHIFT_MS;
  Object.defineProperty(performance, "timeOrigin", { get: () => origin, configurable: true, enumerable: true });

  // An explicit child env carries the shift as the inherited one does.
  const SELF = fileURLToPath(import.meta.url);
  const carry = (env) => {
    if (!env || typeof env !== "object" || env.CLOCK_SHIFT_DAYS !== undefined) return env;
    const opts = String(env.NODE_OPTIONS || "");
    return { ...env, CLOCK_SHIFT_DAYS: process.env.CLOCK_SHIFT_DAYS, NODE_OPTIONS: opts.includes(SELF) ? opts : `${opts ? opts + " " : ""}--require ${SELF}` };
  };
  const withEnv = (args) => {
    // The options object is the last object argument that is not an array (args) or a function (callback).
    for (let i = args.length - 1; i >= 0; i--) {
      const a = args[i];
      if (a && typeof a === "object" && !Array.isArray(a)) { if ("env" in a) args[i] = { ...a, env: carry(a.env) }; break; }
    }
    return args;
  };
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const real = childProcess[name];
    if (typeof real !== "function") continue;
    const wrapped = { [name](...args) { return real.apply(this, withEnv(args)); } }[name];
    // util.promisify.custom (exec, execFile) goes through the same env carry.
    for (const k of Object.getOwnPropertySymbols(real)) wrapped[k] = typeof real[k] === "function" ? function (...args) { return real[k].apply(this, withEnv(args)); } : real[k];
    childProcess[name] = wrapped;
  }
  syncBuiltinESMExports();
}
