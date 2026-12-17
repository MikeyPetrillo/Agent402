// The spend ledger's records survive a killed process, its lock is taken over
// by one waiter only, a lock read while it has a second name keeps its
// holder, and a ledger that went missing after it existed refuses paid calls.
// Offline: temp folders and child processes only; nothing is paid.
//
//   node mcp/test-spend-durable.js   (also run by mcp/test.js)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, utimesSync, linkSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ledger from "./spend-ledger.js";
const { SpendLedger, lockFile, spendMarkerOf, SPEND_LEDGER_GONE, readSpendFile } = ledger;
import { lockBeside } from "./staged-write.js";
import { createHeldPayments } from "./held-payments.js";
import { OutsideCaps } from "./outside-caps.js";
import { maxOf } from "./spread-safe.js";

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };
const LEDGER_URL = JSON.stringify(new URL("./spend-ledger.js", import.meta.url).href);
const STAGED_URL = JSON.stringify(new URL("./staged-write.js", import.meta.url).href);
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-durable-")); chmodSync(d, 0o700); dirs.push(d); return d; };
// Every ledger here lives one folder down, so its mark (kept beside the
// config folder) lands in the temp folder and goes with it.
const cfgFile = () => { const d = join(tmp(), "cfg"); mkdirSync(d, { mode: 0o700 }); return join(d, "spend.json"); };
// One instant for every ledger here, the children's too: a run that crosses
// UTC midnight books and reads the same day (a record belongs to the UTC day
// of its own time).
const T = Date.now();
const dayOf = (f) => JSON.parse(readFileSync(f, "utf8")).days?.[ledger.dayKey(T)] || 0;
const journals = (f) => readdirSync(join(f, "..")).filter((n) => n.startsWith("spend.json.journal-"));
const children = new Set();
process.on("exit", () => { for (const c of children) { try { process.kill(c.pid, "SIGKILL"); } catch { /* gone */ } } });
const child = (src) => { const c = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "inherit"] }); children.add(c); return c; };
const lineFrom = (c, re) => new Promise((resolve) => { let buf = ""; c.stdout.on("data", (b) => { buf += b; if (re.test(buf)) resolve(buf); }); });
const exitOf = (c) => new Promise((r) => (c.exitCode !== null || c.signalCode ? r() : c.on("exit", r)));

// SPEND_SECTIONS=1,3 runs only those sections (to show each fails on its own
// without its fix); unset runs all.
const only = String(process.env.SPEND_SECTIONS || "").split(",").filter(Boolean);
const section = (n) => !only.length || only.includes(String(n));

if (process.platform === "win32") {
  console.log("agent402-mcp durable spend: POSIX only (skipped on Windows)");
  process.exit(0);
}

// 1. kill -9 after a confirmed record, while another server holds the lock.
if (section(1)) {
  const f = cfgFile();
  const hold = lockFile(f);
  ok(typeof hold === "function", "control: the lock is taken by this process");
  const c = child(`import { SpendLedger } from ${LEDGER_URL};
    const r = new SpendLedger({ file: ${JSON.stringify(f)}, dayCap: 10, now: () => ${T} }).record(0.3);
    process.stdout.write("recorded " + r + "\\n"); setInterval(() => {}, 1000);`);
  const said = await lineFrom(c, /recorded/);
  ok(/recorded false/.test(said), `the child's record waited for the lock (${said.trim()})`);
  process.kill(c.pid, "SIGKILL");
  await exitOf(c);
  hold();
  ok(!existsSync(f), "control: nothing was written to the spend file while the lock was held");
  const after = new SpendLedger({ file: f, dayCap: 10, now: () => T });
  ok(after.status().day.spentUsd === 0.3, `a record confirmed before kill -9 is still counted (${after.status().day.spentUsd} spent)`);
  ok(after.record(0.1) === true && dayOf(f) === 400000, `the next write folds it in once (${dayOf(f)} micro-USD)`);
  ok(journals(f).length === 0, `the killed process's journal is removed once folded in (${journals(f)})`);
  ok(new SpendLedger({ file: f, dayCap: 10, now: () => T }).status().day.spentUsd === 0.4, "and it is counted once, not twice");
  // Control: with the lock free the record is written before record() returns.
  const g = cfgFile();
  const c2 = child(`import { SpendLedger } from ${LEDGER_URL};
    const r = new SpendLedger({ file: ${JSON.stringify(g)}, dayCap: 10, now: () => ${T} }).record(0.2);
    process.stdout.write("recorded " + r + "\\n"); setInterval(() => {}, 1000);`);
  const said2 = await lineFrom(c2, /recorded/);
  process.kill(c2.pid, "SIGKILL");
  await exitOf(c2);
  ok(/recorded true/.test(said2) && dayOf(g) === 200000 && journals(g).length === 0, `control: a record with the lock free is in the file, with no journal (${said2.trim()})`);
}

