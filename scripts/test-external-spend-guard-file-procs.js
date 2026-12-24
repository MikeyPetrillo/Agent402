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
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { waitUntil } from "./lib/wait-until.js";
import { privateReadText, privateWriteAtomic, privateLockHost } from "../src/private-file.js";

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

// A child that, on "steal", has the lock taken over by another holder in the
// middle of its next decision (after the lock is taken, before the booking)
// and then books one spend; "spend" books one as CHILD does.
const pf = JSON.stringify(new URL("../src/private-file.js", import.meta.url).href);
const STEAL_CHILD = `await import(${offline});
const g = await import(${guard});
const { privateWriteAtomic } = await import(${pf});
const { createInterface } = await import("node:readline");
let n = 0;
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = line.trim();
  if (cmd !== "spend" && cmd !== "steal") continue;
  n++;
  let stole = false;
  if (cmd === "steal") g.__onFileLockCheck((lock) => { stole = true; privateWriteAtomic(lock, JSON.stringify({ token: "thief", pid: process.pid, at: Date.now() })); });
  const payer = "0x" + String(process.pid).padStart(8, "0") + String(n).padStart(32, "0");
  const d = await g.reserveSpend(payer, ${SPEND}, { chain: "base" });
  console.log(JSON.stringify({ ok: d.ok === true, code: d.code || null, stole }));
}`;

