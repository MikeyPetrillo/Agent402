// Prepaid credits for people (src/credits.js, src/credits-account.js): top-ups
// to the same balance within the cap, a refund on request split over the
// payments that loaded a balance, the balance page's email sign-in and
// session, history by tool with a CSV export, a new key for a lost one, our
// own receipt and low-balance emails, and every route of the page absent while
// sales are off. Offline: file backend, a stubbed Stripe, mail captured (the
// real sender runs once with fetch replaced, so nothing leaves the process).
process.env.EMAIL_FROM = "credits@agent402.tools";
process.env.ZEPTOMAIL_TOKEN = "zepto-test-token";
// No mail leaves this suite: a send to the mail provider made by the credits
// store (a new key's email) is answered here; section (8) replaces fetch whole.
{
  const netFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (/zeptomail/i.test(String(url)) ? { ok: true, status: 200, text: async () => "{}", json: async () => ({}) } : netFetch(url, init));
}
process.env.RESEND_API_KEY = "";
process.env.COMPANY_POSTAL_ADDRESS = "PO Box 1, Test Town, NC 00000";
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const DIR = mkdtempSync(join(tmpdir(), "credits-account-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.EMAIL_STATUS_FILE = join(DIR, "email-status.json");
delete process.env.CREDITS_SALES;
delete process.env.CREDITS_BALANCE_MAX_USD;
looseCreditsChecks();

const { createCredits, hashKey, CREDIT_PACKS, LOW_BALANCE_MICRO } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, historyCsv, SIGN_IN_ANSWER, SIGN_IN_TTL_MS, SESSION_IDLE_MS, SESSION_MAX_MS, ACCOUNT_COOKIE, NEW_KEY_FRESH_SIGN_IN_MS, buildLowBalanceEmail, buildRefundEmail, buildNewKeyEmail, CARD_REFUND_TIMING } = await import("../src/credits-account.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const on = () => { process.env.CREDITS_SALES = "on"; };
const offSales = () => { delete process.env.CREDITS_SALES; };

// ---- Stripe stub ------------------------------------------------------------
let clock = Date.parse("2026-11-18T12:00:00Z");
const sessions = {}, charges = {}, made = {}, byIdem = {}, creates = [];
let seq = 0, refundStatus = "succeeded";
const paid = (id, pack, pi, email, meta = {}) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email }, metadata: { credits_pack: pack, ...meta } };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
};
const stripe = {
  checkout: { sessions: {
    create: async (a) => { creates.push(a); const id = `cs_new${creates.length}`; return { id, url: `https://checkout.stripe.com/c/${id}` }; },
    retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; },
  } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: {
    create: async (a, opts = {}) => {
      if (opts.idempotencyKey && byIdem[opts.idempotencyKey]) return { ...made[byIdem[opts.idempotencyKey]] };
      const c = charges[a.payment_intent];
      const amt = a.amount ?? (c.amount - c.amount_refunded);
      if (c.amount_refunded + amt > c.amount) throw new Error("amount exceeds charge");
      const r = { id: `re_${++seq}`, amount: amt, status: refundStatus, payment_intent: a.payment_intent, metadata: a.metadata || {} };
      made[r.id] = r; if (opts.idempotencyKey) byIdem[opts.idempotencyKey] = r.id;
      if (r.status !== "failed" && r.status !== "canceled") c.amount_refunded += amt;
      return { ...r };
    },
    retrieve: async (id) => ({ ...made[id] }),
    list: async ({ payment_intent }) => ({ data: Object.values(made).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
  },
};
const lows = [], receipts = [], newKeys = [], refundNotes = [];
let refundNoteThrows = false;
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock,
  onLowBalance: (n) => lows.push(n), onReceipt: (r) => receipts.push(r), onNewKey: (n) => newKeys.push(n), onRefund: (n) => { refundNotes.push(n); if (refundNoteThrows) throw new Error("mail down"); } });
const recOf = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));
const spend = (key, usd, slug = "whois") => { const a = cr.authorize(key, usd); if (!a.ok) throw new Error(`authorize ${a.reason}`); return cr.settle(a.hash, a.heldMicro, slug); };

// ---- (1) top-ups -------------------------------------------------------------
on();
paid("cs_t1", "credits-20", "pi_t1", "Buyer@X.com");
const T = await cr.claim("cs_t1");
ok(T.status === "minted" && T.balanceUsd === 20, "a $20 purchase mints a key");
ok(receipts.length === 1 && receipts[0].kind === "purchase" && receipts[0].amountUsd === 20 && receipts[0].email === "Buyer@X.com", "the purchase sends our own receipt");
spend(T.key, 1.5, "whois");
spend(T.key, 0.5, "dns-lookup");
// Before payment: a top-up the cap has no room for is refused with the room left.
let err = null;
creates.length = 0;
try { await cr.createTopupCheckout(T.keyId, "buyer@x.com", "credits-100"); } catch (e) { err = e; }
ok(err?.statusCode === 400 && err.roomUsd === 82 && err.capUsd === 100 && /room for \$82\.00 more/.test(err.message) && creates.length === 0, `an over-cap top-up is refused before any checkout, with the room left ("${String(err?.message).slice(0, 90)}")`);
err = null;
try { await cr.createTopupCheckout(T.keyId, "other@x.com", "credits-20"); } catch (e) { err = e; }
ok(err?.statusCode === 404 && creates.length === 0, "a top-up for a balance another email bought is refused");
const co = await cr.createTopupCheckout(T.keyId, "buyer@x.com", "credits-50");
const made50 = creates.at(-1);
ok(co.url && made50.metadata.credits_topup === T.keyId && made50.metadata.credits_account === "buyer@x.com" && made50.customer_email === "Buyer@X.com" && made50.line_items[0].price_data.unit_amount === 5000 && /\/credits\/account\?topup=/.test(made50.success_url), "a top-up checkout names the balance, the signed-in email and the pack, and returns to the balance page");
ok(!/a402_/.test(JSON.stringify(made50)), "the checkout carries no key");
paid("cs_t2", "credits-50", "pi_t2", "buyer@x.com", { credits_topup: T.keyId, credits_account: "buyer@x.com" });
const t2 = await cr.claim("cs_t2");
ok(t2.status === "topped_up" && t2.addedUsd === 50 && t2.balanceUsd === 68 && t2.keyId === T.keyId && !t2.key, "a paid top-up adds to the same balance and shows no key");
ok(cr.balance(T.key).balanceUsd === 68 && cr.balance(T.key).loadedUsd === 70, "the same key now holds $68 of $70 loaded");
ok((await cr.claim("cs_t2")).status === "topped_up" && cr.balance(T.key).balanceUsd === 68, "a second claim of the top-up adds nothing");
ok(receipts.length === 2 && receipts[1].kind === "topup" && receipts[1].amountUsd === 50 && receipts[1].balanceUsd === 68, "the top-up sends our own receipt");
// The cap checked again when the payment lands: a second top-up paid meanwhile is refunded in full.
paid("cs_t3", "credits-50", "pi_t3", "buyer@x.com", { credits_topup: T.keyId, credits_account: "buyer@x.com" });
const t3 = await cr.claim("cs_t3");
ok(t3.status === "over_balance_cap" && t3.refunded === true && cr.balance(T.key).balanceUsd === 68 && charges.pi_t3.amount_refunded === 5000, "a paid top-up that no longer fits under the cap is refunded in full and adds nothing");
paid("cs_t4", "credits-20", "pi_t4", "buyer@x.com", { credits_topup: T.keyId, credits_account: "someone@else.com" });
const t4 = await cr.claim("cs_t4");
ok(t4.status === "topup_refused" && t4.refunded === true && charges.pi_t4.amount_refunded === 2000 && cr.balance(T.key).balanceUsd === 68, "a top-up naming a balance the account does not hold is refunded and adds nothing");
// The daily limit counts each payment on its own day.
process.env.CREDITS_DAILY_MAX_USD = "80";
paid("cs_t5", "credits-20", "pi_t5", "buyer@x.com", { credits_topup: T.keyId, credits_account: "buyer@x.com" });
ok((await cr.claim("cs_t5")).status === "over_limit" && charges.pi_t5.amount_refunded === 2000, "a top-up past the daily purchase limit (purchase + top-up today) is refunded");
clock += 86_400_001;
paid("cs_t6", "credits-20", "pi_t6", "buyer@x.com", { credits_topup: T.keyId, credits_account: "buyer@x.com" });
const t6 = await cr.claim("cs_t6");
ok(t6.status === "topped_up" && t6.balanceUsd === 88, "a day later the same top-up lands");
looseCreditsChecks();

// ---- (2) history by tool ------------------------------------------------------
const hist = await cr.historyFor(T.keyId, "BUYER@x.com");
ok(hist && hist.byTool.map((t) => `${t.tool}:${t.calls}:${t.spentUsd}`).join() === "whois:1:1.5,dns-lookup:1:0.5", `history totals by tool (${hist?.byTool.map((t) => t.tool).join()})`);
ok(hist.rows.map((r) => r.type).join() === "topup,topup,charge,charge,purchase", `history lists top-ups, charges and the purchase, newest first (${hist.rows.map((r) => r.type).join()})`);
ok((await cr.historyFor(T.keyId, "other@x.com")) === null, "another email cannot read the history");
const csv = historyCsv({ rows: [...hist.rows, { at: "2026-11-18T00:00:00.000Z", type: "charge", tool: "=HYPERLINK(\"x\")", amountUsd: 0.001 }], holds: [] });
ok(csv.startsWith("date,type,tool,amount_usd\n") && csv.includes(",charge,whois,1.500000") && csv.includes(`"'=HYPERLINK(""x"")"`), "the CSV has a header, one row per entry, and a cell a spreadsheet would run is quoted");
const listed = await cr.balancesForEmail(" buyer@X.COM ");
ok(listed.length === 1 && listed[0].keyId === T.keyId && listed[0].roomUsd === 12 && !JSON.stringify(listed).includes("a402_") && !JSON.stringify(listed).includes(hashKey(T.key)), "the email's balances are listed by key id with the room left, never the key or its hash");

