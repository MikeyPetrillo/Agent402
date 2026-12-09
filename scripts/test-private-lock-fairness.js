// The cross-process file lock (src/private-file.js privateLockSync) hands the
// lock to a process that has been waiting before a holder that takes it again
// in a tight loop. Without the turn, a holder that releases and re-takes
// within microseconds wins nearly every gap, and a waiter that polls in short
// slices can wait past its bound and be refused (the spend guard's burst on a
// slow runner read spend_ledger_unreadable that way). Offline, child processes.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const pf = JSON.stringify(new URL("../src/private-file.js", import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), "lock-fair-"));
const lock = join(dir, "ledger.json.lock");

// A holder that takes the lock, keeps it about 1 ms (busy, as a read-decide-write
// would), releases it and takes it again at once, for `ms`, then reports its takes.
const HOG = `const { privateLockSync } = await import(${pf});
const end = Date.now() + Number(process.argv[2]);
let takes = 0, misses = 0;
console.log("ready");
while (Date.now() < end) {
  const release = privateLockSync(process.argv[1], { waitMs: 1000 });
  if (!release) { misses++; continue; }
  takes++;
  const t = performance.now(); while (performance.now() - t < 1) { /* hold */ }
  release();
}
console.log(JSON.stringify({ takes, misses }));`;
// A waiter that, once the hog runs, takes the lock N times with a short bound
// and reports how many takes it was refused and its longest wait.
const WAITER = `const { privateLockSync } = await import(${pf});
let refused = 0, longest = 0;
for (let i = 0; i < Number(process.argv[2]); i++) {
  const t = performance.now();
  const release = privateLockSync(process.argv[1], { waitMs: Number(process.argv[3]) });
  longest = Math.max(longest, performance.now() - t);
  if (!release) { refused++; continue; }
  release();
  await new Promise((r) => setTimeout(r, 5));
}
console.log(JSON.stringify({ refused, longest: Math.round(longest) }));`;

function run(source, args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, "--", ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  const lines = [];
  let onLine = null;
  child.stdout.on("data", (d) => {
    out += d;
    let i;
    while ((i = out.indexOf("\n")) >= 0) { const l = out.slice(0, i); out = out.slice(i + 1); lines.push(l); onLine?.(); }
  });
  const nextLine = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("child timed out")), 20_000);
    const check = () => { if (lines.length) { clearTimeout(t); onLine = null; resolve(lines.shift()); } };
    onLine = check; check();
  });
  return { nextLine, child };
}

try {
  // Two hogs and one waiter: the waiter, bounded at 150 ms a take, is never
  // refused and never waits near its bound, while the hogs keep taking.
  const HOG_MS = 2500;
  const hogs = [run(HOG, [lock, String(HOG_MS)]), run(HOG, [lock, String(HOG_MS)])];
  for (const h of hogs) await h.nextLine();
  await new Promise((r) => setTimeout(r, 100));
  const waiter = run(WAITER, [lock, "20", "150"]);
  const w = JSON.parse(await waiter.nextLine());
  const h = await Promise.all(hogs.map(async (x) => JSON.parse(await x.nextLine())));
  ok(h.every((x) => x.takes > 50), `the hogs kept taking the lock while the waiter ran (${h.map((x) => x.takes).join(", ")} takes)`);
  ok(w.refused === 0, `a waiter is handed the lock between a hog's takes, never refused past its bound (${w.refused} of 20 refused)`);
  ok(w.longest < 100, `the waiter's longest wait stays well inside its 150 ms bound (${w.longest} ms)`);
  ok(!existsSync(`${lock}.next`), "no turn marker is left once every waiter has its lock");

  // A turn left by a process that is gone does not hold the lock back.
  {
    const { privateLockSync, privateWriteAtomic } = await import("../src/private-file.js");
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => dead.on("exit", r));
    const { privateLockHost } = await import("../src/private-file.js");
    privateWriteAtomic(`${lock}.next`, JSON.stringify({ token: "gone", pid: dead.pid, host: privateLockHost(), at: Date.now() }));
    const t = performance.now();
    const release = privateLockSync(lock, { waitMs: 200 });
    ok(typeof release === "function" && performance.now() - t < 50, "a turn whose process is gone is passed over at once");
    release?.();
    // A fresh turn another live waiter holds makes a new taker wait, and the
    // control: with no turn held the lock is taken at once.
    privateWriteAtomic(`${lock}.next`, JSON.stringify({ token: "other", pid: process.ppid, host: privateLockHost(), at: Date.now() }));
    const stepped = privateLockSync(lock, { waitMs: 30 });
    ok(stepped === null, "a live waiter's turn makes a taker that arrives later step aside");
    stepped?.();
    rmSync(`${lock}.next`);
    const again = privateLockSync(lock, { waitMs: 30 });
    ok(typeof again === "function", "control: with no turn held the lock is taken at once");
    again?.();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ntest-private-lock-fairness: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
