// The retention /privacy states for purchase records, and the keyed digests
// that stand for a buyer in them. Offline: file stores, stubbed Stripe.
//   - a credits key's record: reduced CREDITS_REDUCE_YEARS after its last
//     activity (amounts, dates, billing country and state, tax status; no
//     email, digest, card, customer, postal code, tax ID or history), the
//     reduced record deleted at CREDITS_STUB_YEARS, never one with money on
//     it or a refund or dispute undecided, never under CREDITS_REMIT_KEEP_YEARS
//     after an unclaimed-property remit (src/credits.js RETENTION);
//   - a card report's record: deleted CARD_REPORT_RETENTION_YEARS after the
//     purchase, never one whose refund is owed (src/human-checkout.js);
//   - the daily pass applies both whatever LEDGER_RETENTION says
//     (src/ledger-retention.js);
//   - a credits record keeps keyed digests of the email and the card
//     (emailDigest, cardDigest), never the normalized email or the raw
//     fingerprint; a record an older build wrote is still matched by its
//     older form until it is rewritten, and is rewritten when the store loads;
//   - a failed report is counted under a keyed digest of the email, and
//     counts an older build kept under the unkeyed hash still count;
//   - a connected app's grant keeps a keyed digest of its owner's email, and
//     an older grant is found by its email until the rewrite lands.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";