// ---- (3) refund on request across payments --------------------------------------
const rr0 = await cr.requestRefundFor(T.keyId, "buyer@x.com");
ok(rr0.status === "refunded" && rr0.refundedUsd === 88, `the unspent balance is refunded without the key ($${rr0.refundedUsd})`);
const parts = recOf(T.key).refundRequest.parts;
ok(parts.map((p) => `${p.pi}:${p.cents}`).join() === "pi_t6:2000,pi_t2:5000,pi_t1:1800" && parts.every((p) => p.state === "done"), `newest payment first, never more than a payment has left (${parts.map((p) => `${p.pi}:${p.cents}`).join()})`);
ok(charges.pi_t6.amount_refunded === 2000 && charges.pi_t2.amount_refunded === 5000 && charges.pi_t1.amount_refunded === 1800, "each charge shows exactly its part");
ok(cr.balance(T.key).disabled && cr.balance(T.key).balanceUsd === 0, "the balance is closed");
err = null;
try { await cr.createTopupCheckout(T.keyId, "buyer@x.com", "credits-20"); } catch (e) { err = e; }
ok(err?.statusCode === 400 && /closed/.test(err.message), "a refunded balance cannot be topped up");
// A part that fails is owed; the others stay done; asking again sends that part alone.
paid("cs_u1", "credits-20", "pi_u1", "u@x.com");
const U = await cr.claim("cs_u1");
paid("cs_u2", "credits-20", "pi_u2", "u@x.com", { credits_topup: U.keyId, credits_account: "u@x.com" });
await cr.claim("cs_u2");
const createsBefore = seq;
refundStatus = "failed";
const u1 = await cr.requestRefund(U.key);
ok(u1.status === "pending" && recOf(U.key).refundRequest.state === "failed" && (await cr.refundRequestsOwed()).includes(U.keyId), "a refund Stripe fails leaves the request owed");
refundStatus = "succeeded";
const u2 = await cr.requestRefund(U.key);
ok(u2.status === "refunded" && charges.pi_u1.amount_refunded === 2000 && charges.pi_u2.amount_refunded === 2000 && seq === createsBefore + 4 && !(await cr.refundRequestsOwed()).includes(U.keyId), "asking again sends each failed part anew, once, and the request is done");
// A refund made by hand of one top-up takes it off the balance and keeps the key working.
paid("cs_v1", "credits-20", "pi_v1", "v@x.com");
const V = await cr.claim("cs_v1");
paid("cs_v2", "credits-20", "pi_v2", "v@x.com", { credits_topup: V.keyId, credits_account: "v@x.com" });
await cr.claim("cs_v2");
cr.disableByPaymentIntent("pi_v2", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
ok(cr.balance(V.key).balanceUsd === 20 && !cr.balance(V.key).disabled, "a top-up refunded in full in Stripe takes its amount off and the key keeps working");
cr.disableByPaymentIntent("pi_v1", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
ok(cr.balance(V.key).balanceUsd === 0 && cr.balance(V.key).disabled, "once every payment is refunded in full the key is disabled");

// ---- (3b) the one email about a refund the holder asked for ----------------------
{
  const mine = (k) => refundNotes.filter((n) => n.keyId === k);
  ok(mine(T.keyId).length === 1 && mine(T.keyId)[0].state === "done" && mine(T.keyId)[0].refundedUsd === 88 && mine(T.keyId)[0].email === "Buyer@X.com", "a refund that went through raises one notice, state done, with the amount");
  await cr.requestRefundFor(T.keyId, "buyer@x.com"); await cr.requestRefund(T.key);
  ok(mine(T.keyId).length === 1, "asking again, from the page or with the key, raises no second one");
  ok(mine(U.keyId).length === 1 && mine(U.keyId)[0].state === "retry", "a refund that failed and was retried raised one, at the first request");
  paid("cs_m1", "credits-5", "pi_m1", "m@x.com");
  const M = await cr.claim("cs_m1");
  const h = cr.authorize(M.key, 1);
  await cr.requestRefund(M.key);
  ok(mine(M.keyId).length === 0, "a request that moved nothing (a call in flight) raises none");
  cr.release(h.hash, h.heldMicro);
  refundStatus = "pending"; refundNoteThrows = true;
  const m1 = await cr.requestRefund(M.key);
  refundStatus = "succeeded"; refundNoteThrows = false;
  ok(m1.status === "pending" && m1.refundUsd === 5 && charges.pi_m1.amount_refunded === 500, "a notice that throws changes neither the refund nor its answer");
  ok(mine(M.keyId).length === 1 && mine(M.keyId)[0].state === "sent", "the API request raises it too; a refund the card processor holds reads sent");
  await cr.requestRefund(M.key);
  ok(mine(M.keyId).length === 1, "...and it is not raised again after the failed mail");
  const urls = { keyId: "0123456789ab", accountUrl: "https://a.test/credits/account", termsUrl: "https://a.test/terms#refunds" };
  const mails = {
    done: buildRefundEmail({ state: "done", refundedUsd: 4.99, ...urls }), sent: buildRefundEmail({ state: "sent", refundUsd: 5, ...urls }),
    waiting: buildRefundEmail({ state: "waiting", refundUsd: 5, awaitingUsd: 5, ...urls }), retry: buildRefundEmail({ state: "retry", refundUsd: 5, finalUsd: 2, ...urls }),
  };
  ok(/\$4\.99 sent/.test(mails.done.subject) && /on its way/.test(mails.sent.subject) && /waiting for our approval/.test(mails.waiting.subject) && /not sent yet/.test(mails.retry.subject) && /Ask again/.test(mails.retry.text) && /\$2\.00 of this key's balance/.test(mails.retry.text) && !/balance is closed/.test(mails.retry.text), "each state says the amount and where the refund stands");
  ok(Object.values(mails).every((m) => !/\d+ (business |working )?(day|hour|week)|\u2014/i.test(m.text)), "no email states a time of its own");
  const terms = (await import("../src/terms.js")).termsPage?.("https://agent402.tools");
  if (terms) ok(terms.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").includes(CARD_REFUND_TIMING), "the one timing sentence is the one /terms publishes");
  else ok(false, "the terms page rendered");
  ok(!/from your balance page/.test(buildNewKeyEmail(urls).text) && /login command in a terminal/.test(buildNewKeyEmail(urls).text), "the new-key email is true of a key issued by a terminal login too");
}

// ---- (4) low-balance notice --------------------------------------------------------
paid("cs_l1", "credits-20", "pi_l1", "l@x.com");
const L = await cr.claim("cs_l1");
spend(L.key, 17, "research");
ok(lows.length === 0, "no notice while the balance stays at or above $2.00");
spend(L.key, 1.5);
ok(lows.length === 1 && lows[0].keyId === L.keyId && lows[0].email === "l@x.com" && lows[0].balanceUsd === 1.5, "a charge that crosses under $2.00 sends one notice");
spend(L.key, 0.5);
ok(lows.length === 1, "...and only once for that crossing");
paid("cs_l2", "credits-20", "pi_l2", "l@x.com", { credits_topup: L.keyId, credits_account: "l@x.com" });
await cr.claim("cs_l2");
spend(L.key, 19.5);
ok(lows.length === 2, "a top-up re-arms it: the next crossing sends again");
await cr.setLowNotice(L.keyId, false);
paid("cs_l3", "credits-20", "pi_l3", "l@x.com", { credits_topup: L.keyId, credits_account: "l@x.com" });
await cr.claim("cs_l3");
spend(L.key, 19.5);
ok(lows.length === 2, "a balance with the notice turned off gets none");
offSales();
paid("cs_l4", "credits-20", "pi_l4", "l4@x.com");
const L4 = await cr.claim("cs_l4");
spend(L4.key, 19);
ok(lows.length === 2 && receipts.length === receipts.filter((r) => r.email !== "l4@x.com").length, "with sales off no notice and no receipt is sent");
ok(LOW_BALANCE_MICRO === 2_000_000, "the notice line is $2.00 at most");
on();
{
  const { lowBalanceLineMicro, balanceText } = await import("../src/credits-figures.js");
  ok([2, 5, 10, 20, 100].map((d) => lowBalanceLineMicro(d * 1e6) / 1e6).join() === "0.5,1.25,2,2,2" && lowBalanceLineMicro(400_000) === 500_000 && lowBalanceLineMicro(0) === 2_000_000, "the line is a quarter of the last load, from $0.50 to $2.00");
  const n0 = lows.length;
  paid("cs_s2", "credits-2", "pi_s2", "small@x.com");
  const S = await cr.claim("cs_s2");
  spend(S.key, 0.002); spend(S.key, 1.4);
  ok(lows.length === n0, "a $2 pack sends no notice from its first call");
  spend(S.key, 0.1);
  ok(lows.length === n0 + 1 && lows.at(-1).balanceUsd === 0.498 && lows.at(-1).lineUsd === 0.5, "it sends one under $0.50, while calls still go through");
  ok((await cr.balancesForEmail("small@x.com"))[0].lowNoticeUsd === 0.5 && (await cr.balancesForEmail("l@x.com"))[0].lowNoticeUsd === 2, "the page reads each balance's own line");
  const m = buildLowBalanceEmail({ ...lows.at(-1), accountUrl: "u", unsubscribeUrl: "v" });
  ok(/\$0\.498 left/.test(m.subject) && /a quarter of what you last added to it \(at least \$0\.50, at most \$2\.00\); for this balance that is \$0\.50/.test(m.text), `the mail states the rule and the real balance (${m.subject})`);
  ok(balanceText(1.998) === "$1.998" && balanceText(1.99999) === "$1.9999" && balanceText(2) === "$2.00" && balanceText(0.29) === "$0.29" && balanceText(0) === "$0.00" && balanceText(0.00005) === "less than $0.0001", "a balance is never shown as more than it holds");
}

// ---- (5) a new key for a lost one ---------------------------------------------------
paid("cs_k1", "credits-20", "pi_k1", "k@x.com");
const K = await cr.claim("cs_k1");
ok((await cr.keyHasSpent(K.keyId)) === false && (await cr.keyHasSpent("ck_unknown")) === false && (await cr.keyHasSpent("")) === false, "keyHasSpent: a key that has not spent, an unknown id and an empty id read false");
spend(K.key, 1, "whois");
ok((await cr.keyHasSpent(K.keyId)) === true, "keyHasSpent: a key whose debit landed reads true");
const held = cr.authorize(K.key, 1);
ok((await cr.issueNewKey(K.keyId, "k@x.com")).status === "in_flight", "a balance with a call in flight keeps its key");
cr.release(held.hash, held.heldMicro);
ok((await cr.issueNewKey(K.keyId, "not@x.com")).status === "unknown", "another email cannot issue a key for it");
const nk = await cr.issueNewKey(K.keyId, "K@x.com");
ok(nk.status === "issued" && /^a402_/.test(nk.key) && nk.key !== K.key && nk.keyId === K.keyId && nk.balanceUsd === 19, "a new key is issued for the same balance");
ok(cr.authorize(K.key, 0.001).reason === "unknown", "the old key stops working at once");
const a2 = cr.authorize(nk.key, 0.5); cr.settle(a2.hash, a2.heldMicro, "whois");
ok((await cr.keyHasSpent(nk.keyId)) === true, "keyHasSpent: a key issued for a lost one keeps what the balance spent");
ok(cr.balance(nk.key).balanceUsd === 18.5 && (await cr.historyFor(K.keyId, "k@x.com")).rows.some((r) => r.type === "key"), "the new key spends the same balance and the history keeps the change");
ok(readdirSync(DIR).filter((f) => f === `k_${hashKey(K.key)}.json`).length === 0, "the old key's record is gone from the store");
ok((await cr.claim("cs_k1")).status === "claimed" && (await cr.claim("cs_k1")).keyId === K.keyId, "the purchase's thanks page still finds the balance");
ok(newKeys.length === 1 && newKeys[0].email === "k@x.com", "the email on the balance is told a new key was issued");

// ---- (5b) the balance page reads one record, not every key file ----------------------
{
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  paid("cs_idx", "credits-20", "pi_idx", "idx@x.com");
  const KI = await cr.claim("cs_idx");
  ok((await cr.balancesForEmail("IDX@x.com")).map((b) => b.keyId).join() === KI.keyId && (await cr.historyFor(KI.keyId, "idx@x.com"))?.keyId === KI.keyId, "file store: a balance bought after the lookup index was built is found by email and by key id");
  // Count the store's directory walks and the key files it opens during the
  // lookups: only this key's own file (read again under its lock by the
  // top-up switch's write) may be opened.
  const real = { readdirSync: fs.readdirSync, openSync: fs.openSync };
  let walks = 0, reads = 0;
  const own = `k_${hashKey(KI.key)}.json`;
  fs.readdirSync = (...a) => { walks++; return real.readdirSync(...a); };
  fs.openSync = (...a) => { const f = String(a[0]); if (/k_[0-9a-f]+\.json$/.test(f) && !f.endsWith(own)) reads++; return real.openSync(...a); };
  syncBuiltinESMExports();
  let found;
  try {
    found = [await cr.balancesForEmail("idx@x.com"), await cr.historyFor(KI.keyId, "idx@x.com"), await cr.setLowNotice(KI.keyId, true), await cr.balancesForEmail("nobody@x.com")];
  } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
  ok(found[0].length === 1 && found[1] && found[2] === true && found[3].length === 0 && walks === 0 && reads === 0, `file store: the sign-in, history and top-up lookups walk no directory and read no other key's file (${walks} walks, ${reads} reads)`);
}

// ---- (6) sign-in, sessions -----------------------------------------------------------
const mail = [];
const store = createJsonDocument({ name: "credits-account-test", file: join(DIR, "_account.json"), log: () => {} });
const acct = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { mail.push(m); return true; }, store,
  ipLimiter: createLimiter("t-ip", { perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter("t-email", { perMin: 2, perHour: 6 }), now: () => clock, log: () => {} });
const known = acct.requestSignIn("K@x.com", "1.1.1.1"), unknown = acct.requestSignIn("nobody@x.com", "1.1.1.1");
ok(known.status === 200 && unknown.status === 200 && known.message === unknown.message && known.message === SIGN_IN_ANSWER, "a known and an unknown address get the same answer");
await known.work; await unknown.work;
ok(mail.length === 2 && mail.map((m) => m.to).sort().join() === "k@x.com,nobody@x.com" && mail.every((m) => /\/credits\/account\/verify\?t=/.test(m.text)), "every address is sent a link, so a new buyer signs in before a first purchase");
{ const k = mail.find((m) => m.to === "k@x.com"); mail.length = 0; mail.push(k); }
ok(!/a402_/.test(mail[0].text + mail[0].html), "the sign-in email carries no key");
ok(acct.requestSignIn("not-an-email", "1.1.1.1").status === 400, "a malformed address is refused");
{
  const quiet = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async () => { throw new Error("sent"); }, mailOn: () => false, store, now: () => clock, log: () => {} });
  const none = quiet.requestSignIn("k@x.com", "9.9.9.9");
  ok(none.status === 503 && /cannot send email, so no sign-in code was sent/.test(none.message) && !none.work, "with no mail provider the sign-in says no code was sent");
}
acct.requestSignIn("k@x.com", "1.1.1.1");
ok(acct.requestSignIn("k@x.com", "1.1.1.1").status === 429 && acct.requestSignIn("nobody@x.com", "1.1.1.1").status === 200, "requests are limited per address for one asker");
ok(acct.requestSignIn("k@x.com", "2.2.2.2").status === 200, "another asker's requests for that address never spend this one's share (the owner is not locked out)");
// The limit counts a mailbox, not a spelling: "+tag" and Gmail's dots and
// googlemail.com reach one inbox, so they share it; mail goes as typed.
{
  const { mailboxKey } = await import("../src/mailbox-key.js");
  ok(mailboxKey(" V.Ictim+news@GoogleMail.com ") === "victim@gmail.com" && mailboxKey("a.b+c@example.com") === "a.b@example.com" && mailboxKey("plain@x.com") === "plain@x.com" && mailboxKey("+only@x.com") === "+only@x.com", "the mailbox key folds +tags, and Gmail's dots and domain");
  const sentTo = [];
  const mb = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { sentTo.push(m.to); return true; }, store, ipLimiter: createLimiter(`t-mb-ip-${Math.random()}`, { perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter(`t-mb-e-${Math.random()}`, { perMin: 2, perHour: 6 }), now: () => clock, log: () => {} });
  const codes = ["victim@gmail.com", "victim+1@gmail.com", "v.ictim@gmail.com", "victim+2@googlemail.com"].map((e) => mb.requestSignIn(e, "5.5.5.1").status);
  ok(codes[0] === 200 && codes[1] === 200 && codes[2] === 429 && codes[3] === 429, `spellings of one mailbox share one asker's limit (${codes.join(",")})`);
}
// A stranger cannot lock the owner out of the sign-in link: each asker
// (a network, an IPv6 /64) has its own share for a mailbox; the mailbox's
// ceiling across askers holds back askers that already asked, and a first ask
// past it comes from a fixed allowance, so many networks cannot raise the mail
// a mailbox gets. Run at the minimum limits (1 per window) and at a random size.
for (const [label, per] of [["the minimum limits", 1], ["random limits", 2 + Math.floor(Math.random() * 5)]]) {
  const sentTo = [];
  const tag = `${label}-${Math.random()}`;
  const mk = () => createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { sentTo.push(m.to); return true; }, store,
    ipLimiter: createLimiter(`t-own-ip-${tag}`, { perMin: 1000, perHour: 1000 }),
    emailLimiter: createLimiter(`t-own-e-${tag}`, { perMin: per, perHour: per }),
    mailboxLimiter: createLimiter(`t-own-m-${tag}`, { perMin: per * 2, perHour: per * 2 }),
    coldLimiter: createLimiter(`t-own-c-${tag}`, { perMin: per, perHour: per }), now: () => clock, log: () => {} });
  const a = mk();
  const owner = `owner-${Math.floor(Math.random() * 1e6)}@x.com`;
  // The stranger spends its own share from one network.
  const stranger = Array.from({ length: per + 3 }, () => a.requestSignIn(owner, "203.0.113.9").status);
  ok(stranger.slice(0, per).every((c) => c === 200) && stranger.slice(per).every((c) => c === 429), `${label}: one stranger network gets its own share, then 429 (${stranger.join(",")})`);
  ok(a.requestSignIn(owner, "198.51.100.7").status === 200, `${label}: the owner's own network still gets a link`);
  {
    const other = `v6-${Math.floor(Math.random() * 1e6)}@x.com`;
    const six = Array.from({ length: per + 1 }, (_, i) => a.requestSignIn(other, `2001:db8:aa:1::${i + 1}`).status);
    ok(six.slice(0, per).every((c) => c === 200) && six[per] === 429, `${label}: addresses in one IPv6 /64 are one asker (${six.join(",")})`);
  }
  // Many networks: the mailbox's total stays bounded (ceiling plus the fixed first-ask allowance).
  const many = Array.from({ length: 40 }, (_, i) => a.requestSignIn(owner, `172.${16 + i}.0.1`).status);
  const admitted = stranger.filter((c) => c === 200).length + 1 + many.filter((c) => c === 200).length;
  ok(admitted === per * 2 + per, `${label}: forty more networks cannot push the mailbox past its ceiling and first-ask allowance (${admitted} admitted)`);
  // After those networks the ceiling and the allowance are spent. A browser
  // already signed in to the mailbox is the owner's and still gets its link;
  // a new network with no session, and a session for another mailbox, do not.
  {
    ok(a.requestSignIn(owner, "198.18.7.1").status === 429, `${label}: setup, a new network with no session is refused once many networks have asked`);
    ok(a.requestSignIn(owner, "198.18.8.1", { ownerEmail: "someone-else@x.com" }).status === 429, `${label}: a browser signed in to another mailbox is refused the same way`);
    const first = a.requestSignIn(owner, "198.18.9.1", { ownerEmail: owner.replace("@", "+Home@").toUpperCase() }).status;
    ok(first === 200, `${label}: after many networks, a browser signed in to the mailbox still gets its link (${first})`);
    const more = Array.from({ length: per + 3 }, (_, i) => a.requestSignIn(owner, `198.19.${i}.1`, { ownerEmail: owner }).status);
    ok(1 + more.filter((c) => c === 200).length === per, `${label}: the owner's pass is bounded for the mailbox across networks (${[first, ...more].join(",")})`);
  }
  // The first-ask allowance is spent once per wide network (an IPv4 /24, an
  // IPv6 /48): rotating /64s inside one /48 (or addresses inside one /24)
  // takes one first ask in all, so it cannot spend the allowance an owner's
  // fresh network needs.
  {
    const b = mk();
    const owner2 = `owner2-${Math.floor(Math.random() * 1e6)}@x.com`;
    for (const net of ["203.0.113.9", "203.0.114.9"]) for (let i = 0; i < per; i++) b.requestSignIn(owner2, net);
    const rotated = Array.from({ length: 8 }, (_, i) => b.requestSignIn(owner2, `2001:db8:77:${i + 1}::1`).status);
    const sameV4 = Array.from({ length: 8 }, (_, i) => b.requestSignIn(owner2, `192.0.2.${i + 1}`).status);
    ok(rotated.filter((c) => c === 200).length <= 1 && sameV4.filter((c) => c === 200).length <= 1, `${label}: /64s inside one /48, and addresses inside one /24, take one first ask each (${rotated.join(",")} / ${sameV4.join(",")})`);
    if (per > 2) ok(b.requestSignIn(owner2, "198.51.100.7").status === 200, `${label}: the owner's fresh network still gets a link after them`);
  }
}
const ipAcct = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async () => true, store, ipLimiter: createLimiter("t-ip2", { perMin: 2, perHour: 40 }), emailLimiter: createLimiter("t-email2", { perMin: 100, perHour: 100 }), now: () => clock, log: () => {} });
ipAcct.requestSignIn("a1@x.com", "3.3.3.3"); ipAcct.requestSignIn("a2@x.com", "3.3.3.3");
ok(ipAcct.requestSignIn("a3@x.com", "3.3.3.3").status === 429, "...and per client address");
// The sign-in email draws on hourly send budgets from the private table, one
// for the whole service and one per client network (an IPv6 /64): past either
// the answer is the same and no mail is sent.
{
  const { useGuardsTable, guardsTable } = await import("./lib/credits-guards-table.js");
  const { createMemoryLimits } = await import("../src/shared-limits.js");
  const keep = guardsTable();
  const sentTo = [];
  const mk = () => createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { sentTo.push(m.to); return true; }, store, limits: createMemoryLimits(), now: () => clock, log: () => {} });
  try {
    useGuardsTable({ ...keep, account: { ...keep.account, sendsGlobalPerHour: 2, sendsPerNetHour: 10 } });
    const g = mk();
    const rs = [];
    for (let i = 0; i < 3; i++) { const r = g.requestSignIn(`spray${i}@x.com`, "10.0.0.1"); rs.push(r); await r.work; }
    ok(rs.every((r) => r.status === 200 && r.message === SIGN_IN_ANSWER) && sentTo.length === 2, `past the service-wide hourly send budget the answer is the same and no more mail goes to a network that already sent (${sentTo.length} sent)`);
    const other = g.requestSignIn("someone-else@x.com", "10.9.9.1"); await other.work;
    ok(other.status === 200 && sentTo.length === 3 && sentTo.at(-1) === "someone-else@x.com", "a drained service-wide budget still sends a network's first link of the hour (one requester cannot stop everyone's)");
    const again = g.requestSignIn("someone-else2@x.com", "10.9.9.1"); await again.work;
    ok(sentTo.length === 3, "and that network's next one waits like the rest");
    const near = g.requestSignIn("near@x.com", "10.9.9.200"); await near.work;
    ok(near.status === 200 && sentTo.length === 3, "past the budget, another address in the same IPv4 /24 gets no first link");
    let rotated = 0;
    for (let k = 1; k <= 5; k++) { const before = sentTo.length; const r = g.requestSignIn(`rot${k}@x.com`, `2001:db8:7:${k}::1`); await r.work; if (sentTo.length > before) rotated++; }
    ok(rotated === 1, `past the budget, rotating /64s inside one IPv6 /48 gets one first link in all (${rotated})`);
    sentTo.length = 0;
    useGuardsTable({ ...keep, account: { ...keep.account, sendsPerNetHour: 1 } });
    const n = mk();
    const rn = [];
    for (const [e, ip] of [["n1@x.com", "2001:db8:1:2::1"], ["n2@x.com", "2001:db8:1:2::99"], ["n3@x.com", "2001:db8:1:3::1"]]) { const r = n.requestSignIn(e, ip); rn.push(r); await r.work; }
    ok(rn.every((r) => r.status === 200 && r.message === SIGN_IN_ANSWER) && sentTo.join() === "n1@x.com,n3@x.com", `past one /64's hourly send budget the answer is the same and no mail is sent; another /64 has its own (${sentTo.join()})`);
  } finally { useGuardsTable(keep); }
}
const token = new URL(mail[0].text.match(/https:\/\/\S+/)[0]).searchParams.get("t");
const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
ok((await acct.redeem(tampered)) === null, "a tampered token signs nobody in");
const s1 = await acct.redeem(token);
ok(s1 && s1.email === "k@x.com" && (await acct.sessionEmail(s1.sid)) === "k@x.com", "the link signs the purchase email in");
ok((await acct.redeem(token)) === null, "the link works once");
const late = acct.signInToken("k@x.com", clock - SIGN_IN_TTL_MS - 1);
ok((await acct.redeem(late)) === null, "an expired link signs nobody in");
const stored = readFileSync(join(DIR, "_account.json"), "utf8");
ok(!stored.includes(s1.sid), "the server keeps a hash of the session id, never the id");
clock += SESSION_IDLE_MS - 1000;
ok((await acct.sessionEmail(s1.sid)) === "k@x.com", "use inside the idle window keeps the session");
clock += SESSION_IDLE_MS - 1000;
ok((await acct.sessionEmail(s1.sid)) === "k@x.com", "...and moves the idle deadline");
clock += SESSION_IDLE_MS + 1;
ok((await acct.sessionEmail(s1.sid)) === null, "a session unused for 30 minutes ends");
const s2 = await acct.redeem(acct.signInToken("k@x.com"));
for (let t = 0; t < SESSION_MAX_MS; t += SESSION_IDLE_MS / 2) { clock += SESSION_IDLE_MS / 2; await acct.sessionEmail(s2.sid); }
ok((await acct.sessionEmail(s2.sid)) === null, "a session ends after 12 hours however it is used");
const s3 = await acct.redeem(acct.signInToken("k@x.com"));
await acct.signOut(s3.sid);
ok((await acct.sessionEmail(s3.sid)) === null, "signing out ends the session");

