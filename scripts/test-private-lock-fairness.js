// The cross-process file lock (src/private-file.js privateLockSync) hands the
// lock to a process that has been waiting before a holder that takes it again
// in a tight loop. Without the turn, a holder that releases and re-takes
// within microseconds wins nearly every gap, and a waiter that polls in short
// slices can wait past its bound and be refused (the spend guard's burst on a
// slow runner read spend_ledger_unreadable that way). Offline, child processes.
//
// Fairness is judged by order, never by wall time: every take is a line in a
// log written under the lock, and each hog take notes whether the waiter's
// turn was standing when it took. Once the waiter holds the turn, a hog can
// take at most once more (a take already past its turn check when the turn
// was claimed), so the waiter is granted the lock before the hogs complete
// more than one take each. Wall clocks appear only as safety caps in seconds.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const pf = JSON.stringify(new URL("../src/private-file.js", import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), "lock-fair-"));
const lock = join(dir, "ledger.json.lock");
const log = join(dir, "takes.log");
const stop = join(dir, "stop");
const waiterPid = join(dir, "waiter.pid");
const HOGS = 2, WAITS = 20;
const SAFETY_MS = 60_000; // a cap only: no assertion reads a duration

// A holder that takes the lock, keeps it a moment (busy, as a read-decide-write
// would), notes under the lock whether the waiter's turn stands, releases it
// and takes it again at once, until told to stop.
const HOG = `const { privateLockSync } = await import(${pf});
const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
const [lock, log, stop, pidFile] = process.argv.slice(1);
const cap = Date.now() + ${SAFETY_MS};
const waiter = () => { try { return readFileSync(pidFile, "utf8").trim(); } catch { return null; } };
const turnPid = () => { try { return String(JSON.parse(readFileSync(lock + ".next", "utf8")).pid); } catch { return null; } };
console.log("ready");
while (!existsSync(stop) && Date.now() < cap) {
  const release = privateLockSync(lock, { waitMs: ${SAFETY_MS} });
  if (!release) continue;
  const w = waiter();
  appendFileSync(log, (w && turnPid() === w ? "HT" : "H") + "\\n");
  for (let i = 0; i < 20000; i++) { /* hold */ }
  release();
}
console.log("done");`;
// A waiter that takes the lock WAITS times. Each take first tries once with no
// wait: a take that finds the lock free is not contended and is not judged.
// A contended take then waits (claiming the turn) and logs W under the lock.
const WAITER = `const { privateLockSync } = await import(${pf});
const { appendFileSync, writeFileSync } = await import("node:fs");
const [lock, log, pidFile, n] = process.argv.slice(1);
writeFileSync(pidFile, String(process.pid));
let contended = 0, refused = 0;
for (let i = 0; i < Number(n); i++) {
  let release = privateLockSync(lock, { waitMs: 0 });
  if (release) { appendFileSync(log, "U\\n"); release(); }
  else {
    contended++;
    release = privateLockSync(lock, { waitMs: ${SAFETY_MS} });
    if (!release) { refused++; continue; }
    appendFileSync(log, "W\\n");
    release();
  }
  await new Promise((r) => setTimeout(r, 2));
}
console.log(JSON.stringify({ contended, refused }));`;

function run(source, args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, "--", ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let buf = "";
  const lines = [];
  let onLine = null;
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); onLine?.(); }
  });
  const nextLine = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("child gave no answer inside the safety cap")), SAFETY_MS + 10_000);
    const check = () => { if (lines.length) { clearTimeout(t); onLine = null; resolve(lines.shift()); } };
    onLine = check; check();
  });
  return { nextLine, child };
}

