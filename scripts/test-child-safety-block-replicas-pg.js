// Two processes, one child-safety store (src/child-safety-events.js) on a REAL
// Postgres: a wallet the operator marks reported on replica A is refused
// before settlement on replica B within B's re-read interval, with no restart.
// B boots first (its boot read finds nothing), so only the re-read can carry
// the mark. Under CI a missing database fails (scripts/lib/test-pg.js).
//   STATE_DATABASE_URL=postgres://... node scripts/test-child-safety-block-replicas-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-child-safety-block-replicas-pg" });
delete process.env.WALLET_BLOCKLIST;

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const REFRESH_MS = 250;
const BOUND_MS = REFRESH_MS * 8; // the re-read interval plus a read and process scheduling
const WALLET = "0x1111222233334444555566667777888899990000";

// Replica B: its own process and module state, the same database and schema.
// It answers "blocked" or "open" for the wallet on every line it is sent.
const B_SRC = `
const C = await import(${JSON.stringify(new URL("../src/child-safety-events.js", import.meta.url).href)});
const { blockedPayerFromPayload } = await import(${JSON.stringify(new URL("../src/payments.js", import.meta.url).href)});
const boot = await C.startChildSafetyEvents({ pruneEveryMs: 1e9, blockRefreshMs: ${REFRESH_MS} });
process.stdout.write("ready " + boot.blocked + "\\n");
const { createInterface } = await import("node:readline");
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "view") { const v = await C.childSafetyOperatorView(); process.stdout.write("view " + JSON.stringify(v.block) + "\\n"); continue; }
  process.stdout.write((blockedPayerFromPayload({ payload: { authorization: { from: line } } }) === line ? "blocked" : "open") + "\\n");
}
`;
const sdb = await import("../src/state-db.js");
const S = sdb.stateDbSchema();
const C = await import("../src/child-safety-events.js");
const X = await import("../src/wallet-blocklist-extra.js");
const { blockedPayerFromPayload } = await import("../src/payments.js");
const pay = (from) => ({ payload: { authorization: { from } } });

const b = spawn(process.execPath, ["--input-type=module", "-e", B_SRC], { env: { ...process.env }, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: b.stdout })[Symbol.asyncIterator]();
const next = async () => { const r = await Promise.race([lines.next(), new Promise((_, rej) => setTimeout(() => rej(new Error("replica B did not answer")), 15_000))]); return r.done ? "" : r.value.startsWith("[") ? next() : r.value; }; // a module's own log line is not an answer
const ask = async (q) => { b.stdin.write(q + "\n"); return next(); };

try {
  // A records the event before B boots, so B's boot read sees a new row, not a reported one.
  const t = Date.now();
  const row = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/v1/images/edits", payer: WALLET, category: "sexual/minors" }, { now: t });
  ok(!!row, "replica A records the event in the table");
  const ready = await next();
  ok(ready === "ready 0", `replica B boots with nothing to block (${ready})`);
  ok((await ask(WALLET)) === "open", "control: the wallet pays on B before the mark");

  await C.markChildSafetyEvent(row.id, { status: "reported", reportId: "CT-77" }, { now: t });
  const stored = (await sdb.stateQuery(`SELECT body FROM ${S}.records WHERE collection = $1 AND id = $2`, [C.CHILD_SAFETY_COLLECTION, row.id])).rows[0]?.body;
  ok(stored?.status === "reported" && stored?.blockedWallet === WALLET, "the mark on A is in the table first");

  const markedAt = Date.now();
  let answer = "open";
  while (answer !== "blocked" && Date.now() - markedAt < BOUND_MS * 2) { answer = await ask(WALLET); if (answer !== "blocked") await new Promise((r) => setTimeout(r, 25)); }
  const took = Date.now() - markedAt;
  ok(answer === "blocked" && took <= BOUND_MS, `replica B refuses the wallet within the bound, with no restart (${took} ms, bound ${BOUND_MS} ms)`);
  ok((await ask("0x2222222222222222222222222222222222222222")) === "open", "another wallet still pays on B");

  const view = JSON.parse((await ask("view")).slice(5));
  ok(view.enforcing === 1 && view.notEnforced.length === 0 && view.refreshMs === REFRESH_MS && !!view.lastReadAt, `B's operator view names what it enforces and when it read (${JSON.stringify(view)})`);

  // A boot whose read fails is retried on the same interval: A restarts (its
  // set emptied) while the table cannot be read, then the table comes back.
  X.__resetRuntimeBlockedWallets(); C.__resetChildSafetyForTests();
  await sdb.stateQuery(`ALTER TABLE ${S}.records RENAME TO records_away`);
  const warn = console.warn; console.warn = () => {};
  let boot;
  try { boot = await C.startChildSafetyEvents({ pruneEveryMs: 1e9, blockRefreshMs: REFRESH_MS }); } finally { console.warn = warn; }
  ok(boot.blocked === 0 && blockedPayerFromPayload(pay(WALLET)) === null, "setup: A's boot read fails and blocks nothing");
  await new Promise((r) => setTimeout(r, REFRESH_MS * 2));
  ok((await C.childSafetyOperatorView().catch(() => null)) === null, "setup: the table is still unreadable");
  await sdb.stateQuery(`ALTER TABLE ${S}.records_away RENAME TO records`);
  const backAt = Date.now();
  while (blockedPayerFromPayload(pay(WALLET)) !== WALLET && Date.now() - backAt < BOUND_MS * 2) await new Promise((r) => setTimeout(r, 25));
  const back = Date.now() - backAt;
  const av = (await C.childSafetyOperatorView()).block;
  ok(blockedPayerFromPayload(pay(WALLET)) === WALLET && back <= BOUND_MS && av.readFailures >= 1, `A retries the failed boot read and blocks the wallet once the table reads (${back} ms, ${av.readFailures} failed reads)`);
  C.stopChildSafetyBlockRefresh();
} finally {
  b.stdin.end();
  b.kill();
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${S} CASCADE`); } catch { /* cleanup */ }
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
