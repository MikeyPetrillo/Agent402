#!/usr/bin/env node
// Form inbox creates on a REAL Postgres (src/form-inbox.js createPgStore):
// the per-owner cap and the server cap are counted and the record inserted
// under one transaction-scoped advisory lock, so concurrent creates from
// separate stores (two processes on one database) cannot all pass a count
// taken before any wrote. Controls: another owner is served beside them, and
// a deleted inbox gives its place back. Requires STATE_DATABASE_URL (under CI
// a missing one fails).
import "./lib/own-stats.js"; // a stats store of this suite's own; the state database stays as exported
import { requireTestPg } from "./lib/test-pg.js";

requireTestPg({ label: "test-form-inbox-pg" });
process.env.OFFLINE_STORES_KEEP = "STATE_DATABASE_URL";
await import("./lib/offline-stores.js");
const KEY = "5a".repeat(32);
process.env.FORM_INBOX = "on";
process.env.FORM_INBOX_KEY = KEY;
const sdb = await import("../src/state-db.js");
const fi = await import("../src/form-inbox.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const SPEC = { fields: [{ name: "message" }], allowedOrigins: ["https://acme-widgets.test"] };
const env = { ...process.env, FORM_INBOX_MAX: "30", FORM_INBOX_MAX_PER_OWNER: "20" };

try {
  await sdb.stateQuery("SELECT 1");
  // Two services on two stores: as two processes on one database would be.
  const a = fi.createFormInboxes({ store: fi.createPgStore(), env });
  const b = fi.createFormInboxes({ store: fi.createPgStore(), env });
  const res = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).create(SPEC, { owner: "key-1", ownerEmail: "o@acme.test", pending: false })));
  const made = res.filter((r) => r.status === "fulfilled").length;
  const refused = res.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length;
  const held = (await a._store.listInboxes()).filter((r) => r.owner === "key-1").length;
  ok(made === 20 && held === 20 && refused === 20, `40 concurrent creates from one key on two stores keep the per-owner cap (${held} kept, ${refused} refused 409)`);
  const other = await a.create(SPEC, { owner: "key-2", ownerEmail: "o2@acme.test", pending: false });
  ok(other.answer.registered === true, "control: another owner's create is made beside them");
  const many = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).create(SPEC, { owner: `key-x${i}`, ownerEmail: "x@acme.test", pending: false })));
  ok((await a._store.listInboxes()).length === 30 && many.filter((r) => r.status === "rejected" && r.reason.statusCode === 503).length === 3, "concurrent creates from many owners keep the server cap (30 kept, the rest 503)");
  await a.deleteInbox(other.answer.id, other.answer.readKey);
  const again = await b.create(SPEC, { owner: "key-3", ownerEmail: "o3@acme.test", pending: false });
  ok(again.answer.registered === true && (await a._store.listInboxes()).length === 30, "control: a deleted inbox gives its place back");
  const pend = await a.create(SPEC, { owner: "key-4", ownerEmail: "o4@acme.test", pending: true }).catch((e) => e);
  ok(pend.statusCode === 503, "a pending create counts against the server cap like a kept one");
  // The retention mark and the word, on the shared store: a sweep in one
  // process is read by the other's word.
  ok((await a._store.hasInboxes()) === true && (await b._store.sweptAt()) === null, "inboxes are seen and no sweep is marked yet");
  const t = Date.now();
  await a.sweep({ deletionOnly: true });
  const at = await b._store.sweptAt();
  ok(Number.isFinite(at) && at >= t && (await fi.readFormInboxSweepWord({ store: b._store, now: at + 1000 })) === "ok" && (await fi.readFormInboxSweepWord({ store: b._store, now: at + fi.SWEEP_STALE_MS + 1000 })) === "stale", "a sweep in one process marks the store; the other's word reads ok, then stale three periods on");
  // One submission read by id (the webhook's delivery reads it): the stored
  // row, null for an id the inbox does not hold (control).
  {
    const sub = { id: "0000000001aaaaaaaaaaaa", at: Date.now(), fields: { name: "Ann" }, nt: 1 };
    await a._store.addSub(again.answer.id, sub);
    const got = await b._store.getSub(again.answer.id, sub.id);
    ok(got?.fields?.name === "Ann" && (await b._store.getSub(again.answer.id, "0000000002aaaaaaaaaaaa")) === null, "getSub reads one stored submission by id on the shared store (control: an unknown id is null)");
  }
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* best effort */ }
  sdb.stopLeases?.();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