// ---- (6b) retention: ended sessions and expired link records are deleted -------------
{
  const RET = join(DIR, "_account-retention.json");
  const retStore = createJsonDocument({ name: "credits-account-retention", file: RET, log: () => {} });
  const mk = (extra = {}) => createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async () => true, store: retStore,
    ipLimiter: createLimiter(`t-ret-ip-${Math.random()}`, { perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter(`t-ret-e-${Math.random()}`, { perMin: 1000, perHour: 1000 }), now: () => clock, log: () => {}, sweepEveryMs: 0, ...extra });
  const ra = mk();
  const doc = () => { try { return JSON.parse(readFileSync(RET, "utf8")); } catch { return {}; } };
  const counts = () => { const d = doc(); return `${Object.keys(d.sessions || {}).length}/${Object.keys(d.used || {}).length}`; };
  // Two sessions that end (idle), their two used links past expiry; then a fresh session.
  const ended = async () => { await ra.redeem(ra.signInToken("k@x.com")); await ra.redeem(ra.signInToken("k@x.com")); clock += Math.max(SESSION_IDLE_MS, SIGN_IN_TTL_MS) + 1; };
  await ended();
  const fresh = await ra.redeem(ra.signInToken("k@x.com"));
  ok(counts() === "1/1", `redeeming a link deletes the ended sessions and expired link records (${counts()})`);
  await ended();
  ok(counts() === "2/2" || counts() === "3/3", `two more sessions end (${counts()})`);
  ok((await ra.sessionEmail(fresh.sid)) === null && counts() === "0/0", `a session read deletes every ended session and expired link record, not only its own (${counts()})`);
  await ra.redeem(ra.signInToken("k@x.com"));
  await ra.redeem(ra.signInToken("k@x.com"));
  const keep = await ra.redeem(ra.signInToken("k@x.com"));
  clock += Math.max(SESSION_IDLE_MS, SIGN_IN_TTL_MS) + 1;
  await ra.signOut(keep.sid);
  ok(counts() === "0/0", `signing out deletes its own session and every ended one (${counts()})`);
  const k2 = await ra.redeem(ra.signInToken("k@x.com"));
  clock += SESSION_MAX_MS + 1;
  const r = ra.requestSignIn("nobody@x.com", "9.9.9.9");
  await r.work;
  ok(counts() === "0/0" && (await ra.sessionEmail(k2.sid)) === null, `a sign-in request deletes ended sessions and expired link records after its answer (${counts()})`);
  await ended();
  // Two ended sessions, their two used links, and the code the request above mailed (past its life now).
  ok((await ra.sweep()) === 5 && counts() === "0/0" && Object.keys(doc().codes || {}).length === 0, `the sweep deletes them and the expired code with no request at all (${counts()})`);
  // The timer: an account built with a sweep interval deletes them on its own, and the timer never holds the process open.
  await ended();
  const timed = mk({ sweepEveryMs: 40 });
  await new Promise((res) => setTimeout(res, 200));
  timed.stopSweep();
  ok(counts() === "0/0", `the periodic sweep deletes ended sessions and expired link records unprompted (${counts()})`);
}

