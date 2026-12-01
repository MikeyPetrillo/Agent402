// The child-safety events store (src/child-safety-events.js) on a REAL
// Postgres (the records table, collection child-safety-events): a row lands,
// the word reads pending then due, marking it reported blocks the wallet and
// a fresh process blocks it again at boot, and the prune removes only rows
// past their preserve date. Under CI a missing database fails (scripts/lib/test-pg.js).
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
ok((await C.pruneChildSafetyEvents({ now: t + C.CHILD_SAFETY_PRESERVE_MS + 1 })) === 1, "the prune removes the reported row past its year");
const left = (await sdb.stateQuery(`SELECT id FROM ${S}.records WHERE collection = $1`, [C.CHILD_SAFETY_COLLECTION])).rows.map((r) => r.id);
ok(left.length === 1 && left[0] === fresh.id, "a new row is never pruned");
if (prevList === undefined) delete process.env.WALLET_BLOCKLIST; else process.env.WALLET_BLOCKLIST = prevList;

try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${S} CASCADE`); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