// A child for the paid-back rule (SOR_WALLET_DAILY_PAID_BACK=on): "paid" books
// one spend and clears it as a covered purchase, "spend" books one, "owe" marks
// the last cleared one's charge as owed back, "read" folds the file in and
// answers what this process counts.
const PAID_CHILD = `await import(${offline});
const g = await import(${guard});
const { createInterface } = await import("node:readline");
let last = null;
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = line.trim();
  if (cmd === "paid" || cmd === "spend") {
    const d = await g.reserveSpend(null, ${SPEND}, { chain: "base" });
    if (d.ok && cmd === "paid") { g.spendPaidBack([d.handle], ${SPEND}); last = d.handle; }
    console.log(JSON.stringify({ ok: d.ok === true, code: d.code || null, paidOut: /paid out the most/.test(d.reason || "") }));
  } else if (cmd === "owe") {
    console.log(JSON.stringify({ ok: g.spendOwedBack([last]) }));
  } else if (cmd === "read") {
    await g.maySpend(null, 0, { chain: "base" });
    console.log(JSON.stringify({ counted: g.walletDailySpentUsd("base"), paidOut: g.walletDailyPaidOutUsd("base") }));
  }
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
    steal: async () => { child.stdin.write("steal\n"); return next(); },
    burst: async (count, usd) => { child.stdin.write(`burst ${count} ${usd}\n`); return next(); },
    send: async (cmd) => { child.stdin.write(`${cmd}\n`); return next(); },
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

  // The paid-back rule across two processes on one file: a purchase one
  // process cleared is no spend under the other's ceiling and still counts as
  // paid out there; a charge owed back afterwards counts for both again; and
  // CONTROL, a process without the switch reads every purchase in the same
  // file as counted.
  {
    const file = join(dir, "paid-back.json");
    const on = { ...envFor(file), SOR_WALLET_DAILY_PAID_BACK: "on", SOR_WALLET_DAILY_GROSS_USD: String(5 * SPEND) };
    const near = (x, y) => Math.abs(x - y) < 1e-9;
    const a = startChild(on, PAID_CHILD);
    const b = startChild(on, PAID_CHILD);
    await a.ready(); await b.ready();
    const cleared = [];
    for (let i = 0; i < 3; i++) cleared.push(await a.send("paid"));
    ok(cleared.every((r) => r.ok), `one process buys three of ${SPEND} and each is covered by its buyer's payment`);
    // The clearing reaches the file on the ledger's short write delay.
    const folded = () => (JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).filter((r) => r.back === true);
    await waitUntil(() => folded().length === 1 && folded()[0].n === 3, { stepMs: 100 });
    ok(folded().length === 1 && folded()[0].n === 3 && near(folded()[0].usd, 3 * SPEND), `the file holds the three as one cleared row (${JSON.stringify(folded())})`);
    const seen = await b.send("read");
    ok(seen.counted === 0 && near(seen.paidOut, 3 * SPEND), `the other process counts none of them as spend and all of them as paid out (${JSON.stringify(seen)})`);
    const more = [await b.send("spend"), await b.send("spend"), await b.send("spend")];
    ok(more[0].ok && more[1].ok && !more[2].ok && more[2].code === "wallet_daily_ceiling" && more[2].paidOut === true,
      `it buys two more, and a third is refused by the ceiling on everything paid out across both (${JSON.stringify(more)})`);
    const owed = await a.send("owe");
    const after = await b.send("read");
    ok(owed.ok === true && near(after.counted, 3 * SPEND) && near(after.paidOut, 5 * SPEND), `a charge owed back counts under the other process's ceiling at once (${JSON.stringify(after)})`);
    const rows = JSON.parse(privateReadText(file) || "{}")?.chains?.base || [];
    ok(rows.length === 4 && rows.filter((r) => r.back === true).length === 1 && rows.find((r) => r.back === true).n === 2, `the file holds two cleared in one row, the owed one and the other process's two (${rows.length} rows)`);
    const c = startChild(envFor(file), PAID_CHILD);
    await c.ready();
    const plain = await c.send("read");
    ok(near(plain.counted, 5 * SPEND) && near(plain.paidOut, 5 * SPEND), `CONTROL: without the switch a process reads every purchase in that file as counted (${JSON.stringify(plain)})`);
    const refused = await c.send("spend");
    ok(refused.ok === false && refused.code === "wallet_daily_ceiling" && refused.paidOut === false, "and is refused by the one ceiling, as before");
    await a.stop(); await b.stop(); await c.stop();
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
    // Written by another host (a container sharing the volume: its own pid
    // numbers): the pid says nothing here, so a fresh lock is waited on and
    // the spend refused, never taken over by the pid.
    privateWriteAtomic(lock, JSON.stringify({ token: "far", pid: deadPid, host: "another-container|pid:[1]|boot", at: Date.now() }));
    const c = startChild({ ...envFor(file), WALLET_DAILY_LEDGER_LOCK_WAIT_MS: "300" });
    await c.ready();
    const far = await c.spend();
    ok(far.ok === false && far.code === "spend_ledger_unreadable", `a fresh lock from another host is not taken over by its pid (${JSON.stringify(far)})`);
    // Written on this host by a process that is gone: taken over at once.
    privateWriteAtomic(lock, JSON.stringify({ token: "dead", pid: deadPid, host: privateLockHost(), at: Date.now() }));
    const t0 = Date.now();
    const r = await c.spend();
    ok(r.ok === true, `a lock left by a dead process is recovered and the spend passes (${JSON.stringify(r)}, ${Date.now() - t0} ms)`);
    ok(privateReadText(lock) == null, "the recovered lock is released after the booking");
    ok((JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).length === 1, "the booking is in the file");
    // A live holder (this test process, a fresh time): refused after the wait.
    privateWriteAtomic(lock, JSON.stringify({ token: "live", pid: process.pid, host: privateLockHost(), at: Date.now() }));
    const held = await c.spend();
    ok(held.ok === false && held.code === "spend_ledger_unreadable", `a lock a live process holds past the wait refuses the spend (${JSON.stringify(held)})`);
    ok((JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).length === 1, "the refused spend booked nothing");
    rmSync(lock, { force: true });
    const after = await c.spend();
    ok(after.ok === true, `CONTROL: the same spend passes once the lock is released (${JSON.stringify(after)})`);
    await c.stop();
  }

  // A lock lost to another holder between its take and the booking (a
  // stale-takeover race): the spend is refused and nothing is written over
  // the new holder's file; CONTROL: the next spend, lock kept, passes.
  {
    const file = join(dir, "lost.json");
    const lock = `${file}.lock`;
    const c = startChild(envFor(file), STEAL_CHILD);
    await c.ready();
    const lost = await c.steal();
    ok(lost.stole === true && lost.ok === false && lost.code === "spend_ledger_unreadable", `a spend whose lock was taken over mid-decision is refused (${JSON.stringify(lost)})`);
    ok(privateReadText(file) == null, "nothing was written to the ledger under a lost lock");
    ok(JSON.parse(privateReadText(lock) || "{}").token === "thief", "the new holder's lock is left in place");
    rmSync(lock, { force: true });
    const kept = await c.spend();
    ok(kept.ok === true && (JSON.parse(privateReadText(file) || "{}")?.chains?.base || []).length === 1, `CONTROL: with the lock kept the spend passes and is booked (${JSON.stringify(kept)})`);
    await c.stop();
  }

  // A ledger file that is there but cannot be read (a link at its path, or a
  // body that is not a ledger) refuses the chain spend, as the lock does;
  // CONTROL: once the path is a readable ledger again the spend passes.
  {
    const file = join(dir, "unreadable.json");
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ chains: {} }));
    symlinkSync(target, file);
    const c = startChild(envFor(file));
    await c.ready();
    const viaLink = await c.spend();
    ok(viaLink.ok === false && viaLink.code === "spend_ledger_unreadable", `a link at the ledger's path refuses the chain spend (${JSON.stringify(viaLink)})`);
    rmSync(file);
    writeFileSync(file, "{not json");
    const garbled = await c.spend();
    ok(garbled.ok === false && garbled.code === "spend_ledger_unreadable", `a ledger that does not parse refuses the chain spend (${JSON.stringify(garbled)})`);
    rmSync(file);
    const after = await c.spend();
    ok(after.ok === true, `CONTROL: with no file in the way the same spend passes (${JSON.stringify(after)})`);
    await c.stop();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
