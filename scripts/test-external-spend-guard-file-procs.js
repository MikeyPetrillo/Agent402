// The chain-wallet daily ceiling across processes that share one ledger file
// (src/external-spend-guard.js without STATE_DATABASE_URL). Offline.
//
// Without a state database the file is the one record the processes on a
// data directory share. Two real child processes book spends against the same
// chain in turns; their COMBINED spend must stay under one ceiling, and the
// file must hold both processes' rows (a write merges, never replaces). The
// control: one process alone on a fresh file spends up to the ceiling and no
// further, so the refusals above are the shared ledger at work, not a guard
// that refuses everything. The database path is covered by
// scripts/test-external-spend-guard-pg.js.
//
//   node scripts/test-external-spend-guard-file-procs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { privateReadText, privateWriteAtomic } from "../src/private-file.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const CEILING = 1;
const SPEND = 0.3; // three fit under the ceiling, a fourth does not
const offline = JSON.stringify(new URL("./lib/offline-stores.js", import.meta.url).href);
const guard = JSON.stringify(new URL("../src/external-spend-guard.js", import.meta.url).href);

// A child that books one spend per "spend" line on stdin and answers one JSON line each.
const CHILD = `await import(${offline});
const g = await import(${guard});
const { createInterface } = await import("node:readline");
let n = 0;
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() !== "spend") continue;
  n++;
  const payer = "0x" + String(process.pid).padStart(8, "0") + String(n).padStart(32, "0");
  const d = await g.reserveSpend(payer, ${SPEND}, { chain: "base" });
  console.log(JSON.stringify({ ok: d.ok === true, code: d.code || null }));
}`;
// A child that, on "burst N USD", books N spends of USD back to back (no pause
// between them) and answers one JSON line with the outcomes.
const BURST_CHILD = `await import(${offline});
const g = await import(${guard});
const { createInterface } = await import("node:readline");
let n = 0;
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
  const m = /^burst (\\d+) ([0-9.]+)$/.exec(line.trim());
  if (!m) continue;
  const out = [];
  for (let i = 0; i < Number(m[1]); i++) {
    n++;
    const payer = "0x" + String(process.pid).padStart(8, "0") + String(n).padStart(32, "0");
    const d = await g.reserveSpend(payer, Number(m[2]), { chain: "base" });
    out.push(d.ok === true ? "ok" : d.code || "refused");
  }
  console.log(JSON.stringify({ out }));
}`;

function startChild(env, source = CHILD) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const queue = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let j; try { j = JSON.parse(line); } catch { return; } // a module's own log line
    if (waiters.length) waiters.shift()(j); else queue.push(j);
  });
  const next = () => new Promise((res, rej) => {
    if (queue.length) return res(queue.shift());
    const t = setTimeout(() => rej(new Error("child did not answer")), 20_000);
    waiters.push((j) => { clearTimeout(t); res(j); });
  });
  return {
    ready: next,
    spend: async () => { child.stdin.write("spend\n"); return next(); },
    burst: async (count, usd) => { child.stdin.write(`burst ${count} ${usd}\n`); return next(); },
    pid: child.pid,
    stop: () => new Promise((res) => { child.once("exit", res); child.stdin.end(); }),
  };
}