// 2. kill -9 in the middle of a run of writes: the file is always whole and
//    holds every record the child said was made.
if (section(2)) {
  const f = cfgFile();
  const c = child(`import { SpendLedger } from ${LEDGER_URL};
    const l = new SpendLedger({ file: ${JSON.stringify(f)}, dayCap: 1e9, now: () => ${T} });
    for (let i = 1; ; i++) { l.record(0.01); process.stdout.write("n" + i + "\\n"); }`);
  const said = await lineFrom(c, /n25\n/);
  process.kill(c.pid, "SIGKILL");
  await exitOf(c);
  const counted = maxOf(said.split("\n").filter((x) => /^n\d+$/.test(x)).map((x) => Number(x.slice(1))));
  let doc = null;
  try { doc = readSpendFile(f); } catch { doc = null; }
  const total = doc?.days?.[ledger.dayKey(T)] || 0;
  ok(doc && total >= counted * 10000, `a write cut by kill -9 leaves a whole file holding every record reported (${counted} reported, ${total / 10000} kept)`);
}

// 3. A lock read while it has a second name (the moment between the link
//    that makes it and the removal of its temp name) keeps its holder.
if (section(3)) {
  const f = join(tmp(), "spend.json"), lock = `${f}.lock`;
  const LIVE = 424242, DEAD = 2 ** 31 - 2;
  const opts = { waitMs: 200, staleMs: 100, alive: (pid) => pid !== DEAD, startOf: () => "s" };
  const old = (Date.now() - 60_000) / 1000;
  const live = JSON.stringify({ pid: LIVE, run: "r", token: "live", start: "s" });
  writeFileSync(lock, live, { mode: 0o600 });
  linkSync(lock, `${lock}.mid.tmp`);
  utimesSync(lock, old, old);
  ok(lockBeside(f, opts) === null && readFileSync(lock, "utf8") === live, "a live holder's lock with a second name, past the no-holder age, is kept");
  rmSync(`${lock}.mid.tmp`);
  ok(lockBeside(f, opts) === null && readFileSync(lock, "utf8") === live, "control: the same lock with one name is kept");
  // Control: the same two-name lock naming a stopped holder is taken over.
  rmSync(lock);
  writeFileSync(lock, JSON.stringify({ pid: DEAD, run: "r", token: "dead", start: "s" }), { mode: 0o600 });
  linkSync(lock, `${lock}.mid.tmp`);
  const took = lockBeside(f, opts);
  ok(typeof took === "function" && took.held(), "control: a two-name lock naming a stopped holder is taken over");
  // A hold whose lock has a second name still knows it holds it, and releases it.
  rmSync(`${lock}.mid.tmp`);
  linkSync(lock, `${lock}.mid.tmp`);
  ok(took.held() === true, "a hold reads its own lock as held while the lock has a second name");
  took();
  ok(!existsSync(lock), "and its release removes it");
  rmSync(`${lock}.mid.tmp`);
}

// 4. Two waiters that judged one lock stale: the one that comes second, after
//    the first already replaced it with a fresh lock, removes nothing. The
//    first waiter's steps run inside this one's, between its judgment and its
//    takeover (the fs calls are wrapped in a child), and a third makes a lock
//    while a mistaken takeover would put the moved lock back.
if (section(4)) {
  const f = join(tmp(), "spend.json"), lock = `${f}.lock`;
  const DEAD = 2 ** 31 - 2;
  const L0 = JSON.stringify({ pid: DEAD, run: "r0", token: "stale", start: "s" });
  const L1 = JSON.stringify({ pid: 424242, run: "r1", token: "first", start: "s" });
  const L3 = JSON.stringify({ pid: 434343, run: "r3", token: "third", start: "s" });
  writeFileSync(lock, L0, { mode: 0o600 });
  const src = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const lock = ${JSON.stringify(lock)};
    const real = { renameSync: fs.renameSync, linkSync: fs.linkSync, openSync: fs.openSync, unlinkSync: fs.unlinkSync, writeFileSync: fs.writeFileSync };
    let busy = false, first = false, third = false;
    const act = (fn) => { busy = true; try { fn(); } finally { busy = false; } };
    // The first waiter takes the stale lock over and makes its own, after this one judged it.
    const firstActs = () => { if (busy || first) return; first = true; act(() => { real.unlinkSync(lock); real.writeFileSync(lock, ${JSON.stringify(L1)}, { mode: 0o600 }); }); };
    fs.renameSync = function (a, b) { if (a === lock) firstActs(); return real.renameSync.apply(this, arguments); };
    fs.openSync = function (p) { if (typeof p === "string" && p.includes(".claim-")) firstActs(); return real.openSync.apply(this, arguments); };
    fs.linkSync = function (a, b) {
      if (!busy && !third && b === lock && typeof a === "string" && a.includes(".stale")) { third = true; act(() => { try { real.writeFileSync(lock, ${JSON.stringify(L3)}, { flag: "wx", mode: 0o600 }); } catch {} }); }
      return real.linkSync.apply(this, arguments);
    };
    syncBuiltinESMExports();
    const { lockBeside } = await import(${STAGED_URL});
    const r = lockBeside(${JSON.stringify(f)}, { waitMs: 300, alive: (pid) => pid !== ${DEAD}, startOf: () => "s" });
    process.stdout.write(JSON.stringify({ took: typeof r === "function", first }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", src], { timeout: 20_000, encoding: "utf8" });
  let out = null;
  try { out = JSON.parse(run.stdout); } catch { out = null; }
  const now = existsSync(lock) ? readFileSync(lock, "utf8") : "(none)";
  ok(out && out.first === true, `control: the first waiter's takeover ran inside this one's (${run.stdout || run.stderr})`);
  ok(out.took === false && now === L1, `the fresh lock the first waiter made is never moved or removed by the second (${now})`);
  ok(readdirSync(join(f, "..")).filter((n) => n.includes(".claim-")).length === 0, "and no claim is left behind");
  // Control: with no one else acting, the stale lock is taken over.
  writeFileSync(lock, L0, { mode: 0o600 });
  const alone = lockBeside(f, { waitMs: 300, alive: (pid) => pid !== DEAD, startOf: () => "s" });
  ok(typeof alone === "function" && alone.held(), "control: a stale lock with no other waiter is taken over");
  alone();
}

// 5. Two processes judge one stale lock at the same moment: one takes it.
for (let round = 0; round < (section(5) ? 3 : 0); round++) {
  const d = tmp(), f = join(d, "spend.json"), lock = `${f}.lock`, go = join(d, "go");
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 31 - 2, run: "r0", token: "stale" }), { mode: 0o600 });
  const racer = () => child(`import { lockBeside } from ${STAGED_URL}; import { existsSync } from "node:fs";
    while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    const r = lockBeside(${JSON.stringify(f)}, { waitMs: 150 });
    const t = Date.now(); let held = Boolean(r);
    while (r && Date.now() - t < 600) held = held && r.held();
    process.stdout.write(JSON.stringify({ took: Boolean(r), held }) + "\\n"); if (r) r();`);
  const cs = [racer(), racer(), racer()];
  const outs = cs.map((c) => lineFrom(c, /\n/));
  await new Promise((r) => setTimeout(r, 300));
  writeFileSync(go, "");
  const res = (await Promise.all(outs)).map((s) => JSON.parse(s));
  await Promise.all(cs.map(exitOf));
  const winners = res.filter((x) => x.took);
  ok(winners.length === 1 && winners[0].held, `three processes racing for one stale lock: exactly one takes it and keeps it (${JSON.stringify(res)})`);
}

