// The child-safety events store (src/child-safety-events.js) on a REAL
// Postgres (the records table, collection child-safety-events): a row lands,
// the word reads pending then due, marking it reported blocks the wallet and
// a fresh process blocks it again at boot, and the prune removes only rows
// past their preserve date (a reported wallet's row is reduced to its block record). Under CI a missing database fails (scripts/lib/test-pg.js).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-child-safety-events-pg" });

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const sdb = await import("../src/state-db.js");
const C = await import("../src/child-safety-events.js");
const X = await import("../src/wallet-blocklist-extra.js");
const { blockedPayerFromPayload } = await import("../src/payments.js");
const pay = (from) => ({ payload: { authorization: { from } } });
const S = sdb.stateDbSchema();

let t = Date.parse("2026-12-01T10:00:00Z");
const WALLET = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
await C.refreshChildSafetyWord(t);
ok(C.childSafetyReportStatus(t) === "clear", "an empty store reads clear");
const row = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/v1/images/edits", slug: "v1-images-edit", payer: WALLET, clientIp: "203.0.113.7", input: { prompt: "x", image: "data:image/png;base64,QUJD" }, category: "sexual/minors" }, { now: t });
const stored = (await sdb.stateQuery(`SELECT body FROM ${S}.records WHERE collection = $1`, [C.CHILD_SAFETY_COLLECTION])).rows;
ok(stored.length === 1 && stored[0].body.id === row.id && stored[0].body.input.image === "[media not kept]", "the row lands in the records table, media replaced");
await C.refreshChildSafetyWord(t + 1000);
ok(C.childSafetyReportStatus(t + 1000) === "pending", "pending under a day");
await C.refreshChildSafetyWord(t + C.CHILD_SAFETY_DUE_MS + 1);
ok(C.childSafetyReportStatus(t + C.CHILD_SAFETY_DUE_MS + 1) === "due", "due past a day");
const prevList = process.env.WALLET_BLOCKLIST; delete process.env.WALLET_BLOCKLIST;
ok(blockedPayerFromPayload(pay(WALLET)) === null, "control: the wallet pays before the report");
t += C.CHILD_SAFETY_DUE_MS * 2;
await C.markChildSafetyEvent(row.id, { status: "reported", reportId: "CT-9" }, { now: t });
ok(blockedPayerFromPayload(pay(WALLET)) === WALLET, "reported: the wallet is refused");
await C.refreshChildSafetyWord(t);
ok(C.childSafetyReportStatus(t) === "clear", "reported: the word reads clear");
X.__resetRuntimeBlockedWallets(); C.__resetChildSafetyForTests();
ok(blockedPayerFromPayload(pay(WALLET)) === null && (await C.startChildSafetyEvents({ pruneEveryMs: 1e9 })).blocked === 1 && blockedPayerFromPayload(pay(WALLET)) === WALLET, "a fresh process blocks the reported wallet again from the table");
const fresh = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "mail" }, { now: t });
ok((await C.pruneChildSafetyEvents({ now: t + C.CHILD_SAFETY_PRESERVE_MS + 1 })) === 1, "the prune takes the reported row past its year");
const leftRows = (await sdb.stateQuery(`SELECT body FROM ${S}.records WHERE collection = $1`, [C.CHILD_SAFETY_COLLECTION])).rows.map((r) => r.body);
const rec = leftRows.find((b) => b.id === row.id);
ok(leftRows.length === 2 && leftRows.some((b) => b.id === fresh.id), "a new row is never pruned");
ok(rec?.retained === "wallet-block" && rec.payer === WALLET && rec.reportId === "CT-9" && !("input" in rec) && !("clientIp" in rec), `the reported row is reduced in the table to its wallet block record (${rec && Object.keys(rec).join()})`);
X.__resetRuntimeBlockedWallets(); C.__resetChildSafetyForTests();
ok((await C.startChildSafetyEvents({ pruneEveryMs: 1e9, now: t + 3 * C.CHILD_SAFETY_PRESERVE_MS })).blocked === 1 && blockedPayerFromPayload(pay(WALLET)) === WALLET, "a fresh process blocks the wallet from the block record, and its boot prune keeps the record");
C.stopChildSafetyBlockRefresh();
// A legal hold round-trips through the table and keeps a decided row past its year.
{
  await C.markChildSafetyEvent(fresh.id, { status: "not-reportable", reason: "no apparent violation", reviewer: "reviewer-a" }, { now: t });
  await C.holdChildSafetyEvent(fresh.id, { until: new Date(t + 2 * C.CHILD_SAFETY_PRESERVE_MS).toISOString(), reason: "preservation request", reviewer: "reviewer-b" }, { now: t });
  ok((await C.pruneChildSafetyEvents({ now: t + C.CHILD_SAFETY_PRESERVE_MS + 1 })) === 0, "a held row is not pruned past its year");
  const body = (await sdb.stateQuery(`SELECT body FROM ${S}.records WHERE collection = $1 AND id = $2`, [C.CHILD_SAFETY_COLLECTION, fresh.id])).rows[0]?.body;
  ok(body?.legalHold?.reason === "preservation request" && body.history?.length === 2, "the hold and the history are stored in the row");
  await C.holdChildSafetyEvent(fresh.id, { release: true, reason: "withdrawn" }, { now: t });
  ok((await C.pruneChildSafetyEvents({ now: t + C.CHILD_SAFETY_PRESERVE_MS + 1 })) === 1, "released, the row is pruned past its year");
}
if (prevList === undefined) delete process.env.WALLET_BLOCKLIST; else process.env.WALLET_BLOCKLIST = prevList;

// A credits key payer on the shared store: a mark taken with one credits
// instance freezes the key in the credits table, so a second instance (another
// replica) refuses its next call; the operator view reads it frozen.
{
  await import("./lib/credits-loose-checks.js");
  const { createCredits } = await import("../src/credits.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const sessions = { cs_k: { id: "cs_k", mode: "payment", payment_status: "paid", payment_intent: "pi_k", customer_details: { email: "k@x.com" }, metadata: { credits_pack: "credits-20" } } };
  const stripe = { checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } } };
  const mkCr = () => createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: mkdtempSync(join(tmpdir(), "cs-credits-pg-")), log: () => {} });
  const A = mkCr(), B = mkCr();
  await A.ready(); await B.ready();
  const m = await A.claim("cs_k");
  ok(A.backend === "pg" && m.status === "minted" && (await B.authorize(m.key, 0.001)).ok, "setup: a credits key on the database pays on both instances");
  const rk = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/image-gen", payer: m.keyId }, { now: t });
  const mk = await C.markChildSafetyEvent(rk.id, { status: "reported", reportId: "CT-PG-K" }, { now: t, credits: A });
  ok(mk.enforcement?.kind === "credits-key-frozen" && mk.frozenCreditsKey === m.keyId && mk.blockedWallet === null, "the mark freezes the key and says so");
  ok((await B.authorize(m.key, 0.001)).reason === "disabled", "the other instance refuses the reported key's next call");
  const v = (await C.childSafetyOperatorView(t, { credits: B })).block;
  ok(Array.isArray(v.keysNotFrozen) && v.keysNotFrozen.length === 0 && v.notBlockable.length === 0, `the operator view on the other instance reads the key frozen (${JSON.stringify(v.keysNotFrozen)})`);
}

try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${S} CASCADE`); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
