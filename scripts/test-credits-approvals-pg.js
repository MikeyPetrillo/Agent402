// "Ask me above" on a prepaid balance, on a REAL Postgres (src/credits.js,
// src/credits-approvals.js): the request, the holder's answer and the use of a
// yes are steps on the key's own row under its lock, so two containers and
// several sendings of one approved call place one hold. The shared cases are
// scripts/lib/credits-approvals-cases.js.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { waitUntil } from "./lib/wait-until.js";
import { stripeStub, EMAIL } from "./lib/credits-combine-cases.js";
import { approvalCases } from "./lib/credits-approvals-cases.js";
import { topicCases } from "./lib/credits-topics-cases.js";
requireTestPg({ label: "test-credits-approvals-pg" });
process.env.CREDITS_SALES = "on";
looseCreditsChecks();
const sdb = await import("../src/state-db.js");
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "credits-approvals-pg-"));
const clock = { at: Date.parse("2026-12-01T12:00:00Z") };
const S = stripeStub(CREDIT_PACKS);
const keepAlive = setInterval(() => {}, 1000);
const T = () => `${sdb.stateDbSchema()}.records`;
const rowRec = async (hash) => (await sdb.stateQuery(`SELECT body FROM ${T()} WHERE collection = 'credits' AND id = $1`, [`k_${hash}`])).rows[0]?.body ?? null;
const open = async (hooks = {}) => { const c = createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock.at, ...hooks }); await c.ready(); return c; };

try {
  const { cr, buy, call, end, bal } = await approvalCases({ open, ok, clock, S, readRec: async (_c, key) => rowRec(hashKey(key)), ended: "pg" });
  await topicCases({ cr, buy, ok });
  ok(cr.backend === "pg", "the store is on the database");
  // A second container: asked on one, approved on the other, used on both at once.
  const other = await open();
  const K = await buy();
  await other.setLimits(K.keyId, EMAIL, { askAboveUsd: 0.05 });
  const asked = await call(K, "/api/dear", { q: "two containers" });
  const yes = await other.decideApproval(K.keyId, EMAIL, asked.body.approvalId, true);
  const gate2 = other.gate((m, p) => (p === "/api/dear" ? { priceUsd: 0.1, slug: "dear", route: "POST /api/dear" } : null));
  const viaOther = () => new Promise((resolve) => {
    const res = { statusCode: 200, headers: {}, headersSent: false, listeners: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; }, status(c) { this.statusCode = c; return this; }, json(j) { this.body = j; resolve({ went: false, body: j, res: this }); return this; }, on(e, f) { (this.listeners[e] ||= []).push(f); return this; }, once(e, f) { return this.on(e, f); }, emit(e) { for (const f of this.listeners[e] || []) f(); }, end() { return this; }, removeListener() { return this; }, off() { return this; } };
    res.writeHead = () => res;
    Promise.resolve(gate2({ method: "POST", path: "/api/dear", ip: "10.0.0.8", query: {}, headers: { authorization: `Bearer ${K.key}` }, body: { q: "two containers" } }, res, () => resolve({ went: true, res }))).catch(() => resolve({ went: false, body: {} }));
  });
  const both = await Promise.all([call(K, "/api/dear", { q: "two containers" }), viaOther(), call(K, "/api/dear", { q: "two containers" }), viaOther()]);
  const went = both.filter((r) => r.went);
  ok(asked.body.reason === "approval_required" && yes.status === "approved" && went.length === 1 && both.filter((r) => !r.went).every((r) => r.body?.reason === "approval_required") && (await rowRec(hashKey(K.key))).heldMicro === 100_000, `asked on one container and approved on the other, four sendings across both run once: one hold on the row (${both.map((r) => (r.went ? "ran" : r.body?.reason))})`);
  went[0].res.statusCode = 502; went[0].res.emit("finish");
  ok(typeof end === "function" && await waitUntil(async () => (await bal(K)).balanceUsd === 20 && (await bal(K)).heldUsd === 0, { deadlineMs: 15_000 }), "nothing was charged for the run that then failed");
} catch (e) { fail++; console.error(`FAIL - threw: ${e.stack}`); }
clearInterval(keepAlive);
rmSync(DIR, { recursive: true, force: true });
await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