// ---- (7) the routes -------------------------------------------------------------------
const app = express();
app.use(express.json());
const pageOf = (name) => (...a) => `<html>${name}:${a.join("|")}</html>`;
// A request the CDN carried, as the server's resolver marks it
// (src/cdn-client-ip.js req.viaCdn): a test request says so with this header.
const VIA_CDN = (req, _res, next) => { if (req.headers["x-test-via-cdn"] === "1") req.viaCdn = true; next(); };
app.use(VIA_CDN);
mountCreditsAccount(app, { express, account: acct, credits: cr, baseUrl: "https://agent402.tools", salesOn: () => /^on$/.test(process.env.CREDITS_SALES || ""), clientIp: (req) => req.ip,
  page: { account: pageOf("account"), verify: pageOf("verify"), notice: pageOf("notice"), noticeOff: pageOf("noticeOff") }, writeLimiter: createLimiter("t-w", { perMin: 1000, perHour: 1000 }),
  packs: () => Object.entries(CREDIT_PACKS).map(([id, p]) => ({ id, usd: p.cents / 100 })), capUsd: () => 100,
  categories: () => [{ id: "web", label: "Web and documents" }, { id: "ai", label: "AI and compute" }],
  callsLeftOf: (usd, used) => ({ basis: "seen", text: `calls for ${usd} over ${used.map((u) => `${u.tool}x${u.calls}`).join("+") || "none"}` }) });