const dir = mkdtempSync(join(tmpdir(), "esg-file-procs-"));
const envFor = (file) => ({ WALLET_DAILY_LEDGER_FILE: file, SOR_WALLET_DAILY_MAX_USD: String(CEILING), EXTERNAL_MAX_UNSETTLED_GLOBAL_USD: "off" });
try {
  // CONTROL: one process alone spends up to the ceiling, then is refused.
  {
    const solo = startChild(envFor(join(dir, "solo.json")));
    await solo.ready();
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await solo.spend());
    await solo.stop();
    ok(out.filter((r) => r.ok).length === 3 && out[3].code === "wallet_daily_ceiling",
      `control: one process spends three of ${SPEND} under a ${CEILING} ceiling and the fourth is refused (${JSON.stringify(out)})`);
  }

  // Two processes, both booted before either spends, on one file, in turns.
  {
    const file = join(dir, "shared.json");
    const a = startChild(envFor(file));
    const b = startChild(envFor(file));
    await a.ready(); await b.ready();
    const out = [];
    for (let i = 0; i < 4; i++) { out.push(await a.spend()); out.push(await b.spend()); }
    await a.stop(); await b.stop();
    const spent = out.filter((r) => r.ok).length * SPEND;
    ok(spent <= CEILING + 1e-9, `two processes on one ledger file spend ${spent.toFixed(2)} together, within one ${CEILING} ceiling (${out.map((r) => (r.ok ? "ok" : r.code)).join(" ")})`);
    ok(out.filter((r) => r.ok).length === 3, "the ceiling is used in full across the two (three spends)");
    ok(out.filter((r) => !r.ok).every((r) => r.code === "wallet_daily_ceiling"), "every refusal is the chain ceiling");
    const body = JSON.parse(privateReadText(file) || "{}");
    const rows = body?.chains?.base || [];
    const owners = new Set(rows.map((r) => r.o).filter(Boolean));
    ok(rows.length === 3 && owners.size === 2, `the file holds both processes' rows, each tagged with its booker (${rows.length} rows, ${owners.size} owners)`);
  }

  // Several processes spending at once, each in a tight loop, on one file: the
  // combined spend never passes one ceiling, the ceiling is used in full, and
  // every booking that passed is a row in the file (no write lost another's).
  {
    const file = join(dir, "burst.json");
    const PROCS = 4, EACH = 120, USD = 1 / 256; // 256 fit under the ceiling (exact in binary), 480 are tried
    const kids = [];
    for (let i = 0; i < PROCS; i++) kids.push(startChild(envFor(file), BURST_CHILD));
    for (const k of kids) await k.ready();
    const results = await Promise.all(kids.map((k) => k.burst(EACH, USD)));
    await Promise.all(kids.map((k) => k.stop()));
    const all = results.flatMap((r) => r.out);
    const passed = all.filter((x) => x === "ok").length;
    const spent = passed * USD;
    ok(all.length === PROCS * EACH, `every spend was answered (${all.length})`);
    ok(spent <= CEILING + 1e-9, `${PROCS} processes spending at once spend ${spent.toFixed(3)} together, within one ${CEILING} ceiling (${passed} passed)`);
    ok(passed === Math.round(CEILING / USD), `the ceiling is used in full across them (${passed} of ${Math.round(CEILING / USD)})`);
    ok(all.filter((x) => x !== "ok").every((x) => x === "wallet_daily_ceiling"), `every refusal is the chain ceiling (${[...new Set(all)].join(",")})`);
    const rows = JSON.parse(privateReadText(file) || "{}")?.chains?.base || [];
    ok(rows.length === passed, `the file holds a row for every spend that passed, none lost (${rows.length} rows, ${passed} passed)`);
    // The processes really overlapped: rows from more than one of them (which
    // ones win the ceiling is the lock's order, not a contract).
    ok(new Set(rows.map((r) => r.o)).size >= 2, `rows from several processes are kept (${new Set(rows.map((r) => r.o)).size} owners of ${PROCS})`);
  }

  // A lock left by a process that is gone is taken over; a lock a live
  // process holds past the wait refuses the spend (fail closed), and once it
  // is released the same spend passes.
  {
    const file = join(dir, "stale.json");
    const lock = `${file}.lock`;
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = dead.pid;
    await new Promise((r) => dead.once("exit", r));
    let alive = true; try { process.kill(deadPid, 0); } catch { alive = false; }
    ok(!alive, `the planted lock's holder is gone (pid ${deadPid})`);
    privateWriteAtomic(lock, JSON.stringify({ token: "dead", pid: deadPid, at: Date.now() }));
    const c = startChild({ ...envFor(file), WALLET_DAILY_LEDGER_LOCK_WAIT_MS: "300" });
    await c.ready();
    const t0 = Date.now();
    const r = await c.spend();
    ok(r.ok === true, `a lock left by a dead process is recovered and the spend passes (${JSON.stringify(r)}, ${Date.now() - t0} ms)`);
    ok(privateReadText(lock) == null, "the recovered lock is released after the booking");
    ok((JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).length === 1, "the booking is in the file");
    // A live holder (this test process, a fresh time): refused after the wait.
    privateWriteAtomic(lock, JSON.stringify({ token: "live", pid: process.pid, at: Date.now() }));
    const held = await c.spend();
    ok(held.ok === false && held.code === "spend_ledger_unreadable", `a lock a live process holds past the wait refuses the spend (${JSON.stringify(held)})`);
    ok((JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).length === 1, "the refused spend booked nothing");
    rmSync(lock, { force: true });
    const after = await c.spend();
    ok(after.ok === true, `CONTROL: the same spend passes once the lock is released (${JSON.stringify(after)})`);
    await c.stop();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
