// The split legs of each proven /ref sale, kept for the operator's books
// (src/referral-legs.js): the stored shape, the per-recipient yearly totals,
// one row per payment in the database (a rewrite replaces it), memory without
// one, and a failed write counted, never thrown. The gate's caller path (a
// paid /ref call recording its receipt's split) is in scripts/test-referral-gate.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";

const { createReferralLegs, legsRow, totalsByRecipient, LEGS_COLLECTION } = await import("../src/referral-legs.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const at2026 = Date.UTC(2026, 5, 1), at2025 = Date.UTC(2025, 5, 1);
const split = (to1, a1, to2, a2) => ({ gross: "5000", legs: ["100", "200", "300", "150"], merchant: "4250", recipients: [{ to: to1.toUpperCase().replace("0X", "0x"), amount: a1 }, { to: to2, amount: a2 }] });

const row = legsRow({ key: "referral:k1", slug: "echo", payer: "0xP", tx: "0xT", split: split(A, "4250", B, "750"), at: at2026 });
ok(row && row.gross === "5000" && row.merchant === "4250" && row.legs.join(",") === "100,200,300,150" && row.recipients[0].to === A && row.recipients[1].amount === "750", `a proven split is stored with its gross, legs, merchant amount and lower-cased recipients (${JSON.stringify(row)})`);
ok(legsRow({ key: "k", split: null }) === null && legsRow({ key: "", split: split(A, "1", B, "1") }) === null, "no split or no key stores nothing");
ok(legsRow({ key: "k", split: { recipients: [{ to: "nope", amount: "1" }, { to: A, amount: "-1" }, { to: B, amount: "7" }] } }).recipients.length === 1, "a recipient that is not an address or an amount that is not units is left out");

const rows = [
  legsRow({ key: "1", split: split(A, "4250", B, "750"), at: at2026 }),
  legsRow({ key: "2", split: split(A, "4250", B, "750"), at: at2026 }),
  legsRow({ key: "3", split: split(A, "999", B, "1"), at: at2025 }),
];
const t = totalsByRecipient(rows, 2026);
ok(t.length === 2 && t[0].to === A && t[0].units === "8500" && t[0].transfers === 2 && t[1].to === B && t[1].units === "1500", `totals per recipient for one UTC year, largest first (${JSON.stringify(t)})`);
ok(totalsByRecipient(rows, 2025)[0].units === "999", "another year counts only its own rows");

{ // Database: one row per payment, by its key.
  const puts = new Map();
  const store = { put: async (c, id, body) => { puts.set(`${c}/${id}`, body); return true; }, list: async (c) => [...puts.entries()].filter(([k]) => k.startsWith(`${c}/`)).map(([k, body]) => ({ id: k.slice(c.length + 1), body })) };
  const legs = createReferralLegs({ db: true, store, log: { warn() {} } });
  await legs.record({ key: "referral:k1", slug: "echo", payer: "0xp", tx: "0xt", split: split(A, "4250", B, "750"), at: at2026 });
  await legs.record({ key: "referral:k1", slug: "echo", payer: "0xp", tx: "0xt", split: split(A, "4250", B, "750"), at: at2026 });
  ok(puts.size === 1 && puts.has(`${LEGS_COLLECTION}/referral:k1`), "with a database a payment is one records row by its key; a second write replaces it");
  const tot = await legs.totals(2026);
  ok(tot.year === 2026 && tot.byRecipient[0].units === "4250", `the totals read the database rows (${JSON.stringify(tot)})`);
  ok(legs.view().store === "database" && legs.view().recorded === 2 && legs.view().recent.length === 2, "the view names the store, the count and the latest rows");
  const broken = createReferralLegs({ db: true, store: { put: async () => { throw new Error("down"); } }, log: { warn() {} } });
  ok((await broken.record({ key: "k", split: split(A, "1", B, "1"), at: at2026 })) === false && broken.view().failures === 1, "a failed write is counted and never thrown");
}
{ // No database: memory.
  const legs = createReferralLegs({ db: false });
  await legs.record({ key: "m1", split: split(A, "10", B, "5"), at: at2026 });
  ok(legs.view().store === "memory" && (await legs.totals(2026)).byRecipient[0].units === "10", "without a database the rows are kept in this process");
}
{ // After the fact: each recorded split's recipients are read against the sanctions list.
  const { screenRecipients } = await import("../src/referral-legs.js");
  const C = "0x" + "c3".repeat(20);
  let listed = new Set([B]);
  let haveList = true;
  const screen = (a) => (haveList ? listed.has(a) : null);
  ok(screenRecipients(legsRow({ key: "s", split: split(A, "1", B, "2"), at: at2026 }), screen).result === "listed" && screenRecipients(legsRow({ key: "s", split: split(A, "1", C, "2"), at: at2026 }), screen).result === "clear" && screenRecipients(legsRow({ key: "s", split: split(A, "1", C, "2"), at: at2026 }), () => null).result === "unscreened" && screenRecipients(legsRow({ key: "s", split: split(A, "1", C, "2"), at: at2026 }), null).result === "unscreened" && screenRecipients(legsRow({ key: "s", split: split(A, "1", C, "2"), at: at2026 }), () => { throw new Error("x"); }).result === "unscreened", "a row reads listed, clear, or unscreened when there is no list, no screen or the screen throws");
  const hits = [], errors = [];
  const puts = new Map();
  const store = { put: async (c, id, body) => { puts.set(id, structuredClone(body)); return true; }, list: async () => [...puts.entries()].map(([id, body]) => ({ id, body: structuredClone(body) })) };
  const legs = createReferralLegs({ db: true, store, screen, onListed: (h) => { hits.push(h); }, log: { warn() {}, error: (l) => errors.push(l) }, now: () => at2026 });
  ok(await legs.record({ key: "p1", slug: "hash", payer: "0xp", tx: "0xtx1", split: split(A, "4250", B, "750"), at: at2026 }) === true && hits.length === 1 && hits[0].to === B && hits[0].amount === "750" && hits[0].tx === "0xtx1" && hits[0].slug === "hash" && puts.get("p1").screened.result === "listed" && puts.get("p1").screened.listed.join() === B, `a recipient on the list is reported once, with the payment's transaction and the leg's amount, and the row keeps the finding (${JSON.stringify(hits[0])})`);
  ok(errors.length === 1 && /sanctions list/.test(errors[0]) && !errors[0].includes(B), "an error line names the sale and the transaction's opening characters, never the address");
  await legs.record({ key: "p2", slug: "hash", payer: "0xp", tx: "0xtx2", split: split(A, "4250", C, "750"), at: at2026 });
  haveList = false;
  await legs.record({ key: "p3", slug: "hash", payer: "0xp", tx: "0xtx3", split: split(A, "4250", C, "750"), at: at2026 });
  ok(hits.length === 1 && puts.get("p2").screened.result === "clear" && puts.get("p3").screened.result === "unscreened" && legs.view().screen.listedSinceBoot === 1 && legs.view().screen.unscreenedSinceBoot === 1, "a clear payment reports nothing, and one recorded with no list loaded is stored all the same, marked unscreened");
  // The list arrives, and later gains an address an earlier payment paid.
  haveList = true;
  const first = await legs.rescreen();
  ok(first.rows === 3 && first.listed === 1 && first.unscreened === 0 && first.newlyListed === 0 && hits.length === 1 && puts.get("p3").screened.result === "clear", `a rescreen reads the payment recorded without a list, and reports the known finding no second time (${JSON.stringify(first)})`);
  listed = new Set([B, C]);
  const second = await legs.rescreen();
  ok(second.listed === 3 && second.newlyListed === 2 && hits.length === 3 && hits.slice(1).every((h) => h.to === C) && hits.map((h) => h.tx).sort().join() === "0xtx1,0xtx2,0xtx3" && puts.get("p2").screened.listed.join() === C, `an address listed after the sale is found on every stored payment that paid it, once each (${JSON.stringify(second)})`);
  listed = new Set();
  const third = await legs.rescreen();
  ok(third.listed === 3 && third.newlyListed === 0 && hits.length === 3 && puts.get("p1").screened.result === "listed", "a finding stays on its row after the address leaves the list, and is not reported again");
  // A report that throws, or a store that fails, never fails the record.
  const rough = createReferralLegs({ db: false, screen: () => true, onListed: () => { throw new Error("down"); }, log: {} });
  ok(await rough.record({ key: "r1", slug: "hash", tx: "0xt", split: split(A, "1", B, "1"), at: at2026 }) === true && rough.view().screen.reported === 2, "a report that throws never fails the record");
  const none = createReferralLegs({ db: false });
  await none.record({ key: "n1", split: split(A, "1", B, "1"), at: at2026 });
  ok(none.view().screen === null && (await none.rescreen()).read === false, "with no screen configured nothing is read and the view says so");
}
{ // The event an operator reviews: kept by the sanctions events store, due until filed.
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "legs-events-"));
  process.env.SANCTIONS_EVENTS_FILE = join(dir, "events.jsonl");
  try {
    const ev = await import("../src/sanctions-events.js");
    ev.__resetSanctionsEventsForTests();
    ok(ev.SANCTIONS_EVENT_KINDS["split-leg-listed"] === "review" && ev.sanctionsReportStatus() === "clear", "control: no event, the report word reads clear");
    const row = await ev.recordSanctionsEvent({ kind: "split-leg-listed", address: B, rail: "referral", network: "eip155:8453", amount: "750", asset: "USDC", route: "GET /ref/hash", detail: "settled referral sale, transaction 0xtx1" });
    await ev.flushSanctionsEvents();
    await ev.refreshSanctionsEvents();
    ok(row?.report === "review" && typeof row.dueBy === "string" && ev.sanctionsReportStatus() === "due", `a listed split leg is an event due for an operator's review (${row?.report}, word ${ev.sanctionsReportStatus()})`);
    const filed = await ev.markSanctionsEventsFiled({ ids: [row.id], reference: "reviewed" });
    await ev.refreshSanctionsEvents();
    ok(ev.sanctionsReportStatus() === "clear", `and the word clears once an operator records the review (${JSON.stringify(filed).slice(0, 80)})`);
  } finally { rmSync(dir, { recursive: true, force: true }); delete process.env.SANCTIONS_EVENTS_FILE; }
}
{ // Retention: past the sales ledger's period a clear row is neither read nor kept; a finding or an unread row is.
  const C = "0x" + "c3".repeat(20);
  const now = Date.UTC(2034, 0, 15);
  const old = Date.UTC(2026, 5, 1), recent = Date.UTC(2033, 5, 1);
  const seed = () => {
    const m = new Map();
    const mk = (key, at, screened) => { const r = legsRow({ key, split: split(A, "1", C, "2"), at }); if (screened) r.screened = screened; m.set(key, r); };
    mk("old-clear", old, { at: old, result: "clear", listed: [] });
    mk("old-listed", old, { at: old, result: "listed", listed: [C] });
    mk("old-unread", old, { at: old, result: "unscreened", listed: [] });
    mk("new-clear", recent, { at: recent, result: "clear", listed: [] });
    return m;
  };
  const storeOf = (m, dels) => ({ put: async (c, id, body) => { m.set(id, structuredClone(body)); return true; }, del: async (c, id) => { dels.push(id); return m.delete(id); }, list: async (c, { limit = 1000, after = "" } = {}) => [...m.entries()].filter(([id]) => id > after).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit).map(([id, body]) => ({ id, body: structuredClone(body) })) });
  let screenedKeys = [];
  const screen = (a) => { screenedKeys.push(a); return a === C; };
  const dry = seed(), dryDels = [];
  const r1 = await createReferralLegs({ db: true, store: storeOf(dry, dryDels), screen, log: { warn() {}, error() {} }, now: () => now, env: {} }).rescreen();
  ok(r1.rows === 3 && r1.pastRetention === 1 && r1.removed === 0 && dryDels.length === 0 && dry.has("old-clear"), `past the period a clear row is counted and not read; without LEDGER_RETENTION=apply nothing is removed (${JSON.stringify(r1)})`);
  const applied = seed(), dels = [];
  const r2 = await createReferralLegs({ db: true, store: storeOf(applied, dels), screen, log: { warn() {}, error() {} }, now: () => now, env: { LEDGER_RETENTION: "apply" } }).rescreen();
  ok(r2.removed === 1 && dels.join() === "old-clear" && applied.has("old-listed") && applied.has("old-unread") && applied.has("new-clear"), `with LEDGER_RETENTION=apply only the clear row past the period is removed; a finding and an unread row stay at any age (${JSON.stringify(r2)}, removed ${dels})`);
  ok(applied.get("old-unread").screened.result === "listed", "an unread row past the period is still read");
  const off = seed(), offDels = [];
  await createReferralLegs({ db: true, store: storeOf(off, offDels), screen, log: { warn() {}, error() {} }, now: () => now, env: { LEDGER_RETENTION: "off" } }).rescreen();
  ok(offDels.length === 0, "LEDGER_RETENTION=off removes nothing");
  const short = seed(), shortDels = [];
  const r3 = await createReferralLegs({ db: true, store: storeOf(short, shortDels), screen, log: { warn() {}, error() {} }, now: () => Date.UTC(2032, 0, 15), env: { LEDGER_RETENTION: "apply", LEDGER_RETENTION_SALES_YEARS: "3" } }).rescreen();
  ok(r3.pastRetention === 0 && shortDels.length === 0, `the period never falls under the sales ledger's 7-year floor (${JSON.stringify(r3)})`);
}
{ // The rescreen yields to the event loop while it reads a large store.
  const { YIELD_EVERY } = await import("../src/referral-legs.js");
  const C = "0x" + "c3".repeat(20);
  const m = new Map();
  const total = YIELD_EVERY * 2 + 500;
  for (let i = 0; i < total; i++) { const id = `y${String(i).padStart(6, "0")}`; m.set(id, legsRow({ key: id, split: split(A, "1", C, "2"), at: at2026 })); }
  const store = { put: async (c, id, body) => { m.set(id, body); return true; }, list: async (c, { limit = 1000, after = "" } = {}) => [...m.entries()].filter(([id]) => id > after).slice(0, limit).map(([id, body]) => ({ id, body })) };
  let read = 0, seenAt;
  const legs = createReferralLegs({ db: true, store, screen: () => { read++; return false; }, log: { warn() {}, error() {} }, now: () => at2026, env: {} });
  setImmediate(() => { seenAt = read; });
  const r = await legs.rescreen();
  ok(r.rows === total && seenAt !== undefined && seenAt > 0 && seenAt < total * 2, `a callback queued on the event loop runs part way through the pass (it saw ${seenAt} of ${total * 2} reads)`);
}
{ // Wiring: the server hands the gate the recorder and lists it on the operator view.
  const src = serverSource();
  ok(/REFERRAL_LEGS = createReferralLegs\(\{\s*screen: \(address\) => \{ const r = screenAddresses\(\[address\]\); return r\.ok \? false : r\.reason === "listed" \? true : null; \},\s*onListed: \(hit\) => recordSanctionsEvent\(\{ kind: "split-leg-listed", address: hit\.to, rail: "referral"/.test(src) && /setInterval\(again, sanctionsListRefreshMs\(\)\)\.unref\(\)/.test(src) && /app\.post\("\/__operator\/referral-legs\/rescreen"/.test(src), "the server screens each recorded split against the sanctions list, writes a listed leg as a sanctions event, and reads the stored ones again as the list refreshes");
  ok(/recordSplitLegs: \(row\) => REFERRAL_LEGS\?\.record\(row\)/.test(src) && /splitLegs: REFERRAL_LEGS \? REFERRAL_LEGS\.view\(\) : null/.test(src) && /app\.get\("\/__operator\/referral-legs\.json", async \(req, res\) => \{\s*if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(src), "server.js records each proven split and serves it on operator routes only");
}

console.log(`\ntest-referral-legs: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