app.use((_req, res) => res.status(404).send("absent"));
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const B = `http://127.0.0.1:${server.address().port}`;
const SAME = { "sec-fetch-site": "same-origin" };
const req = (path, { method = "GET", body, headers = {}, form = false } = {}) => fetch(`${B}${path}`, { method, redirect: "manual", headers: { ...(body !== undefined ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}), ...headers }, body: body === undefined ? undefined : form ? new URLSearchParams(body).toString() : JSON.stringify(body) });

const ROUTES = [["GET", "/credits/account"], ["GET", "/credits/account/app.js"], ["POST", "/credits/account/sign-in"], ["GET", "/credits/account/verify?t=x"], ["POST", "/credits/account/verify"], ["POST", "/credits/account/sign-out"], ["GET", "/credits/account/session.json"], ["GET", "/credits/account/history.json?key=abc"], ["GET", "/credits/account/history.csv?key=abc"], ["POST", "/credits/account/top-up"], ["POST", "/credits/account/refund"], ["POST", "/credits/account/new-key"], ["POST", "/credits/account/combine"], ["POST", "/credits/account/low-notice"], ["GET", "/credits/low-balance/off?key=a&k=b"], ["POST", "/credits/low-balance/off"]];
offSales();
const offAnswers = await Promise.all(ROUTES.map(async ([m, p]) => { const r = await req(p, { method: m, body: m === "POST" ? {} : undefined, headers: SAME }); return `${r.status}:${await r.text()}`; }));
ok(offAnswers.every((a) => a === "404:absent"), `with sales off every route of the page falls through as absent (${ROUTES.length} routes)`);
on();
ok((await req("/credits/account")).status === 200 && (await (await req("/credits/account/app.js")).text()).includes("credits/account"), "with sales on the page and its script are served");
ok((await req("/credits/account/sign-in", { method: "POST", body: { email: "k@x.com" } })).status === 403, "a sign-in request from another site is refused");
const signInR = await req("/credits/account/sign-in", { method: "POST", body: { email: "fresh@x.com" }, headers: { origin: "https://agent402.tools" } });
ok(signInR.status === 200 && (await signInR.json()).message === SIGN_IN_ANSWER, "a sign-in request from our own page is answered");
const tok = acct.signInToken("k@x.com");
const vGet = await req(`/credits/account/verify?t=${encodeURIComponent(tok)}`);
ok(vGet.status === 200 && (await vGet.text()).startsWith("<html>verify:") && !vGet.headers.get("set-cookie") && vGet.headers.get("referrer-policy") === "no-referrer", "opening the link shows a button and signs nobody in (a mail scanner's fetch spends nothing)");
ok((await req("/credits/account/verify", { method: "POST", body: { t: tok }, form: true })).status === 403, "the button's POST must come from our own page");
const vPost = await req("/credits/account/verify", { method: "POST", body: { t: tok }, form: true, headers: SAME });
const setCookie = vPost.headers.get("set-cookie") || "";
ok(vPost.status === 303 && vPost.headers.get("location") === "/credits/account", "pressing it signs in and returns to the balance page");
ok(new RegExp(`^${ACCOUNT_COOKIE}=[A-Za-z0-9_-]{43}; Path=/credits/account; HttpOnly; SameSite=Strict; Max-Age=\\d+; Secure$`).test(setCookie), `the session cookie is scoped, HttpOnly, SameSite=Strict and Secure (${setCookie.replace(/=[A-Za-z0-9_-]{43}/, "=<sid>")})`);
const C = { cookie: setCookie.split(";")[0] };
ok((await req("/credits/account/verify", { method: "POST", body: { t: tok }, form: true, headers: SAME })).status === 400, "the same link cannot sign in twice");
const sess = await (await req("/credits/account/session.json", { headers: C })).json();
ok(sess.email === "k@x.com" && sess.balances.length === 1 && sess.balances[0].keyId === K.keyId && sess.capUsd === 100, "the session lists the balances bought with that email");
ok((await req("/credits/account/session.json")).status === 401, "without the cookie the page reads nothing");
{
  // Each balance carries a feedback mailto whose subject names its public key
  // id (12 hex characters) and nothing that authenticates.
  const fb = sess.balances[0].feedback || {};
  ok(fb.email === "help@agent402.tools" && fb.href === `mailto:help@agent402.tools?subject=${encodeURIComponent(`Credits feedback, key ${K.keyId}`)}` && /^[0-9a-f]{12}$/.test(K.keyId), `each balance offers a feedback mailto with the key id in its subject (${fb.href})`);
  ok(!fb.href.includes(K.key) && !fb.href.includes("a402_") && !fb.href.includes(hashKey(K.key)) && !fb.href.includes(hashKey(K.key).slice(0, 13)), "the feedback mailto never carries the key, its prefix or its full hash");
  const { creditsFeedbackHref, CREDITS_HELP_EMAIL } = await import("../src/credits-sales.js");
  const { COMPANY_MAILBOXES } = await import("../src/company.js");
  ok(CREDITS_HELP_EMAIL === COMPANY_MAILBOXES.operator, "the feedback address is the company's support mailbox");
  ok(!/["'`][^"'`\n]*@agent402\.tools/.test(readFileSync(new URL("../src/credits-sales.js", import.meta.url), "utf8")) && /CREDITS_HELP_EMAIL = COMPANY_MAILBOXES\.operator/.test(readFileSync(new URL("../src/credits-sales.js", import.meta.url), "utf8")), "the credits help address is read from the company's mailboxes, never typed");
  ok(creditsFeedbackHref(K.key) === "mailto:help@agent402.tools?subject=Credits%20feedback" && creditsFeedbackHref(hashKey(K.key)) === "mailto:help@agent402.tools?subject=Credits%20feedback", "given a key or a full hash instead of a key id, the subject names neither");
  const { creditsAccountPage } = await import("../src/credits-account-page.js");
  const page = creditsAccountPage("https://agent402.tools");
  ok(/id="acct-request-tool">Missing a tool\? Your agent can ask for it with the free <span[^>]*>demand\.request<\/span> tool on the connector at <span[^>]*>https:\/\/agent402\.tools\/mcp<\/span>\.<\/p>/.test(page), "the balance page says an agent can ask for a missing tool with demand.request on /mcp");
  const acctJs = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  ok(/"Questions or feedback\? ", h\("a", \{ href: b\.feedback\.href, text: b\.feedback\.email \}\)/.test(acctJs), "each balance card shows the server's feedback mailto");
  // A balance as calls left (src/credits-coverage.js callsLeft, scripts/test-credits-coverage.js):
  // the route hands the reading the balance and the key's most-used tools, and
  // the list of tools itself stays off the answer.
  const b0 = sess.balances[0];
  ok(b0.callsLeft?.text === `calls for ${b0.balanceUsd} over ${(await cr.historyFor(K.keyId, "k@x.com")).byTool.sort((x, y) => y.calls - x.calls || x.tool.localeCompare(y.tool)).slice(0, 5).map((t) => `${t.tool}x${t.calls}`).join("+") || "none"}` && !("usedMost" in b0), `each balance reads in calls left from its own most-used tools (${b0.callsLeft?.text})`);
  ok(sess.balancePage === "https://agent402.tools/credits/account", "the session names the balance page");
  ok(/if \(b\.callsLeft && b\.callsLeft\.text\) card\.appendChild\(h\("p", \{ class: "acct-calls", text: b\.callsLeft\.text \+ "\." \}\)\)/.test(acctJs), "each balance card shows its calls left under the amount");
}
const csvR = await req(`/credits/account/history.csv?key=${K.keyId}`, { headers: C });
ok(csvR.status === 200 && /text\/csv/.test(csvR.headers.get("content-type")) && /attachment; filename="agent402-credits-[0-9a-f]{12}\.csv"/.test(csvR.headers.get("content-disposition")) && (await csvR.text()).includes(",charge,whois,"), "the CSV downloads by key id");
ok((await req(`/credits/account/history.json?key=${T.keyId}`, { headers: C })).status === 404, "a balance on another email is not found");
ok((await req("/credits/account/top-up", { method: "POST", body: { key: K.keyId, pack: "credits-20" }, headers: C })).status === 403, "a write with the cookie from another site is refused");
const over = await req("/credits/account/top-up", { method: "POST", body: { key: K.keyId, pack: "credits-100" }, headers: { ...C, ...SAME } });
const overJ = await over.json();
ok(over.status === 400 && overJ.roomUsd === 81.5 && /\$81\.50/.test(overJ.error), `an over-cap top-up is refused before payment with the room left (${overJ.error})`);
const topR = await (await req("/credits/account/top-up", { method: "POST", body: { key: K.keyId, pack: "credits-20" }, headers: { ...C, ...SAME } })).json();
ok(/^https:\/\/checkout\.stripe\.com\//.test(topR.url), "a top-up that fits opens checkout");
{
  // The stablecoin method at a top-up (CREDITS_CRYPTO on): not offered when
  // the CDN places the visitor in New York (src/credits-crypto-region.js);
  // the checkout still opens, with the card. The same headers from a client
  // the CDN did not carry, another state, and no region at all change nothing.
  const had = process.env.CREDITS_CRYPTO;
  process.env.CREDITS_CRYPTO = "on";
  const top = async (headers = {}) => { const n = creates.length; const r = await req("/credits/account/top-up", { method: "POST", body: { key: K.keyId, pack: "credits-20" }, headers: { ...C, ...SAME, ...headers } }); const j = await r.json(); return { status: r.status, url: j.url, made: creates.length === n + 1 ? creates.at(-1) : null }; };
  const NY = { "cf-ipcountry": "US", "cf-region-code": "NY" };
  const ny = await top({ "x-test-via-cdn": "1", ...NY }), spoofed = await top(NY), nc = await top({ "x-test-via-cdn": "1", "cf-ipcountry": "US", "cf-region-code": "NC" }), unknown = await top({ "x-test-via-cdn": "1", "cf-ipcountry": "US" }), none = await top();
  ok(ny.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(ny.url) && ny.made?.excluded_payment_method_types.includes("crypto"), `a top-up started from New York opens checkout without the stablecoin method (${ny.status}, ${ny.made?.excluded_payment_method_types})`);
  ok([spoofed, nc, unknown, none].every((x) => x.status === 200 && x.made && !x.made.excluded_payment_method_types.includes("crypto")), "controls: the same headers on a request the CDN did not carry, another state, a country with no region and no location at all are offered the method as before");
  const { excluded_payment_method_types: _a, ...nyRest } = ny.made;
  const { excluded_payment_method_types: _b, ...ncRest } = nc.made;
  ok(JSON.stringify(nyRest) === JSON.stringify(ncRest), "the New York checkout differs in the method list alone");
  if (had === undefined) delete process.env.CREDITS_CRYPTO; else process.env.CREDITS_CRYPTO = had;
}
{
  // Signed in as one person, naming a balance another person holds: no checkout is made, for a pack the same request may buy for its own balance.
  const before = creates.length;
  const foreign = await req("/credits/account/top-up", { method: "POST", body: { key: L.keyId, pack: "credits-20", email: "l@x.com" }, headers: { ...C, ...SAME } });
  ok(L.keyId !== K.keyId && foreign.status === 404 && creates.length === before, `a top-up of another account's balance is refused and opens no checkout (${foreign.status})`);
}
{
  // The spending limits and the "May not buy" rule are saved by one route.
  const save = async (body, headers = { ...C, ...SAME }) => { const r = await req("/credits/account/limits", { method: "POST", body: { key: K.keyId, ...body }, headers }); return { status: r.status, j: await r.json().catch(() => null) }; };
  const shown = async () => (await (await req("/credits/account/session.json", { headers: C })).json()).balances.find((b) => b.keyId === K.keyId).limits;
  ok((await shown()) === undefined, "a balance with nothing set shows no limits");
  const bad = await save({ dailyUsd: -1 });
  ok(bad.status === 400 && /number of dollars/.test(bad.j.error), "a limit that is not an amount is refused");
  for (const [label, blockedCategories] of [["a category the catalog does not have", ["web", "gambling"]], ["a category that is not a word", [7]], ["a rule that is not a list", "ai"]]) {
    const r = await save({ dailyUsd: 2, blockedCategories });
    ok(r.status === 400 && /May not buy/.test(r.j.error) && !/wallet/i.test(r.j.error) && (await shown()) === undefined, `${label} is refused and nothing is saved (${r.status})`);
  }
  ok((await save({ blockedCategories: ["ai"] }, C)).status === 403 && (await save({ blockedCategories: ["ai"] }, SAME)).status === 401 && (await shown()) === undefined, "the rule is saved only from the balance page, signed in");
  const set = await save({ dailyUsd: 2, perCallUsd: 0.5, blockedCategories: ["ai"] });
  ok(set.status === 200 && JSON.stringify(set.j.limits) === JSON.stringify({ dailyUsd: 2, perCallUsd: 0.5, blockedCategories: ["ai"] }) && JSON.stringify(await shown()) === JSON.stringify(set.j.limits), `the limits and the rule are saved together and shown on the page (${JSON.stringify(set.j)})`);
  const liveKey = nk.key;
  const no = cr.authorize(liveKey, 0.001, null, "ai"), yes = cr.authorize(liveKey, 0.001, null, "web");
  ok(!no.ok && no.reason === "category_blocked" && yes.ok, "the saved rule refuses its category and no other");
  cr.release(yes.hash, yes.heldMicro, yes.holdId ?? null);
  const kept = await save({ dailyUsd: 3 });
  ok(kept.status === 200 && JSON.stringify(kept.j.limits) === JSON.stringify({ dailyUsd: 3, perCallUsd: null, blockedCategories: ["ai"] }), "a save from a page that names no rule leaves the rule as it was");
  ok((await save({ blockedCategories: ["web"] }, { ...C, ...SAME })).status === 200 && (await req("/credits/account/limits", { method: "POST", body: { key: L.keyId, blockedCategories: ["web"] }, headers: { ...C, ...SAME } })).status === 404, "another account's balance takes no rule from this one");
  const cleared = await save({ blockedCategories: [] });
  ok(cleared.status === 200 && (await shown()) === undefined && cr.balance(liveKey).limits === undefined, "no limit and an empty list put the balance back as it was");
  const { creditsAccountPage } = await import("../src/credits-account-page.js");
  const html = creditsAccountPage("https://agent402.tools", { categories: [{ id: "web", label: "Web and documents" }, { id: "a\"b", label: "<b>x</b>" }] });
  const attr = /data-categories="([^"]*)"/.exec(html)?.[1] || "";
  const un = attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  ok(JSON.parse(un).length === 2 && JSON.parse(un)[0].label === "Web and documents" && !/<b>x/.test(attr) && /data-categories="\[\]"/.test(creditsAccountPage("https://agent402.tools", {})), "the page carries the categories it offers, escaped, and none when none is given");
  const js = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  ok(/"May not buy"/.test(js) && /body\.blockedCategories = blockedValue\(\)/.test(js) && /askAboveUsd: askAbove\.value === "" \? null : Number\(askAbove\.value\)/.test(js) && /data-categories/.test(js), "the page's script draws the rule and sends it with the limits");
}
// A new key needs a fresh sign-in: a session whose link was used more than
// NEW_KEY_FRESH_SIGN_IN_MS ago is refused (and the old key keeps working).
const clockAtSignIn = clock;
clock = clockAtSignIn + NEW_KEY_FRESH_SIGN_IN_MS + 1_000;
const stale = await req("/credits/account/new-key", { method: "POST", body: { key: K.keyId }, headers: { ...C, ...SAME } });
const staleJ = await stale.json();
ok(stale.status === 403 && staleJ.status === "sign_in_again" && !staleJ.key && cr.balance(nk.key)?.balanceUsd === 18.5, `a new key on a sign-in older than ten minutes is refused, the current key untouched (${stale.status} ${staleJ.status})`);
ok((await req("/credits/account/session.json", { headers: C })).status === 200, "the same session still reads the balance page");
clock = clockAtSignIn + NEW_KEY_FRESH_SIGN_IN_MS - 1_000;
const newK = await req("/credits/account/new-key", { method: "POST", body: { key: K.keyId }, headers: { ...C, ...SAME } });
const newKJ = await newK.json();
ok(newK.status === 200 && /^a402_/.test(newKJ.key) && newK.headers.get("cache-control") === "no-store", "a new key is answered once in the POST body, not stored by any cache");
ok(cr.authorize(nk.key, 0.001).reason === "unknown" && cr.balance(newKJ.key).balanceUsd === 18.5, "the previous key stops working and the new one holds the balance");
const lowOff = await req("/credits/account/low-notice", { method: "POST", body: { key: K.keyId, on: false }, headers: { ...C, ...SAME } });
ok(lowOff.status === 200 && (await cr.balancesForEmail("k@x.com"))[0].lowNotice === false, "the page turns the low-balance email off");
const refundR = await req("/credits/account/refund", { method: "POST", body: { key: K.keyId }, headers: { ...C, ...SAME } });
const refundJ = await refundR.json();
ok(refundR.status === 200 && refundJ.status === "refunded" && refundJ.refundedUsd === 18.5, "the refund button refunds the unspent balance without the key");
// A refund the server holds and does not send (src/credits.js status
// "blocked"): a 4xx with a neutral message on both refund routes, never a 500,
// and no word of why. The balance page's route is driven here; the key route
// answers through the same shared map (keyRefundAnswer).
{
  const real = cr.requestRefundFor;
  cr.requestRefundFor = async () => ({ status: "blocked", keyId: K.keyId, heldUsd: 18.5, refundedUsd: 0 });
  const held = await req("/credits/account/refund", { method: "POST", body: { key: K.keyId }, headers: { ...C, ...SAME } });
  const heldJ = await held.json();
  cr.requestRefundFor = real;
  const { REFUND_HELD_SENTENCE, keyRefundAnswer } = await import("../src/credits-sales.js");
  const neutral = (t) => typeof t === "string" && t.length > 0 && !/sanction|list|ofac|screen|block/i.test(t);
  ok(held.status === 403 && heldJ.status === "blocked" && heldJ.message === REFUND_HELD_SENTENCE && neutral(heldJ.message), `the balance page's refund route answers a held refund 403 with a neutral message (${held.status} ${heldJ.message})`);
  const key = keyRefundAnswer({ status: "blocked", keyId: "k", heldUsd: 1, refundedUsd: 0 });
  ok(key.http === 403 && key.body.message === REFUND_HELD_SENTENCE && neutral(key.body.message), `the key route's answer for a held refund is 403 with the same neutral message (${key.http})`);
  for (const [st, code] of [["refunded", 200], ["nothing_to_refund", 200], ["pending", 202], ["in_flight", 409], ["disputed", 409], ["unknown", 401], ["malformed", 401]]) ok(keyRefundAnswer({ status: st }).http === code && typeof keyRefundAnswer({ status: st }).body.message === "string", `control: the key route still answers ${st} ${code}`);
  ok(keyRefundAnswer({ status: "something-new" }).http === 500, "control: an unmapped status is still a 500");
  const { serverSource } = await import("./lib/server-source.js");
  const srv = serverSource();
  ok(/const answer = keyRefundAnswer\(r\);\s*res\.status\(answer\.http\)\.json\(answer\.body\);/.test(srv), "POST /api/credits/refund answers through keyRefundAnswer");
  ok(!/card refund/.test(readFileSync(new URL("../src/credits-account.js", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n")), "the balance page's refund words never say card refund");
}
const out = await req("/credits/account/sign-out", { method: "POST", headers: { ...C, ...SAME } });
ok(out.status === 200 && /Max-Age=0/.test(out.headers.get("set-cookie")) && (await req("/credits/account/session.json", { headers: C })).status === 401, "signing out clears the cookie and ends the session");
// The balance page reads its own session cookie on a sign-in request: a
// signed-in browser passes a mailbox ceiling strangers filled. And while the
// connector sign-in is on, a sign-in sets the session cookie for /oauth too.
{
  let connector = false;
  const tag = `own-http-${Math.random()}`;
  const a3 = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async () => true, store,
    ipLimiter: createLimiter(`t-ip-${tag}`, { perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter(`t-e-${tag}`, { perMin: 5, perHour: 5 }),
    mailboxLimiter: createLimiter(`t-m-${tag}`, { perMin: 1, perHour: 1 }), coldLimiter: createLimiter(`t-c-${tag}`, { perMin: 1, perHour: 1 }), log: () => {} });
  const app3 = express();
  app3.use(express.json());
  mountCreditsAccount(app3, { express, account: a3, credits: cr, baseUrl: "https://agent402.tools", salesOn: () => true, clientIp: (r) => String(r.headers["x-test-ip"] || r.ip), connectorOn: () => connector,
    page: { account: pageOf("account"), verify: pageOf("verify"), notice: pageOf("notice"), noticeOff: pageOf("noticeOff") }, writeLimiter: createLimiter(`t-w-${tag}`, { perMin: 1000, perHour: 1000 }), packs: () => [], capUsd: () => 100 });
  const s3 = await new Promise((r) => { const x = app3.listen(0, "127.0.0.1", () => r(x)); });
  const B3 = `http://127.0.0.1:${s3.address().port}`;
  const post3 = (path, body, headers = {}, form = false) => fetch(`${B3}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...SAME, ...headers }, body: form ? new URLSearchParams(body).toString() : JSON.stringify(body) });
  const signIn3 = async (email) => (await post3("/credits/account/verify", { t: a3.signInToken(email) }, {}, true)).headers.getSetCookie();
  const mine = `own3-${Math.floor(Math.random() * 1e6)}@x.com`;
  const plain = await signIn3(mine);
  ok(plain.length === 1 && /; Path=\/credits\/account; /.test(plain[0]), `with the connector sign-in off, a sign-in sets the session cookie for the balance page alone (${plain.length})`);
  connector = true;
  const both = await signIn3(mine), other = await signIn3("other3@x.com");
  ok(both.length === 2 && /; Path=\/credits\/account; /.test(both[0]) && new RegExp(`^${ACCOUNT_COOKIE}=[A-Za-z0-9_-]{43}; Path=/oauth; HttpOnly; SameSite=Strict; Max-Age=\\d+; Secure$`).test(both[1]) && both[0].split(";")[0] === both[1].split(";")[0],
    `with it on, the same session cookie is also set for /oauth, HttpOnly, SameSite=Strict and Secure (${both.map((c) => c.replace(/=[A-Za-z0-9_-]{43}/, "=<sid>")).join(" | ")})`);
  const ask = async (ip, cookie = null) => (await post3("/credits/account/sign-in", { email: mine }, { "x-test-ip": ip, ...(cookie ? { cookie } : {}) })).status;
  const fill = [await ask("203.0.113.31"), await ask("203.0.114.31")];
  ok(fill.join() === "200,200" && await ask("203.0.115.31") === 429, `setup: two stranger networks spend the mailbox's ceiling and its first-ask allowance, and a third is refused (${fill})`);
  ok(await ask("203.0.116.31", other[0].split(";")[0]) === 429, "a browser signed in to another mailbox is refused too");
  ok(await ask("203.0.117.31", both[0].split(";")[0]) === 200, "the browser signed in to that mailbox still gets its sign-in link");
  const out3 = (await post3("/credits/account/sign-out", {}, { cookie: both[0].split(";")[0] })).headers.getSetCookie();
  ok(out3.length === 2 && out3.every((c) => /Max-Age=0/.test(c)) && /Path=\/oauth;/.test(out3[1]), "signing out clears the cookie on both paths");
  ok(await ask("203.0.118.31", both[0].split(";")[0]) === 429, "and the signed-out cookie passes nothing");
  s3.close();
}
// The low-balance email's own link.
const offLink = new URL(acct.noticeOffLink(L.keyId));
ok((await req(`${offLink.pathname}?key=${L.keyId}&k=bad`)).status === 400, "a forged notice-off link is refused");
await cr.setLowNotice(L.keyId, true);
const oneClick = await req(`${offLink.pathname}${offLink.search}`, { method: "POST", body: { "List-Unsubscribe": "One-Click" }, form: true });
ok(oneClick.status === 200 && (await oneClick.json()).ok === true && (await cr.balancesForEmail("l@x.com"))[0].lowNotice === false, "the mail client's one-click unsubscribe turns the notice off");
const keyInUrl = ROUTES.some(([, p]) => /a402_/.test(p)) || /a402_/.test(acct.noticeOffLink(L.keyId)) || /a402_/.test(acct.signInLink("k@x.com"));
ok(!keyInUrl, "no route or link of the page carries a key");
server.close();

// ---- the visit's source rides the sign-in to the purchase --------------------------
// The emailed link opens the balance page with no campaign tag in its
// address, so the source asked for at sign-in is kept in the link's signed
// token (and beside the emailed code) and read back by the purchase.
{
  on();
  const seen = []; let refundAnswer = null;
  const stubCredits = new Proxy(cr, { get: (t, k) => (k === "createCheckout" ? async (pack, o) => { seen.push({ pack, ...o }); return { url: "https://checkout.example/c" }; } : k === "requestRefundFor" && refundAnswer ? async () => refundAnswer : t[k]) });
  const mailed = [];
  const store2 = (() => { let body = {}; return { read: async () => ({ ok: true, body }), update: async (fn) => { const next = await fn(JSON.parse(JSON.stringify(body))); if (next && typeof next === "object" && Object.keys(next).length) body = next; return { ok: true }; } }; })();
  const a2 = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { mailed.push(m); return true; }, store: typeof store?.update === "function" ? store : store2, ipLimiter: createLimiter(`t-src-${Math.random()}`, { perMin: 100, perHour: 1000 }), emailLimiter: createLimiter(`t-src-e-${Math.random()}`, { perMin: 100, perHour: 1000 }) });
  const claims = (tok) => a2.readToken(tok);
  ok(claims(a2.signInToken("s@x.com", Date.now(), "credits-5", "ask402"))?.s === "ask402" && claims(a2.signInToken("s@x.com", Date.now(), "credits-5", "ask402")).p === "credits-5", "the link's token carries a listed source beside the pack");
  ok(!("s" in claims(a2.signInToken("s@x.com", Date.now(), null, "newsletter"))) && !("s" in claims(a2.signInToken("s@x.com", Date.now(), null, "ask402<script>"))) && !("s" in claims(a2.signInToken("s@x.com"))), "an unlisted or malformed source, or none, puts nothing in the token");
  ok(new URL(a2.signInLink("s@x.com", null, "ask402")).search.includes("t=") && !/utm_|ask402/.test(a2.signInLink("s@x.com", null, "ask402")), "the emailed link shows no source in its address");
  const app2 = express();
  app2.use(express.json());
  app2.use(VIA_CDN);
  mountCreditsAccount(app2, { express, account: a2, credits: stubCredits, baseUrl: "https://agent402.tools", salesOn: () => true, clientIp: (r) => r.ip, page: { account: pageOf("account"), verify: pageOf("verify"), notice: pageOf("notice"), noticeOff: pageOf("noticeOff") }, writeLimiter: createLimiter("t-w-src", { perMin: 1000, perHour: 1000 }), packs: () => Object.entries(CREDIT_PACKS).map(([id, p]) => ({ id, usd: p.cents / 100 })), capUsd: () => 100 });
  const s2 = await new Promise((r) => { const x = app2.listen(0, "127.0.0.1", () => r(x)); });
  const B2 = `http://127.0.0.1:${s2.address().port}`;
  const call = (path, body, headers = {}, form = false) => fetch(`${B2}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...SAME, ...headers }, body: form ? new URLSearchParams(body).toString() : JSON.stringify(body) });
  const signInVia = async (email, source) => {
    const before = mailed.length;
    const r = await call("/credits/account/sign-in", { email, ...(source ? { source } : {}) });
    await waitUntil(() => mailed.length > before, { deadlineMs: 20_000 });
    const link = /https:\/\/agent402\.tools\/credits\/account\/verify\?t=[^\s"<]+/.exec(mailed.at(-1)?.text || "")?.[0];
    const t = link ? new URL(link).searchParams.get("t") : "";
    const v = await call("/credits/account/verify", { t }, {}, true);
    return { status: r.status, link, cookie: (v.headers.get("set-cookie") || "").split(";")[0] };
  };
  const tagged = await signInVia("src1@x.com", "ask402");
  ok(tagged.status === 200 && tagged.link && tagged.cookie.startsWith(`${ACCOUNT_COOKIE}=`), "a sign-in asked for with a source mails a link that signs in");
  await call("/credits/account/buy", { pack: "credits-5" }, { cookie: tagged.cookie });
  ok(seen.at(-1)?.source === "ask402" && seen.at(-1).email === "src1@x.com", `a purchase after the emailed link, whose request names no source, is booked under the sign-in's (${seen.at(-1)?.source})`);
  await call("/credits/account/buy", { pack: "credits-5", source: "x" }, { cookie: tagged.cookie });
  ok(seen.at(-1)?.source === "x", "a source in the purchase request itself (the page's own address) is the one used");
  const bad = await signInVia("src2@x.com", "newsletter");
  await call("/credits/account/buy", { pack: "credits-5" }, { cookie: bad.cookie });
  ok(bad.cookie && seen.at(-1)?.email === "src2@x.com" && seen.at(-1).source == null, "an unlisted source at sign-in reaches no purchase");
  const none = await signInVia("src3@x.com", null);
  await call("/credits/account/buy", { pack: "credits-5" }, { cookie: none.cookie });
  ok(seen.at(-1)?.email === "src3@x.com" && seen.at(-1).source == null, "control: a sign-in with no source books none");
  // A purchase started from New York asks for a checkout without the
  // stablecoin method (noCrypto); from anywhere else, or unplaced, it does not.
  {
    const NY = { "cf-ipcountry": "US", "cf-region-code": "NY" };
    const flagOf = async (headers) => { const n = seen.length; const r = await call("/credits/account/buy", { pack: "credits-5" }, { cookie: none.cookie, ...headers }); return seen.length === n + 1 && r.status === 200 ? seen.at(-1).noCrypto : `no checkout (${r.status})`; };
    ok((await flagOf({ "x-test-via-cdn": "1", ...NY })) === true, "a purchase started from New York passes noCrypto to the checkout, and the checkout is made");
    ok((await flagOf(NY)) === false && (await flagOf({ "x-test-via-cdn": "1", "cf-ipcountry": "US", "cf-region-code": "NC" })) === false && (await flagOf({ "x-test-via-cdn": "1", "cf-ipcountry": "US" })) === false && (await flagOf({})) === false, "controls: unproven New York headers, another state, no region and no location pass none");
  }
  // A balance that also holds credit bought from a wallet: that credit is
  // final and stays, so the page never says the balance is closed.
  {
    const ask = async (a) => { refundAnswer = a; const r = await call("/credits/account/refund", { key: "0123456789ab" }, { cookie: none.cookie }); refundAnswer = null; return { status: r.status, m: (await r.json()).message }; };
    const only = await ask({ status: "wallet_final", finalUsd: 10 }), part = await ask({ status: "refunded", refundedUsd: 20, finalUsd: 10 }), wait = await ask({ status: "pending", refundUsd: 25, finalUsd: 10 }), appr = await ask({ status: "pending", refundUsd: 5, awaitingApproval: true, awaitingUsd: 5, finalUsd: 10 });
    ok(only.status === 200 && /\$10\.00/.test(only.m) && /Nothing was refunded/.test(only.m), `a balance bought from a wallet alone: 200, the $10 stays and nothing is refunded (${only.status}: ${only.m})`);
    ok([part, wait, appr].every((x) => /\$10\.00/.test(x.m) && !/balance is closed/.test(x.m)) && part.status === 200 && wait.status === 202 && appr.status === 202 && /\$20\.00 was refunded/.test(part.m), `beside a card or USDC share the answer names both amounts and never a closed balance (${part.m} | ${wait.m} | ${appr.m})`);
    const plain = [await ask({ status: "refunded", refundedUsd: 20 }), await ask({ status: "pending", refundUsd: 20 })];
    ok(plain.every((x) => /balance is closed/.test(x.m)), "control: with no wallet credit the balance is said to be closed");
  }
  const acctJs = (await import("node:fs")).readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  ok(acctJs.includes('post("/sign-in", signInBody(email))') && acctJs.includes("if (saleSource) b.source = saleSource;"), "the page sends its address's source with the sign-in request");
  await new Promise((r) => s2.close(r));
}

// ---- (8) our emails, through the real sender (fetch replaced) -----------------------------
const sent = [];
globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => "{}" }; };
const { sendEmail } = await import("../src/email.js");
const real = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail, store, termsVersion: () => "2026-11-18", log: () => {} });
await real.sendLowBalance({ keyId: L.keyId, email: "l@x.com", balanceUsd: 1.5 });
const lowMail = sent.at(-1).body;
ok(/zeptomail/.test(sent.at(-1).url) && lowMail.to[0].email_address.address === "l@x.com", "the low-balance email goes through the transactional sender");
ok(lowMail.mime_headers?.["List-Unsubscribe"] === `<${real.noticeOffLink(L.keyId)}>` && lowMail.mime_headers?.["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "it carries a one-click unsubscribe for that notice");
ok(lowMail.textbody.includes(real.noticeOffLink(L.keyId)) && lowMail.htmlbody.includes("Stop low-balance emails"), "...and the same link in its body");
ok(lowMail.textbody.includes("PO Box 1, Test Town, NC 00000") && lowMail.htmlbody.includes("PO Box 1, Test Town, NC 00000"), "...and the company postal address");
await real.sendReceipt({ kind: "topup", email: "k@x.com", keyId: K.keyId, amountUsd: 20, balanceUsd: 38.5, at: "2026-11-18T12:00:00.000Z", paymentIntent: "pi_abcdefghijklmnop" });
const rc = sent.at(-1).body;
ok(/receipt/.test(rc.subject) && /Amount paid: \$20\.00/.test(rc.textbody) && /Balance now: \$38\.50/.test(rc.textbody) && /Terms accepted: version 2026-11-18/.test(rc.textbody) && rc.textbody.includes("PO Box 1, Test Town, NC 00000") && !/a402_/.test(rc.textbody), "the receipt states the amount, the balance, the terms version and the postal address, and no key");
{
  // The email that delivers a key: a feedback mailto with the key id only.
  paid("cs_fbmail", "credits-5", "pi_fbmail", "fbmail@x.com");
  const F = await cr.claim("cs_fbmail");
  await waitUntil(() => sent.some((m) => m.body.subject === "Your Agent402 credits key" && m.body.to[0].email_address.address === "fbmail@x.com"), { deadlineMs: 5000 });
  const km = sent.find((m) => m.body.subject === "Your Agent402 credits key" && m.body.to[0].email_address.address === "fbmail@x.com")?.body || {};
  // The connector on: the same email first tells a Claude user no key is needed.
  {
    const { claudeNoKeyNote } = await import("../src/credits.js");
    const { creditsConnectorOn } = await import("../src/credits-sales.js");
    const oauthWas = process.env.MCP_OAUTH;
    const offWas = creditsConnectorOn();
    process.env.MCP_OAUTH = "on";
    try {
      paid("cs_clmail", "credits-5", "pi_clmail", "clmail@x.com");
      await cr.claim("cs_clmail");
      const mine = (m) => m.body.subject === "Your Agent402 credits key" && m.body.to[0].email_address.address === "clmail@x.com";
      await waitUntil(() => sent.some(mine), { deadlineMs: 5000 });
      const on = sent.find(mine)?.body || {};
      const text = String(on.textbody || ""), html = String(on.htmlbody || "");
      const line = claudeNoKeyNote("https://agent402.tools");
      ok(creditsConnectorOn() && text.includes(line) && text.indexOf(line) < text.indexOf("Your key (keep") && html.includes('<a href="https://agent402.tools/start#phone">') && html.indexOf("You do not need this key") < html.indexOf("Keep the key secret"), "connector on: the purchase email tells a Claude user, above the key, that no key is needed");
    } finally { if (oauthWas === undefined) delete process.env.MCP_OAUTH; else process.env.MCP_OAUTH = oauthWas; }
    ok(!offWas && !/You do not need this key/.test(`${km.textbody}${km.htmlbody}`), "connector off: the purchase email does not name it");
  }
  const href = (String(km.htmlbody || "").match(/href="(mailto:[^"]*)"/) || [])[1] || "";
  ok(F.status === "minted" && href === `mailto:help@agent402.tools?subject=${encodeURIComponent(`Credits feedback, key ${F.keyId}`)}`, `the key email links feedback with the key id in the subject (${href})`);
  ok(!href.includes(F.key) && !href.includes("a402_") && !href.includes(hashKey(F.key)), "the key email's mailto never carries the key or its hash");
  ok(String(km.textbody || "").includes(`Questions or feedback? Write to help@agent402.tools with the subject "Credits feedback, key ${F.keyId}".`), "the plain-text key email names the address and the subject");
  ok(String(km.textbody || "").includes("Check your balance any time at https://agent402.tools/credits/account\nQuestions or feedback?") && /<strong>Check your balance any time at <a href="https:\/\/agent402\.tools\/credits\/account">https:\/\/agent402\.tools\/credits\/account<\/a><\/strong><\/p><p[^>]*>Questions or feedback\?/.test(String(km.htmlbody || "")), "the key email says where to check the balance any time, beside the feedback line");
  ok((String(km.textbody || "").match(/\/credits\/account\b/g) || []).length === 1 && String(km.textbody || "").includes("Your balance, its history, top-ups and a new key if you lose this one: sign in with this email.\nCheck your balance any time at https://agent402.tools/credits/account"), "the plain-text key email names the balance page once");
}
ok(!/—/.test(JSON.stringify(sent)) && !/—/.test(buildLowBalanceEmail({ balanceUsd: 1, keyId: "x", accountUrl: "u", unsubscribeUrl: "v" }).text), "no em dash in our emails");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