// 6. A spend ledger that went missing after it existed refuses paid calls.
if (section(6)) {
  const f = cfgFile(), cfg = join(f, "..");
  const marker = typeof spendMarkerOf === "function" ? spendMarkerOf(f) : join(cfg, "..", "no-mark");
  ok(new SpendLedger({ file: f, dayCap: 1, now: () => T }).refusal(0.5, "x") === null && !existsSync(marker), "control: a first run (no ledger, no mark) reads nothing spent");
  ok(new SpendLedger({ file: f, dayCap: 1, now: () => T }).record(0.4) === true && dayOf(f) === 400000, "control: the record is written");
  rmSync(cfg, { recursive: true, force: true });
  mkdirSync(cfg, { mode: 0o700 });
  const L = new SpendLedger({ file: f, dayCap: 1, now: () => T });
  const refusal = L.refusal(0.5, "x") || "";
  ok(refusal.startsWith("Refused without paying:") && refusal.includes("missing although one was kept there before") && refusal.includes(`delete ${marker}`), `the config folder made again refuses paid calls and says how to start again (${refusal || "not refused"})`);
  ok(existsSync(marker) && !marker.startsWith(cfg), `the mark is kept beside the config folder, not in it (${marker})`);
  let code = null;
  try { L.status(); } catch (e) { code = e.code; }
  ok(code === SPEND_LEDGER_GONE, "the caps' status reads the missing ledger as an error, never as zero");
  L.record(0.1);
  ok(!existsSync(f), "a record does not write a new ledger over the missing one");
  const held = createHeldPayments({ file: f });
  ok(held.full() === true && /missing although one was kept/.test(held.goneProblem() || ""), "held payments refuse new payments and name why");
  const outside = new OutsideCaps({ file: f, env: {} });
  const outsideNo = outside.refusal(0.01, { host: "h.example", payTo: "0xp" })?.text || "";
  ok(/^Refused without paying: the spend ledger .* missing although one was kept/.test(outsideNo), `the outside-seller caps refuse and name why too (${outsideNo.slice(0, 80)})`);
  rmSync(marker);
  ok(new SpendLedger({ file: f, dayCap: 1, now: () => T }).refusal(0.5, "x") === null, "removing the mark starts the count again from zero, on purpose");
  ok(new SpendLedger({ file: f, dayCap: 1, now: () => T }).record(0.1) === true && dayOf(f) === 100000 && existsSync(marker), "and the next record writes a new ledger and its mark");
  // Control: the spend file removed while the folder stays is refused the same way.
  rmSync(f);
  ok(/missing although one was kept/.test(new SpendLedger({ file: f, dayCap: 1, now: () => T }).refusal(0.01, "x") || ""), "control: the spend file removed alone is refused the same way");
}

for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log(`agent402-mcp durable spend: ${pass} checks passed`);
