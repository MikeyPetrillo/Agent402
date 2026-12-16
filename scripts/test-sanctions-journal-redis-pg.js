// The sanctions events store's journal in REAL Redis (LEDGER_JOURNAL_REDIS=on)
// on a REAL Postgres: a row write that fails keeps the row's journal entry
// held by this process until a later write lands it, and only then is the
// entry removed.
//   1. The store refuses the write once: the newest copy stays in the journal,
//      and a replay run again and again over a window never takes it (the
//      process that holds it writes it itself; released, the replay would
//      land it and a later removal could miss where it went).
//   2. The store recovers: the flush lands the row with every attempt and
//      the journal holds nothing for it.
//   3. A graceful exit during the outage: a process counts 20 attempts on one
//      row, the newer copies queued behind an unanswered one, runs the
//      shutdown's flush round (flushSanctionsEvents with flushJournals) and
//      exits at once: the journal holds all 20 for the replay.
//   4. Between copies: the copy already durable stays in the journal while a
//      newer one is on its way (a hard kill then), and when this process never
//      sees the newer one durable (Redis writes paused past the journal's time limit, the
//      local fallback refusing): an older copy goes only once a newer one is.
// Works whichever way the persistence gate reads (entries in Redis, or on the
// local fallback while Redis persistence is off); the log names which. The
// never-durable case in 4 needs Redis to take entries (a failure under CI).
//
//   STATE_DATABASE_URL=postgres://... REDIS_URL=redis://... node scripts/test-sanctions-journal-redis-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { maxOf } from "./lib/spread-safe.js";
requireTestPg({ label: "test-sanctions-journal-redis-pg" });
if (!String(process.env.REDIS_URL || "").trim()) {
  const msg = "test-sanctions-journal-redis-pg: no REDIS_URL; start a local Redis (redis-server --port 26379 --save '' --appendonly yes) and export REDIS_URL=redis://127.0.0.1:26379";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing Redis is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}`);
  process.exit(0);
}
process.env.LEDGER_JOURNAL_REDIS = "on";
const DIR = mkdtempSync(join(tmpdir(), "sanctions-journal-redis-"));
process.env.SANCTIONS_EVENTS_FILE = join(DIR, "events.jsonl");

const sdb = await import("../src/state-db.js");
const { awaitJournalRedisGate } = await import("../src/ledger-journal-redis.js");
const EV = await import("../src/sanctions-events.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stored = async (id) => (await sdb.stateQuery(`SELECT body FROM ${sdb.stateDbSchema()}.records WHERE collection = $1 AND id = $2`, [EV.SANCTIONS_EVENTS_COLLECTION, id])).rows[0]?.body ?? null;
let exit = 1;
try {
  const gate = await awaitJournalRedisGate({ timeoutMs: 5_000 });
  console.log(`# journal entries go to ${gate.open ? "Redis" : `the local fallback (${gate.reason})`}`);
  const addr = "0x" + "b4".repeat(20);
  const ev = { kind: "screen-hit", address: addr, rail: "x402", route: "POST /api/held-redis" };
  const mine = async () => (await EV.__sanctionsJournalEntriesForTests()).filter((e) => e.payload?.address === addr);
  let away = true;
  EV.__setSanctionsStoreHookForTests(async (source) => { if (away && source === "flush") throw new Error("case: store away"); });
  try {
    const first = await EV.recordSanctionsEvent(ev); // refused: kept in the journal
    await EV.recordSanctionsEvent(ev);
    await EV.flushSanctionsEvents(); // refused again
    await EV.__sanctionsJournalSettledForTests();
    const held = await mine();
    const id = held[0]?.payload?.id;
    ok(first === null && held.length === 1 && held[0].payload.attempts === 2 && EV.sanctionsEventWriteLimits().pending === 1, `a write that fails keeps the row's newest copy in the journal (${held.length} entr${held.length === 1 ? "y" : "ies"}, attempts ${held[0]?.payload?.attempts})`);
    // Over a window, replay after replay: the entry stays held here, so none lands it.
    const until = Date.now() + 1_500;
    let replays = 0, landedByReplay = false;
    while (Date.now() < until && !landedByReplay) {
      await EV.replaySanctionsJournal();
      replays++;
      landedByReplay = Boolean(id && (await stored(id)));
      await sleep(50);
    }
    ok(id && !landedByReplay && (await mine()).length === 1, `${replays} replays over 1.5 s leave the entry held by the process whose write failed (landed by a replay: ${landedByReplay})`);
    away = false;
    await EV.flushSanctionsEvents();
    await EV.__sanctionsJournalSettledForTests();
    // The removal reaches the journal on its own schedule: wait for it, with a deadline.
    const deadline = Date.now() + 5_000;
    let left = await mine();
    while (left.length && Date.now() < deadline) { await sleep(50); left = await mine(); }
    const s = await stored(id);
    ok(s?.attempts === 2 && EV.sanctionsEventWriteLimits().pending === 0, `once the store takes it, the row lands with both attempts (${s?.attempts})`);
    ok(left.length === 0, `...and the journal holds nothing more for it (${left.length} left)`);
  } finally { EV.__setSanctionsStoreHookForTests(null); }

  // 3 and 4: another process, with the store away, exits through the
  // shutdown's flush round or is killed between copies; this one reads what
  // its journal holds, as the next process's replay would.
  const WRITER = `
const { awaitJournalRedisGate } = await import(${JSON.stringify(new URL("../src/ledger-journal-redis.js", import.meta.url).href)});
await awaitJournalRedisGate({ timeoutMs: 5000 });
const LM = await import(${JSON.stringify(new URL("../src/ledger-mirror.js", import.meta.url).href)});
const EV = await import(${JSON.stringify(new URL("../src/sanctions-events.js", import.meta.url).href)});
EV.__setSanctionsStoreHookForTests(async (source) => { if (source === "flush") throw new Error("case: store away"); });
const ev = { kind: "screen-hit", address: process.env.CASE_ADDRESS, rail: "x402", route: "POST /api/exit" };
await EV.recordSanctionsEvent(ev);
await EV.__sanctionsJournalSettledForTests();
if (process.env.CASE_MODE === "stuck") {
  // Redis takes no write for a second (past the journal's time limit); the
  // local fallback's path cannot be written: the newer copies are never durable.
  const { createClient } = await import("redis");
  const admin = createClient({ url: process.env.REDIS_URL });
  admin.on("error", () => {});
  await admin.connect();
  await admin.sendCommand(["CLIENT", "PAUSE", "1000", "WRITE"]);
}
for (let i = 1; i < 20; i++) EV.recordSanctionsEvent(ev);
if (process.env.CASE_MODE === "kill") process.kill(process.pid, "SIGKILL");
if (process.env.CASE_MODE === "stuck") {
  await EV.__sanctionsJournalSettledForTests();
  // Past the pause: a removal sent meanwhile has run (Redis may still run the
  // timed-out write of a newer copy then; this process never saw it durable).
  await new Promise((r) => setTimeout(r, 1500));
  process.exit(0);
}
await Promise.allSettled([EV.flushSanctionsEvents(), LM.flushJournals()]);
process.exit(0);
`;
  const runWriter = (mode, address, env = {}) => spawnSync(process.execPath, ["--input-type=module", "-e", WRITER], { env: { ...process.env, CASE_MODE: mode, CASE_ADDRESS: address, ...env }, encoding: "utf8", timeout: 60_000 });
  const heldFor = async (address) => (await EV.__sanctionsJournalEntriesForTests()).filter((e) => e.payload?.address === address).map((e) => e.payload.attempts);
  for (let run = 1; run <= 3; run++) {
    const address = "0x" + (0xc0 + run).toString(16).repeat(20);
    const w = runWriter("exit", address);
    const copies = await heldFor(address);
    ok(w.status === 0 && Math.max(0, maxOf(copies)) === 20 && copies.length <= 2, `a graceful exit during the outage leaves the journal holding all 20 attempts (run ${run}: copies ${JSON.stringify(copies)}, exit ${w.status})`);
  }
  {
    const address = "0x" + "d7".repeat(20);
    const w = runWriter("kill", address);
    const copies = await heldFor(address);
    ok(w.signal === "SIGKILL" && copies.length >= 1 && Math.max(0, maxOf(copies)) >= 1, `a kill between copies leaves the copy already durable in the journal (copies ${JSON.stringify(copies)}, ${w.signal})`);
  }
  // The older copy must be in Redis for this one (its local path refuses).
  if (gate.open) {
    const address = "0x" + "d8".repeat(20);
    const w = runWriter("stuck", address, { SANCTIONS_EVENTS_FILE: "/dev/null/sanctions-case.jsonl", LEDGER_JOURNAL_REDIS_OP_MS: "300" });
    const copies = await heldFor(address);
    ok(w.status === 0 && copies.includes(1), `a newer copy this process never saw durable leaves the older copy in the journal (copies ${JSON.stringify(copies)}, exit ${w.status})`);
  } else if (process.env.CI) ok(false, `the never-durable case needs Redis to take journal entries (gate ${gate.reason}); the lane turns append-only on first`);
  else console.log(`# the never-durable case needs Redis to take journal entries (gate ${gate.reason}); not run`);
  exit = fail ? 1 : 0;
} catch (e) {
  console.error(`FAIL - threw: ${e?.stack || e}`);
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* best effort */ }
  try { await sdb.closeStateDb(); } catch { /* closing */ }
  rmSync(DIR, { recursive: true, force: true });
  console.log(`\ntest-sanctions-journal-redis-pg: ${pass} passed, ${fail} failed`);
  process.exit(exit);
}