try {
  writeFileSync(log, "");
  const hogs = Array.from({ length: HOGS }, () => run(HOG, [lock, log, stop, waiterPid]));
  for (const h of hogs) await h.nextLine();
  const waiter = run(WAITER, [lock, log, waiterPid, String(WAITS)]);
  const w = JSON.parse(await waiter.nextLine());
  writeFileSync(stop, "");
  for (const h of hogs) await h.nextLine();

  const takes = readFileSync(log, "utf8").split("\n").filter(Boolean);
  // For each contended waiter take, the hog takes made while its turn stood.
  const runs = [];
  let n = 0;
  for (const t of takes) {
    if (t === "HT") n++;
    else if (t === "W") { runs.push(n); n = 0; }
    else if (t === "U") n = 0;
  }
  const hogTakes = takes.filter((t) => t[0] === "H").length;
  ok(hogTakes > WAITS, `the hogs kept taking the lock while the waiter ran (${hogTakes} hog takes)`);
  ok(w.contended >= WAITS / 4 && runs.length === w.contended, `the waiter found the lock held and waited for it (${w.contended} of ${WAITS} takes contended)`);
  ok(w.refused === 0, `every contended take was granted (${w.refused} refused)`);
  const worst = Math.max(0, maxOf(runs));
  ok(worst <= HOGS, `once the waiter holds its turn the hogs take at most once each before it (most hog takes inside one turn: ${worst}; per take: ${runs.join(",")})`);
  ok(!existsSync(`${lock}.next`), "no turn marker is left once every waiter has its lock");

  // A turn left by a process that is gone does not hold the lock back: with
  // the turn stale only after 10 s and a 5 s wait, a take succeeds only by
  // passing it over.
  const { privateLockSync, privateWriteAtomic, privateLockHost } = await import("../src/private-file.js");
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => dead.on("exit", r));
  privateWriteAtomic(`${lock}.next`, JSON.stringify({ token: "gone", pid: dead.pid, host: privateLockHost(), at: Date.now() }));
  const release = privateLockSync(lock, { waitMs: 5000 });
  ok(typeof release === "function", "a turn whose process is gone is passed over");
  release?.();
  // A turn another live waiter holds (the parent of this process) makes every
  // later taker step aside for as long as it stands; the control: with no
  // turn standing the lock is taken.
  privateWriteAtomic(`${lock}.next`, JSON.stringify({ token: "other", pid: process.ppid, host: privateLockHost(), at: Date.now() }));
  const stepped = privateLockSync(lock, { waitMs: 1000 });
  ok(stepped === null, "a live waiter's turn makes a taker that arrives later step aside");
  stepped?.();
  rmSync(`${lock}.next`);
  const again = privateLockSync(lock, { waitMs: 5000 });
  ok(typeof again === "function", "control: with no turn standing the lock is taken");
  again?.();
  // THE LINE: with several waiters the turn goes in arrival order. Three
  // waiters join; only the first may claim the turn, then the next once it
  // leaves, and a ticket left by a process that is gone is passed over. (The
  // spend guard's four-process burst on a loaded runner read
  // spend_ledger_unreadable when a waiter lost the turn race again and again.)
  {
    const { __waiterLineForTests: lineFor } = await import("../src/private-file.js");
    const L = join(dir, "line.lock");
    const tok = (c) => c.repeat(32);
    const a = lineFor(L, tok("a")), b = lineFor(L, tok("b")), c = lineFor(L, tok("c"));
    ok(a.first() === true, "the first waiter to join is first in line");
    await new Promise((r) => setTimeout(r, 3)); // a later arrival time
    ok(b.first() === false, "a waiter that joins later is not first while the earlier one waits");
    await new Promise((r) => setTimeout(r, 3));
    ok(c.first() === false && b.first() === false, "nor is the one after it");
    a.leave();
    ok(b.first() === true && c.first() === false, "once the first leaves, the next in arrival order is first, and only it");
    b.leave();
    ok(c.first() === true, "then the last");
    c.leave();
    // A ticket of a process that is gone, ahead in line, is passed over and removed.
    const goneProc = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => goneProc.on("exit", r));
    const { mkdirSync, writeFileSync: wf, readdirSync } = await import("node:fs");
    mkdirSync(`${L}.q`, { recursive: true });
    const oldName = `${String(Date.now() - 1000).padStart(15, "0")}.${tok("d")}`;
    wf(`${L}.q/${oldName}`, JSON.stringify({ token: tok("d"), pid: goneProc.pid, host: privateLockHost(), at: Date.now() - 1000 }), { mode: 0o600 });
    const e = lineFor(L, tok("e"));
    ok(e.first() === true && !readdirSync(`${L}.q`).includes(oldName), "a ticket left by a process that is gone is passed over and removed");
    // Control: a live process's older ticket keeps its place.
    const liveName = `${String(Date.now() - 1000).padStart(15, "0")}.${tok("f")}`;
    wf(`${L}.q/${liveName}`, JSON.stringify({ token: tok("f"), pid: process.ppid, host: privateLockHost(), at: Date.now() }), { mode: 0o600 });
    ok(e.first() === false, "control: a live waiter's older ticket keeps its place ahead");
    e.leave();
  }
  // ONE HOLDER, NOT THE WHOLE WAIT (maxWaitMs): a line that keeps moving
  // (the lock passes from take to take, each held well under the bound, all
  // of them together well over it) is waited out; one take that keeps the
  // lock past the bound is refused while it still holds it. (The spend
  // guard's four-process burst read spend_ledger_unreadable when takes ahead
  // in line, each short, added up past one bound on the whole wait.)
  {
    const L = join(dir, "relay.lock");
    // A child that writes the lock as a live holder: a new take every `everyMs`
    // `times` times (the same take throughout when `same`), then frees it.
    const RELAY = `const { privateWriteAtomic, privateLockHost } = await import(${pf});
const { unlinkSync } = await import("node:fs");
const [lock, everyMs, times, same] = process.argv.slice(1);
const take = (i) => privateWriteAtomic(lock, JSON.stringify({ token: same === "1" ? "s".repeat(32) : String(i).padStart(32, "0"), pid: process.pid, host: privateLockHost(), at: Date.now() }));
take(0);
console.log("ready");
for (let i = 1; i < Number(times); i++) { await new Promise((r) => setTimeout(r, Number(everyMs))); take(i); }
await new Promise((r) => setTimeout(r, Number(everyMs)));
unlinkSync(lock);
console.log("done");`;
    const relay = async (everyMs, times, same, opts) => {
      const r = run(RELAY, [L, String(everyMs), String(times), same ? "1" : "0"]);
      await r.nextLine();
      const release = privateLockSync(L, opts);
      let holder = null;
      try { holder = JSON.parse(readFileSync(L, "utf8")).token; } catch { holder = null; }
      release?.();
      await r.nextLine();
      return { taken: typeof release === "function", holder };
    };
    let v = await relay(30, 30, false, { waitMs: 400, maxWaitMs: 10_000 });
    ok(v.taken, "a line that keeps moving, each take short and all of them past the bound, is waited out under maxWaitMs");
    v = await relay(30, 30, false, { waitMs: 400 });
    ok(!v.taken, "control: without maxWaitMs the same line is refused at the bound, as before");
    v = await relay(1500, 2, true, { waitMs: 400, maxWaitMs: 10_000 });
    ok(!v.taken && v.holder === "s".repeat(32), `one take that keeps the lock past the bound is refused while it still holds it (holder at refusal: ${v.holder ? "the same take" : "none"})`);
  }
} finally {
  writeFileSync(stop, "");
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ntest-private-lock-fairness: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