const { createCredits, hashKey, CREDIT_PACKS, CREDITS_REDUCE_YEARS, CREDITS_STUB_YEARS, CREDITS_REMIT_KEEP_YEARS } = await import("../src/credits.js");
const { createHumanCheckout, CARD_REPORT_RETENTION_YEARS, readPublicReport, reportFailureKeys } = await import("../src/human-checkout.js");
const { runLedgerRetention, purchaseRecordDeps } = await import("../src/ledger-retention.js");
const { createMcpOAuth } = await import("../src/mcp-oauth.js");
const { SKIP_UPDATE } = await import("../src/json-document.js");
const { createMemoryLimits } = await import("../src/shared-limits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = mkdtempSync(join(tmpdir(), "a402-purchase-retention-"));
const yearsAgo = (t, y, extraMs = 0) => { const d = new Date(t); d.setUTCFullYear(d.getUTCFullYear() - y); return d.getTime() - extraMs; };
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

try {
  ok(CREDITS_REDUCE_YEARS === 3 && CREDITS_STUB_YEARS === 7 && CREDITS_REMIT_KEEP_YEARS === 5 && CARD_REPORT_RETENTION_YEARS === 7, "the periods are the ones /privacy prints (3 and 7 years, 5 after a remit; 7 for card reports)");

  // ---- credits key records: reduced at 3 years, deleted at 7 ------------------------------------
  {
    const DIR = join(ROOT, "credits-retention");
    const T = Date.parse("2031-06-01T00:00:00Z");
    let clock = T;
    const cr = createCredits({ stripe: {}, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock, tagSecret: Buffer.from("retention-secret") });
    const put = (name, body) => writeFileSync(join(DIR, `k_${hashKey(name)}.json`), JSON.stringify(body));
    const get = (name) => (existsSync(join(DIR, `k_${hashKey(name)}.json`)) ? readJson(join(DIR, `k_${hashKey(name)}.json`)) : null);
    const old = yearsAgo(T, CREDITS_REDUCE_YEARS, 10 * DAY);
    const base = (keyId, extra = {}) => ({ keyId, email: `${keyId}@buyer.example`, emailDigest: "d".repeat(32), cardDigest: "c".repeat(32), customer: "cus_x", balanceMicro: 0, heldMicro: 0, loadedMicro: 10_000_000, spentMicro: 10_000_000, calls: 40, createdAt: iso(yearsAgo(T, 4)), lastUsedAt: iso(old), billing: { country: "US", state: "NC", postal: "27601" }, taxIds: [{ type: "us_ein", value: "12-3456789" }], taxIdStatus: "none", consent: { terms: "t", at: 1 }, sessions: ["cs_x"], paymentIntents: ["pi_x"], payments: [{ pi: "pi_x", session: "cs_x", promo: "promo_x", cents: 1000, creditCents: 1000, at: yearsAgo(T, 4), kind: "purchase" }], history: [{ t: old, k: "charge", slug: "whois", m: 1000 }], pack: "credits-10", ...extra });
    put("spent", base("spentkey0001"));
    put("balance", base("balancekey01", { balanceMicro: 5_000_000 }));
    put("refund", base("refundkey001", { refundRequest: { state: "pending", at: old } }));
    put("recent", base("recentkey001", { lastUsedAt: iso(yearsAgo(T, 1)) }));
    put("history", base("historykey01", { history: [{ t: yearsAgo(T, 1), k: "topup", m: 0 }] }));
    put("fraud", base("fraudkey0001", { fraudReview: { state: "owed", at: iso(old) } }));
    put("fraudpaid", base("fraudpaid001", { fraudReview: { state: "disputed", at: iso(old) } }));
    put("dispute", base("disputekey01", { disputes: { pi_x: { id: "dp_x", at: iso(old), closedAt: iso(old), outcome: "review", review: true } } }));
    put("stub", { keyId: "stubkey00001", createdAt: iso(yearsAgo(T, 9)), lastActivityAt: iso(yearsAgo(T, CREDITS_STUB_YEARS, DAY)), reducedAt: iso(yearsAgo(T, 4)), balanceMicro: 0, heldMicro: 0, loadedMicro: 5_000_000, spentMicro: 5_000_000, calls: 3, billing: { country: "DE" } });
    put("remit", { keyId: "remitkey0001", createdAt: iso(yearsAgo(T, 10)), lastActivityAt: iso(yearsAgo(T, 8)), reducedAt: iso(yearsAgo(T, 5)), balanceMicro: 0, heldMicro: 0, loadedMicro: 5_000_000, spentMicro: 1_000_000, calls: 1, remitted: [{ reference: "NC-1", micro: 4_000_000, at: iso(yearsAgo(T, CREDITS_REMIT_KEEP_YEARS - 1)) }] });

    // A whole record whose balance was remitted: the remit is its last
    // activity. Under five years after the report it stays whole (the owner's
    // email and digest tie the remittance to its owner); past five it is reduced.
    const remitted = (keyId, yearsAgoN) => base(keyId, { lastUsedAt: iso(yearsAgo(T, 8)), history: [], remitted: [{ reference: "NC-2", micro: 2_000_000, at: iso(yearsAgo(T, yearsAgoN, 10 * DAY)) }] });
    put("remitwhole", remitted("remitwhole01", CREDITS_REDUCE_YEARS));
    put("remitold", remitted("remitold0001", CREDITS_REMIT_KEEP_YEARS));

    const dry = await cr.pruneRetention({ now: T, apply: false });
    ok(dry.due === 3 && dry.reduced === 0 && dry.removed === 0 && get("spent")?.email && get("stub"), `a count-only pass changes nothing (${JSON.stringify(dry)})`);
    const r = await cr.pruneRetention({ now: T });
    ok(r.due === 3 && r.reduced === 2 && r.removed === 1, `the pass reduces the spent key past ${CREDITS_REDUCE_YEARS} years and deletes the reduced record past ${CREDITS_STUB_YEARS} (${JSON.stringify(r)})`);
    const s = get("spent");
    const kept = JSON.stringify(s);
    ok(s && s.keyId === "spentkey0001" && s.loadedMicro === 10_000_000 && s.spentMicro === 10_000_000 && s.calls === 40 && s.billing?.country === "US" && s.billing?.state === "NC" && s.taxIdStatus === "none" && s.payments?.[0]?.cents === 1000 && s.reducedAt && s.lastActivityAt === iso(old), "the reduced record keeps the amounts, the dates, the billing country and state and the tax status");
    ok(!/buyer\.example|"email|emailDigest|cardDigest|cus_x|27601|12-3456789|"history|"consent|"sessions|pi_x|cs_x|promo_x/.test(kept), `the reduced record holds no email, digest, card, customer, postal code, tax ID, history, consent, session or payment id (${kept})`);
    ok(get("stub") === null, "a reduced record past the ledger's period is deleted");
    ok(get("remit")?.remitted?.length === 1, "a record whose balance was remitted as unclaimed property is kept for five years after the remit");
    ok(get("remitwhole")?.email === "remitwhole01@buyer.example" && get("remitwhole")?.emailDigest && !get("remitwhole")?.reducedAt, "a remitted record is not reduced (its owner's email and digest stay) while the remittance is under five years old");
    ok(get("remitold")?.reducedAt && !get("remitold")?.email && get("remitold")?.remitted?.length === 1, "control: a remittance over five years old lets the record be reduced, its remittance kept");
    ok(get("fraud")?.email && !get("fraud")?.reducedAt && get("fraudpaid")?.email && !get("fraudpaid")?.reducedAt, "a fraud-review refund still owed, or a fraud review under dispute, keeps the record whole");
    ok(get("balance")?.email && get("refund")?.email && get("recent")?.email && get("history")?.email && get("dispute")?.email, "a balance, a refund under way, a recent use, recent history and a dispute in review each keep the record whole");
    ok((await cr.balancesForEmail("spentkey0001@buyer.example")).length === 0 && (await cr.balancesForEmail("recentkey001@buyer.example")).length === 1, "the balance page no longer finds a reduced record by its old email");
    ok((await cr.pruneRetention({ now: T })).due === 0, "a second pass the same day finds nothing more");
    clock = T + 5 * 365 * DAY;
    const later = await cr.pruneRetention({ now: clock });
    ok(get("spent") === null && later.removed >= 1, `the reduced record itself is deleted ${CREDITS_STUB_YEARS} years after the last activity (${JSON.stringify(later)})`);
  }

  // ---- credits buyer digests, the older form and the migration -------------------------------------
  {
    const DIR = join(ROOT, "credits-digests");
    const sessions = {}, charges = {};
    const stripe = {
      checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
      paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: 0, outcome: { type: "authorized", risk_level: "normal" }, payment_method_details: { type: "card", card: { fingerprint: c.fp, country: "US" } } } : null }; } },
      refunds: { create: async () => ({ id: "re_1", status: "succeeded" }) },
    };
    const paid = (id, pi, email, fp) => { sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email }, metadata: { credits_pack: "credits-10" } }; charges[pi] = { amount: CREDIT_PACKS["credits-10"].cents, fp }; };
    const SECRET = Buffer.from("digest-secret");
    let clock = Date.parse("2026-12-06T12:00:00Z");
    const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock, tagSecret: SECRET });
    paid("cs_d1", "pi_d1", "New.Buyer@Example.com", "fp_card_shared");
    const k1 = await cr.claim("cs_d1");
    const recFile = join(DIR, `k_${hashKey(k1.key)}.json`);
    const rec1 = readJson(recFile);
    ok(k1.status === "minted" && /^[0-9a-f]{32}$/.test(rec1.emailDigest) && /^[0-9a-f]{32}$/.test(rec1.cardDigest) && rec1.email === "New.Buyer@Example.com", "a new key's record keeps the email as given (receipts go to it) and keyed digests of the email and the card");
    ok(!("emailKey" in rec1) && !("cardFingerprint" in rec1) && !readFileSync(recFile, "utf8").includes("fp_card_shared") && !readFileSync(recFile, "utf8").includes("new.buyer@example.com"), "no normalized email and no raw card fingerprint is stored");

    // A record an older build wrote, landing after this store was made (a deploy's overlap).
    const legacyFile = join(DIR, `k_${hashKey("legacy")}.json`);
    writeFileSync(legacyFile, JSON.stringify({ keyId: "legacykey001", email: "Legacy@Example.com", emailKey: "legacy@example.com", cardFingerprint: "fp_card_shared", balanceMicro: 10_000_000, heldMicro: 0, loadedMicro: 10_000_000, spentMicro: 0, calls: 0, createdAt: iso(clock - 3_600_000), lastUsedAt: null }));
    const byCard = { email: "third@example.com", cardFingerprint: "fp_card_shared", cardDigest: rec1.cardDigest };
    const pack = CREDIT_PACKS["credits-10"].cents;
    ok(await cr._internals.boughtInDayCents(byCard, clock) === 2 * pack, "the daily limit counts the older record by its raw fingerprint and the new one by its digest (one card)");
    ok(await cr._internals.boughtInDayCents({ email: "legacy@example.com", cardFingerprint: null, cardDigest: null }, clock) === pack, "the daily limit counts the older record by its normalized email");
    ok((await cr.balancesForEmail("LEGACY@example.com")).map((b) => b.keyId).join() === "legacykey001", "the balance page finds the older record by its email before it is rewritten");

    // The next load rewrites it.
    const cr2 = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock, tagSecret: SECRET });
    const leg = readJson(legacyFile);
    ok(!("emailKey" in leg) && !("cardFingerprint" in leg) && leg.cardDigest === rec1.cardDigest && /^[0-9a-f]{32}$/.test(leg.emailDigest) && leg.balanceMicro === 10_000_000 && !readFileSync(legacyFile, "utf8").includes("fp_card_shared"), "the store's next load rewrites the older record with keyed digests (the balance untouched)");
    ok(await cr2._internals.boughtInDayCents(byCard, clock) === 2 * pack && (await cr2.balancesForEmail("legacy@example.com")).length === 1, "after the rewrite the same buyer still matches, by its digests");
    ok(cr2.migrateBuyerDigests() === 0, "a second rewrite finds nothing left to change");
  }

  // ---- card report records: deleted at 7 years, never one owed ------------------------------------
  {
    const DIR = join(ROOT, "human-checkout");
    const T = Date.parse("2034-01-15T00:00:00Z");
    const hc = createHumanCheckout({ stripe: {}, generate: async () => ({ report: "x" }), baseUrl: "https://agent402.tools", storeDir: DIR, onSale: () => {}, now: () => T, log: () => {} });
    const put = (id, body) => writeFileSync(join(DIR, `${id}.json`), JSON.stringify(body));
    const old = iso(yearsAgo(T, CARD_REPORT_RETENTION_YEARS, DAY));
    put("cs_olddone", { status: "done", kind: "report", slug: "dossier", input: "AAPL", report: "# r", at: old, public: true, publicId: "rp_oldoldoldold1" });
    put("cs_oldfail", { status: "error", refundId: "re_1", refundOwed: false, at: old });
    put("cs_oldowed", { status: "error", refundId: null, refundOwed: true, at: old });
    put("cs_oldissue", { status: "done", report: "# r", at: old });
    put("cs_recent", { status: "done", report: "# r", at: iso(yearsAgo(T, 1)) });
    writeFileSync(join(DIR, "_public.json"), JSON.stringify({ rp_oldoldoldold1: "cs_olddone" }));
    writeFileSync(join(DIR, "_issues.json"), JSON.stringify({ cs_oldissue: { kind: "refund-owed", at: old } }));
    ok(readPublicReport("rp_oldoldoldold1", DIR)?.status === "done", "setup: the old report is public");
    const dry = await hc.pruneRetention({ now: T, apply: false });
    ok(dry.due === 2 && dry.removed === 0 && existsSync(join(DIR, "cs_olddone.json")), `a count-only pass changes nothing (${JSON.stringify(dry)})`);
    const r = await hc.pruneRetention({ now: T });
    ok(r.removed === 2 && !existsSync(join(DIR, "cs_olddone.json")) && !existsSync(join(DIR, "cs_oldfail.json")), `a delivered or refunded report past ${CARD_REPORT_RETENTION_YEARS} years is deleted (${JSON.stringify(r)})`);
    ok(readPublicReport("rp_oldoldoldold1", DIR) === null && !("rp_oldoldoldold1" in readJson(join(DIR, "_public.json"))), "its public link is removed with it");
    ok(existsSync(join(DIR, "cs_oldowed.json")) && existsSync(join(DIR, "cs_oldissue.json")) && existsSync(join(DIR, "cs_recent.json")), "a record whose refund is owed, one on the owed list and a recent one are kept");
    // A deleted record's session is never fulfilled again (no free report, no
    // second sale), nor is a session whose payment was refunded; a fresh paid
    // one is (the control).
    const created = (ms) => Math.floor(ms / 1000);
    const sess = {
      cs_olddone: { id: "cs_olddone", mode: "payment", payment_status: "paid", created: created(Date.parse(old) - 60_000), payment_intent: "pi_olddone", customer_details: { email: "o@example.com" }, metadata: { product: "dossier", input: "AAPL" } },
      cs_refd: { id: "cs_refd", mode: "payment", payment_status: "paid", created: created(T - 3_600_000), payment_intent: "pi_refd", customer_details: { email: "r@example.com" }, metadata: { product: "dossier", input: "AAPL" } },
      cs_freshpaid: { id: "cs_freshpaid", mode: "payment", payment_status: "paid", created: created(T - 3_600_000), payment_intent: "pi_fresh", customer_details: { email: "f@example.com" }, metadata: { product: "dossier", input: "AAPL" } },
    };
    const charges = { pi_olddone: { amount: 900, amount_refunded: 900, refunded: true }, pi_refd: { amount: 900, amount_refunded: 900, refunded: true }, pi_fresh: { amount: 900, amount_refunded: 0, refunded: false } };
    let gens = 0; const sales = [];
    const st = { checkout: { sessions: { retrieve: async (id) => sess[id] } }, paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: charges[pi] }) }, refunds: { create: async () => ({ id: "re_x", status: "succeeded" }), list: async () => ({ data: [] }) } };
    const hc2 = createHumanCheckout({ stripe: st, generate: async () => { gens++; return { report: "# again", title: "AAPL", sources: [], tables: [] }; }, baseUrl: "https://agent402.tools", storeDir: DIR, onSale: (s) => sales.push(s), now: () => T, log: () => {} });
    const again = await hc2.fulfill("cs_olddone");
    charges.pi_olddone = { amount: 900, amount_refunded: 0, refunded: false };
    const againUnrefunded = await hc2.fulfill("cs_olddone", { fresh: true });
    const refd = await hc2.fulfill("cs_refd");
    ok(again.status === "not_found" && againUnrefunded.status === "not_found" && !existsSync(join(DIR, "cs_olddone.json")), `a session whose record the retention pass deleted is not fulfilled again, refunded or not (${again.status}, ${againUnrefunded.status})`);
    ok(refd.status === "error" && /refunded/.test(refd.error) && !existsSync(join(DIR, "cs_refd.json")), `a session whose payment was refunded is not fulfilled (${refd.status})`);
    const fresh = await hc2.fulfill("cs_freshpaid");
    await waitUntil(() => { const p = hc2.peek("cs_freshpaid"); return p && p.status !== "generating"; }, { deadlineMs: 20_000, stepMs: 10 });
    ok(fresh.status === "generating" && hc2.peek("cs_freshpaid")?.status === "done" && gens === 1 && sales.length === 1, `control: a fresh paid session is fulfilled once and booked once (${gens} generation, ${sales.length} sale)`);
  }

  // ---- a failed report is counted under a keyed digest -----------------------------------------
  {
    const DIR = join(ROOT, "hc-failures");
    const SECRET = Buffer.from("report-secret");
    const sessions = {
      cs_f1: { id: "cs_f1", payment_status: "paid", payment_intent: "pi_f1", customer_details: { email: "Fails@Example.com" }, metadata: { product: "research", input: "FAIL" } },
      cs_l1: { id: "cs_l1", payment_status: "paid", payment_intent: "pi_l1", customer_details: { email: "older@example.com" }, metadata: { product: "dossier", input: "AAPL" } },
      cs_c1: { id: "cs_c1", payment_status: "paid", payment_intent: "pi_c1", customer_details: { email: "clean@example.com" }, metadata: { product: "dossier", input: "AAPL" } },
    };
    let gen = 0;
    const stripe = { checkout: { sessions: { retrieve: async (id) => sessions[id] } }, refunds: { create: async () => ({ id: `re_${Math.random()}`, status: "succeeded" }) } };
    const legacy = reportFailureKeys("older@example.com", SECRET).legacy;
    ok(legacy === createHash("sha256").update("older@example.com").digest("hex").slice(0, 24) && reportFailureKeys("older@example.com", SECRET).key.startsWith("k_") && reportFailureKeys("older@example.com", SECRET).key !== legacy, "the keyed digest is not the unkeyed hash an older build wrote");
    const t = Date.now();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(DIR, { recursive: true });
    writeFileSync(join(DIR, "_failures.json"), JSON.stringify({ [legacy]: [t - 3000, t - 2000, t - 1000] }));
    const hc = createHumanCheckout({ stripe, generate: async (kind, slug, input) => { gen++; if (input === "FAIL") throw Object.assign(new Error("Nothing found under that name."), { statusCode: 404 }); /* a buyer-input failure: the only kind the per-buyer count reads (isBuyerInputFailure) */ return { report: "# ok", title: input, sources: [], tables: [] }; }, baseUrl: "https://agent402.tools", storeDir: DIR, onSale: () => {}, log: () => {}, tagSecret: SECRET });
    const settle = async (id) => { let r = null; await hc.fulfill(id); await waitUntil(() => (r = hc.peek(id)) && r.status !== "generating", { deadlineMs: 20_000, stepMs: 10 }); return r; };
    const f1 = await settle("cs_f1");
    const idx = readJson(join(DIR, "_failures.json"));
    const mine = reportFailureKeys("fails@example.com", SECRET);
    ok(f1.status === "error" && Array.isArray(idx[mine.key]) && idx[mine.key].length === 1 && !(mine.legacy in idx) && !JSON.stringify(idx).includes("fails@example.com"), "a failed report is counted under the keyed digest of the email alone");
    const before = gen;
    const l1 = await settle("cs_l1");
    ok(l1.status === "error" && gen === before, "failures an older build counted under the unkeyed hash still count: the buyer past the limit is refunded without a generation");
    const c1 = await settle("cs_c1");
    ok(c1.status === "done" && gen === before + 1, "control: another buyer's report is generated");
  }

  // ---- a connected app's grant: keyed digest of the owner's email ---------------------------------
  {
    const store = { body: {}, failWrites: true };
    store.read = async () => ({ ok: true, body: structuredClone(store.body) });
    store.update = async (fn) => {
      const r = fn(structuredClone(store.body));
      if (r === SKIP_UPDATE) return { ok: true };
      if (store.failWrites) return { ok: false, error: "down" };
      store.body = JSON.parse(JSON.stringify(r));
      return { ok: true };
    };
    const now = Date.now();
    store.body = { codes: {}, tokens: {}, grants: { ["a".repeat(32)]: { clientId: "c_" + "1".repeat(32), clientName: "An app", email: "owner@example.com", keyId: "abcdef123456", capUsd: 1, scope: "credits:spend", createdAt: iso(now), lastUsedAt: null } } };
    const oa = createMcpOAuth({ credits: { balancesForEmail: async () => [], grantSpentToday: async () => 0 }, store, secret: "s".repeat(32), baseUrl: "https://agent402.tools", limits: createMemoryLimits(), now: () => now, sendEmail: async () => true, log: () => {} });
    ok((await oa.grantsForEmail("owner@example.com")).length === 1 && (await oa.grantsForEmail("other@example.com")).length === 0, "an older grant is found by its email while its rewrite cannot be written");
    store.failWrites = false;
    const listed = await oa.grantsForEmail("Owner@Example.com");
    const g = Object.values(store.body.grants)[0];
    ok(listed.length === 1 && typeof g.emailMac === "string" && !("email" in g) && !JSON.stringify(store.body).includes("owner@example.com"), "once the store takes writes the grant is rewritten with a keyed digest and still found");
    ok(await oa.revokeForEmail("owner@example.com", "a".repeat(32)) && !(await oa.revokeForEmail("other@example.com", "a".repeat(32))), "the owner, matched by the digest, can disconnect it; nobody else");
  }

  // ---- the daily pass applies the purchase parts whatever LEDGER_RETENTION says ----------------------
  {
    const seen = [];
    const stub = (name) => async (...args) => { seen.push([name, args.at(-1)?.apply]); return { due: 0, removed: 0 }; };
    const out = await runLedgerRetention({ env: {}, log: () => {}, deps: { sales: stub("sales"), refunds: stub("refunds"), sanctions: stub("sanctions"), refusals: stub("refusals"), creditKeys: stub("creditKeys"), cardReports: stub("cardReports") } });
    const applied = Object.fromEntries(seen);
    ok(out.apply === false && applied.sales === false && applied.creditKeys === true && applied.cardReports === true && applied.refusals === true, `a dry run of the money records still applies the purchase records' retention (${JSON.stringify(seen)})`);
    seen.length = 0;
    await runLedgerRetention({ env: { LEDGER_RETENTION: "off" }, log: () => {}, deps: { sales: stub("sales"), refunds: stub("refunds"), sanctions: stub("sanctions"), refusals: stub("refusals"), creditKeys: stub("creditKeys"), cardReports: stub("cardReports") } });
    ok(seen.map((x) => x[0]).join() === "refusals,creditKeys,cardReports", `LEDGER_RETENTION=off skips the money records only (${seen.map((x) => x[0]).join()})`);
    const calls = [];
    const deps = purchaseRecordDeps(() => ({ credits: { pruneRetention: async (o) => { calls.push(["credits", o.apply]); return { due: 1, reduced: 1, removed: 0 }; } }, reports: null }));
    const a = await deps.creditKeys({ apply: true }), b = await deps.cardReports({ apply: true });
    ok(calls.length === 1 && a.reduced === 1 && b.skipped === "store off", "the stores are read when the pass runs (a store that is off is skipped)");
  }

  // ---- what the public text says about these records matches the code -----------------------
  {
    const { CHANGELOG_ENTRIES } = await import("../src/changelog.js");
    const items = CHANGELOG_ENTRIES.flatMap((e) => e.items || []).join("\n");
    const md = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    for (const [where, t] of [["src/changelog.js", items], ["CHANGELOG.md", md]]) {
      // A key's record keeps the email itself (receipts, sign-in, the unclaimed-property report).
      ok(!/stored email and card values are keyed hashes/.test(t) && /card values and lookup keys are keyed hashes; the email is kept for receipts, sign-in and unclaimed-property reports/.test(t), `${where}: the retention line says the email is kept, and what for`);
      // The least-location checkout collects a billing country, never an address.
      ok(!/identified by a US billing address/.test(t) && /identified by a US billing country/.test(t), `${where}: personal use names a US billing country, not an address`);
      ok(!/with any sales tax, VAT or GST included/.test(t), `${where}: the personal-use-everywhere line names only the tax Stripe calculates where we are registered`);
    }
    const { PERSONAL_ALL_NOTE } = await import("../src/credits-sales.js");
    ok(/Stripe calculates where we are registered/.test(PERSONAL_ALL_NOTE) && !/that applies where you are/.test(PERSONAL_ALL_NOTE), "the personal-use-everywhere note is scoped to where we are registered");
    // /privacy: what the email itself is kept for, and the remitted record's hold.
    const { privacyPage } = await import("../src/privacy.js");
    const { pageText } = await import("./lib/html-text.js");
    const pv = pageText(privacyPage("https://agent402.tools")).replace(/\s+/g, " ");
    ok(!/the email itself is kept only to send/.test(pv) && /reported to North Carolina's unclaimed property program where the law requires it, as the owner's detail in that report and remittance/.test(pv), "/privacy: the email is the owner's detail in an unclaimed-property report and remittance");
    ok(/the record is neither reduced nor deleted sooner than five years after that report/.test(pv), "/privacy: a remitted record is neither reduced nor deleted for five years after the report");
  }
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(`\ntest-purchase-record-retention: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
