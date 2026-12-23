// A credits purchase paid in USDC (the Stripe account's stablecoin method):
//
//   1. Its refund is never sent by the server itself. Stripe returns one as
//      stablecoins to the wallet that paid, so the holder's request and a
//      refused purchase both record it as owed, and it goes out only inside a
//      request the operator makes to approve it (the two operator routes, the
//      wind-down pass, an approved fraud review), after the same wallet
//      screen. A card payment is refunded exactly as before (the controls).
//   2. The method is not offered where the visitor's network location, or the
//      billing location on the balance being topped up, is New York; the card
//      stays, and an unknown location changes nothing.
//   3. /terms says a USDC purchase is refunded in USDC to the paying wallet,
//      once we approve it.
// Offline: file backend, stubbed Stripe, the sanctions list from the fixture.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { costsOrStandIn } from "./lib/stand-in-costs.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests other rules
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "credits-usdc-refunds-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, { CREDITS_SALES: "on", SALES_LEDGER_DB: join(TMP, "sales.db"), EMAIL_STATUS_FILE: join(TMP, "mail.json"), SANCTIONS_PAYOUT_FILE: join(TMP, "payout.json"), SANCTIONS_SCREEN_FILE: join(TMP, "screen.json"), AGENT402_DATA_DIR: join(TMP, "data") });
for (const k of ["CREDITS_PROMO_CODES", "CREDITS_CRYPTO", "CREDITS_PERSONAL_US", "CREDITS_EFW_AUTO_REFUND", "RESEND_API_KEY", "ZEPTOMAIL_TOKEN"]) delete process.env[k];
costsOrStandIn("test-credits-usdc-refunds");

const { createCredits, CREDIT_PACKS, hashKey, chargeIsStablecoin, partAwaitsApproval } = await import("../src/credits.js");
const { keyRefundAnswer, refundAwaitingApprovalSentence, USDC_REFUND_SENTENCE } = await import("../src/credits-sales.js");
const { CRYPTO_WITHHELD_REGIONS, cryptoWithheldRegion, cryptoWithheldFor, cryptoWithheldForRequest } = await import("../src/credits-crypto-region.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b, m) => { let e = null; try { assert.deepEqual(a, b); } catch { e = JSON.stringify(a); } ok(e === null, e === null ? m : `${m} (got ${String(e).slice(0, 300)})`); };
const B = "https://agent402.tools", PACK = "credits-20", CENTS = CREDIT_PACKS[PACK].cents, SMALL = "credits-5", SMALL_CENTS = CREDIT_PACKS[SMALL].cents;

// ---- Stripe, stubbed -------------------------------------------------------------
const creates = [], refunds = [], sessions = {}, charges = {};
let refundFails = false;
const usdc = (addr) => ({ type: "crypto", crypto: { buyer_address: addr, network: "base", token_currency: "usdc" } });
const card = (id) => ({ type: "card", card: { fingerprint: `fp_${id}`, country: "US" } });
const session = (id, { pack = PACK, charge = null, email = `${id}@x.com`, meta = {}, billing = { state: "NC", postal_code: "27601" } } = {}) => {
  const pi = `pi_${id}`, total = CREDIT_PACKS[pack].cents;
  charges[pi] = { amount: total, amount_refunded: 0, payment_method_details: charge || card(id) };
  sessions[id] = { id, mode: "payment", payment_status: "paid", amount_total: total, payment_intent: pi, customer: `cus_${id}`, customer_details: { email, address: { country: "US", ...billing } }, custom_fields: [{ key: "use", dropdown: { value: "business" } }, { key: "terms", dropdown: { value: "agreed" } }], metadata: { credits_pack: pack, terms: "t", ...meta } };
  return id;
};
const stripe = {
  checkout: { sessions: { create: async (a) => { creates.push(a); return { id: "cs_new", url: "https://checkout.stripe.com/c/x" }; }, retrieve: async (id) => { if (!sessions[id]) throw new Error("no such session"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: charges[pi] ? { ...charges[pi] } : null }) },
  refunds: {
    create: async (a) => { if (refundFails) throw new Error("this payment cannot be refunded right now"); const c = charges[a.payment_intent]; const amount = a.amount ?? (c.amount - c.amount_refunded); refunds.push({ ...a, amount }); c.amount_refunded += amount; return { id: `re_${refunds.length}`, status: "succeeded", amount }; },
    list: async () => ({ data: [] }),
    retrieve: async (id) => ({ id, status: "succeeded" }),
  },
};
const sanctionsEvents = [], logs = [];
const cr = createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: (l) => logs.push(String(l)), onLoad: () => {}, onDebit: () => {}, recordSanctions: async (ev) => { sanctionsEvents.push(ev); return { id: sanctionsEvents.length, ...ev }; } });
const sentTo = (pi) => refunds.filter((r) => r.payment_intent === pi);
const recOf = async (keyId) => JSON.parse(readFileSync(join(TMP, "credits", `k_${(await keyHashOf(keyId))}.json`), "utf8"));
const hashes = new Map();
const keyHashOf = async (keyId) => hashes.get(keyId);
const buy = async (id, opts) => { const c = await cr.claim(session(id, opts)); if (c.key) hashes.set(c.keyId, hashKey(c.key)); return c; };

// The sanctions list fixture: a refund is sent only once its wallet screens clear.
const S = await import("../src/sanctions-screen.js");
const K = await import("../src/tools/sanctions-kit.js");
const { waitUntil } = await import("./lib/wait-until.js");
const loadSdnList = async () => {
  const body = readFileSync(new URL("./fixtures/ofac-sdn-sample.xml", import.meta.url), "utf8");
  const loaded = await S.refreshSanctionsScreen({ fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "application/xml" } }), log: () => {} });
  return loaded.ok === true && await waitUntil(() => K.sanctionsStatus().payoutScreen.loaded);
};
const dropSdnList = () => { S.__resetSanctionsScreenForTests(); K.__resetSanctionsForTests(); };
const LISTED = "0xBAD0000000000000000000000000000000000001";
const wallet = (n) => `0x${String(n).padStart(40, "0")}`;
ok(await loadSdnList(), "the sanctions list fixture loads");

// ---- which charges the rule reads --------------------------------------------------
ok(chargeIsStablecoin(usdc(wallet(1))) && chargeIsStablecoin({ type: "crypto" }) && !chargeIsStablecoin(card("x")) && !chargeIsStablecoin({ type: "link" }) && !chargeIsStablecoin(null) && !chargeIsStablecoin(undefined), "a stablecoin charge is one whose payment method type is crypto; a card, Link and nothing are not");
ok(partAwaitsApproval({ approval: "owed", state: "pending" }) && partAwaitsApproval({ approval: "owed", state: "failed" }) && !partAwaitsApproval({ approval: "owed", state: "done" }) && !partAwaitsApproval({ approval: "owed", state: "pending", refundId: "re_1" }) && !partAwaitsApproval({ approval: "approved", state: "pending" }) && !partAwaitsApproval({ state: "pending" }), "a part awaits approval while it is marked owed, not done and not at Stripe");

// ---- (1a) the holder's request ------------------------------------------------------
// Control first: a card purchase is refunded inside the holder's own request.
{
  const c = await buy("cs_card1");
  const r = await cr.requestRefund(c.key);
  ok(r.status === "refunded" && r.refundedUsd === CENTS / 100 && sentTo("pi_cs_card1").length === 1 && !("awaitingApproval" in r), `control: a card purchase's unspent balance is refunded at once on the holder's request (${r.status})`);
  ok(!(await cr.refundRequestsOwed()).includes(c.keyId) && (await cr.refundApprovalsOwed()).length === 0 && (await cr.refundsOwedWord(0)) === "ok", "control: nothing is owed after it");
  ok((await cr.approveRefundRequest(c.keyId)).status === "not_listed" && sentTo("pi_cs_card1").length === 1, "control: a finished request has nothing to approve, and nothing more is sent");
}
// A USDC purchase: the request is recorded, the balance leaves the key, and nothing is sent.
const u1 = await buy("cs_usdc1", { charge: usdc(wallet(11)) });
{
  ok(u1.status === "minted", `a USDC purchase issues its key (${u1.status})`);
  const r = await cr.requestRefund(u1.key);
  ok(r.status === "pending" && r.awaitingApproval === true && r.refundUsd === CENTS / 100 && r.awaitingUsd === CENTS / 100 && refunds.every((x) => x.payment_intent !== "pi_cs_usdc1"), `the holder's request for a USDC purchase sends nothing: it answers pending, awaiting approval (${JSON.stringify(r)})`);
  const rec = await recOf(u1.keyId);
  ok(rec.balanceMicro === 0 && rec.disabled === true && rec.refundRequest?.state === "pending" && rec.refundRequest.parts.length === 1 && rec.refundRequest.parts[0].approval === "owed" && Number.isFinite(rec.refundRequest.parts[0].approvalSince) && !rec.refundRequest.parts[0].refundId, "the balance left the key, the key is disabled, and the part is marked as waiting for approval");
  ok(!JSON.stringify(rec).toLowerCase().includes(wallet(11).slice(2)), "the paying address is not kept on the key");
  ok((await cr.refundRequestsOwed()).includes(u1.keyId) && (await cr.refundsOwedWord(0)) === "owed", "it is owed at once (no grace): the owed list names the key and the status word reads owed");
  const owed = await cr.refundApprovalsOwed();
  ok(owed.length === 1 && owed[0].keyId === u1.keyId && owed[0].usd === CENTS / 100 && /^\d{4}-\d{2}-\d{2}T/.test(owed[0].since) && Object.keys(owed[0]).sort().join() === "keyId,since,usd", `the approvals list names the key, the amount and since when, and nothing else (${JSON.stringify(owed)})`);
  ok(logs.some((l) => /refund of pi_cs_usdc1 OWED: the payment was made in stablecoins/.test(l) && /refund-approve/.test(l)), "the log says it waits for the operator's approval and names the route");
  // The holder asking again, any number of times, never sends it.
  for (let i = 0; i < 3; i++) {
    const again = await cr.requestRefund(u1.key);
    ok(again.status === "pending" && again.awaitingApproval === true && sentTo("pi_cs_usdc1").length === 0, `asked again (${i + 1}), still nothing is sent`);
  }
  ok(logs.filter((l) => /refund of pi_cs_usdc1 OWED/.test(l)).length === 1, "the hold is logged once, not on every repeat");
  // What the holder reads.
  const said = keyRefundAnswer(r);
  ok(said.http === 202 && said.body.message === refundAwaitingApprovalSentence(r) && /refunded in USDC to the wallet that paid, once we approve it/.test(said.body.message) && /\$20\.00 is waiting for that approval/.test(said.body.message) && !/by hand|retry/.test(said.body.message), `the key route's answer says it is refunded in USDC to the paying wallet once approved (${said.body.message})`);
  const plain = keyRefundAnswer({ status: "pending", keyId: "k", refundUsd: 20 });
  ok(plain.http === 202 && /has not gone through yet\. Send this request again to retry/.test(plain.body.message), "control: a pending card refund keeps its own words");
  const page = readFileSync(new URL("../src/credits-account.js", import.meta.url), "utf8");
  ok(/pending: \(r\) => \(r\.awaitingApproval === true \? refundAwaitingApprovalSentence\(r\) : /.test(page), "the balance page's answer reads the same sentence");
  // The operator approves: the wallet is screened and the refund goes out.
  const ap = await cr.approveRefundRequest(u1.keyId);
  ok(ap.status === "refunded" && ap.refundedUsd === CENTS / 100 && sentTo("pi_cs_usdc1").length === 1 && sentTo("pi_cs_usdc1")[0].amount === CENTS && sentTo("pi_cs_usdc1")[0].metadata.credits_refund_request === u1.keyId, `approved by the operator, the refund is sent once, for the whole unspent balance (${ap.status})`);
  const after = await recOf(u1.keyId);
  ok(after.refundRequest.state === "done" && after.refundRequest.parts[0].approval === "approved" && Number.isFinite(after.refundRequest.parts[0].approvedAt), "the part records that it went out under an approval");
  ok(!(await cr.refundRequestsOwed()).includes(u1.keyId) && (await cr.refundApprovalsOwed()).length === 0 && (await cr.refundsOwedWord(0)) === "ok", "nothing is owed after the approval");
  ok((await cr.approveRefundRequest(u1.keyId)).status === "not_listed" && (await cr.requestRefund(u1.key)).status === "refunded" && sentTo("pi_cs_usdc1").length === 1, "a second approval, and the holder asking again, send nothing more");
}
// A balance loaded by a card purchase and a USDC top-up: the card part goes
// out on the holder's request, the USDC part waits.
{
  const c = await buy("cs_mix1", { email: "mix@x.com" });
  const top = await cr.claim(session("cs_mix1t", { pack: SMALL, charge: usdc(wallet(12)), email: "mix@x.com", meta: { credits_topup: c.keyId, credits_account: "mix@x.com" } }));
  ok(top.status === "topped_up" && top.balanceUsd === (CENTS + SMALL_CENTS) / 100, `a card purchase topped up in USDC holds both (${top.status}, ${top.balanceUsd})`);
  const r = await cr.requestRefund(c.key);
  ok(r.status === "pending" && r.awaitingApproval === true && r.refundUsd === (CENTS + SMALL_CENTS) / 100 && r.awaitingUsd === SMALL_CENTS / 100, `the holder's request answers pending, with only the USDC share awaiting approval (${JSON.stringify(r)})`);
  ok(sentTo("pi_cs_mix1").length === 1 && sentTo("pi_cs_mix1")[0].amount === CENTS && sentTo("pi_cs_mix1t").length === 0, "the card payment's share was refunded at once; the USDC payment's share was not sent");
  same((await cr.refundApprovalsOwed()).map((x) => [x.keyId, x.usd]), [[c.keyId, SMALL_CENTS / 100]], "the approvals list holds the USDC share alone");
  const ap = await cr.approveRefundRequest(c.keyId);
  ok(ap.status === "refunded" && ap.refundedUsd === (CENTS + SMALL_CENTS) / 100 && sentTo("pi_cs_mix1t").length === 1 && sentTo("pi_cs_mix1t")[0].amount === SMALL_CENTS && sentTo("pi_cs_mix1").length === 1, `approved, the USDC share is sent and the card share is not sent twice (${ap.status})`);
}
// The approval screens the wallet again: listed since the purchase, it is held as blocked property.
{
  const c = await buy("cs_usdc2", { charge: usdc(wallet(13)) });
  const r = await cr.requestRefund(c.key);
  ok(r.awaitingApproval === true, "a second USDC request waits for approval");
  charges.pi_cs_usdc2.payment_method_details = usdc(LISTED);
  const e0 = sanctionsEvents.length;
  const ap = await cr.approveRefundRequest(c.keyId);
  ok(ap.status === "blocked" && ap.heldUsd === CENTS / 100 && sentTo("pi_cs_usdc2").length === 0 && sanctionsEvents.length === e0 + 1 && sanctionsEvents.at(-1).kind === "blocked-refund" && sanctionsEvents.at(-1).address === LISTED.toLowerCase(), `approved for a wallet listed since the purchase: nothing is sent, held as blocked property, one sanctions event (${ap.status})`);
  ok(!(await cr.refundRequestsOwed()).includes(c.keyId) && (await cr.refundApprovalsOwed()).length === 0, "a held refund is not owed and awaits no approval");
}
// The approval never sends unscreened: with no list held, nothing goes out and it stays owed.
{
  const c = await buy("cs_usdc3", { charge: usdc(wallet(14)) });
  ok((await cr.requestRefund(c.key)).awaitingApproval === true, "a third USDC request waits for approval");
  dropSdnList();
  const ap = await cr.approveRefundRequest(c.keyId);
  ok(ap.status === "pending" && sentTo("pi_cs_usdc3").length === 0 && (await cr.refundRequestsOwed()).includes(c.keyId), `approved while the sanctions list is not loaded: nothing is sent and it stays owed (${ap.status})`);
  // With no list held a holder's request cannot be screened either: it waits, unsent.
  const d = await buy("cs_usdc4", { charge: usdc(wallet(15)) });
  const dr = await cr.requestRefund(d.key);
  ok(dr.status === "pending" && sentTo("pi_cs_usdc4").length === 0, `a holder's request with no list held sends nothing (${dr.status})`);
  ok(await loadSdnList(), "the sanctions list fixture loads again");
  const ap2 = await cr.approveRefundRequest(c.keyId);
  ok(ap2.status === "refunded" && sentTo("pi_cs_usdc3").length === 1, `approved again with the list loaded, it is sent (${ap2.status})`);
  // An approval is also how a request that never reached the hold is sent.
  const ap3 = await cr.approveRefundRequest(d.keyId);
  ok(ap3.status === "refunded" && sentTo("pi_cs_usdc4").length === 1, `an unfinished USDC request is sent by an approval with the list loaded (${ap3.status})`);
}
// A send Stripe refuses under an approval is owed, and the next send needs an approval again.
{
  const c = await buy("cs_usdc5", { charge: usdc(wallet(16)) });
  ok((await cr.requestRefund(c.key)).awaitingApproval === true, "a fifth USDC request waits for approval");
  refundFails = true;
  const ap = await cr.approveRefundRequest(c.keyId);
  refundFails = false;
  ok(ap.status === "pending" && ap.awaitingApproval !== true && sentTo("pi_cs_usdc5").length === 0 && (await cr.refundRequestsOwed()).includes(c.keyId), `an approved send Stripe refuses answers pending and is owed (${ap.status})`);
  const again = await cr.requestRefund(c.key);
  ok(again.status === "pending" && again.awaitingApproval === true && sentTo("pi_cs_usdc5").length === 0, "the holder asking again after it does not send it: it waits for approval again");
  const ap2 = await cr.approveRefundRequest(c.keyId);
  ok(ap2.status === "refunded" && sentTo("pi_cs_usdc5").length === 1, `approved again, it is sent (${ap2.status})`);
}
ok((await cr.approveRefundRequest("0123456789ab")).status === "not_listed" && (await cr.approveRefundRequest("")).status === "not_listed", "an approval for a key that holds no unfinished request answers not_listed");

// ---- (1b) the operator's own passes: the wind-down and an approved fraud review -------
{
  const c = await buy("cs_wd1", { charge: usdc(wallet(21)) });
  const wd = await cr.windDownRefund(c.keyId);
  ok(wd.status === "refunded" && sentTo("pi_cs_wd1").length === 1 && sentTo("pi_cs_wd1")[0].metadata.credits_winddown === "1", `the wind-down pass, run by the operator, sends a USDC refund (${wd.status})`);
  // A holder's request that waits is sent by the pass too.
  const d = await buy("cs_wd2", { charge: usdc(wallet(22)) });
  ok((await cr.requestRefund(d.key)).awaitingApproval === true && sentTo("pi_cs_wd2").length === 0, "a holder's USDC request waits");
  const wd2 = await cr.windDownRefund(d.keyId);
  ok(wd2.status === "refunded" && sentTo("pi_cs_wd2").length === 1, `...and the wind-down pass sends it (${wd2.status})`);
}
{
  // A fraud warning on a USDC payment with automatic refunds on: nothing is
  // sent without review, the day total is given back, and the review stays owed.
  const c = await buy("cs_fw1", { pack: SMALL, charge: usdc(wallet(23)) });
  const fw = await cr.fraudWarning("pi_cs_fw1");
  ok(fw.owed === true && fw.auto !== true && sentTo("pi_cs_fw1").length === 0, `a fraud warning on a USDC payment sends nothing automatically; the refund is owed for approval (${JSON.stringify(fw)})`);
  ok((await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "owed" && (await cr.refundRequestsOwed()).includes(c.keyId), "the fraud review stays owed and the key is on the owed list");
  const ap = await cr.approveFraudRefund(c.keyId);
  ok(ap.status === "refunded" && sentTo("pi_cs_fw1").length === 1 && (await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "approved", `the operator's fraud-refund approval sends it and closes the review (${ap.status})`);
  // Control: the same warning on a card payment is refunded automatically, as before.
  const k = await buy("cs_fw2", { pack: SMALL });
  const fwc = await cr.fraudWarning("pi_cs_fw2");
  ok(fwc.auto === true && fwc.status === "refunded" && sentTo("pi_cs_fw2").length === 1 && (await cr.fraudReviews()).find((x) => x.keyId === k.keyId)?.state === "sent-on-warning", `control: a fraud warning on a card payment is still refunded automatically (${JSON.stringify(fwc)})`);
  // The general approval route's function closes a fraud review too.
  const m = await buy("cs_fw3", { pack: SMALL, charge: usdc(wallet(24)) });
  await cr.fraudWarning("pi_cs_fw3");
  const apm = await cr.approveRefundRequest(m.keyId);
  ok(apm.status === "refunded" && sentTo("pi_cs_fw3").length === 1 && (await cr.fraudReviews()).find((x) => x.keyId === m.keyId)?.state === "approved", `approving the waiting request of a key under a fraud review closes the review as well (${apm.status})`);
}

// ---- (1c) a refused purchase ----------------------------------------------------------
const refuse = (id) => cr._internals.refuseAndRefund(id, `pi_${id}`, "refused-review", "fraud_warning");
{
  // Control: a refused card purchase is refunded inside the claim, as before.
  session("cs_rc1");
  const c = await refuse("cs_rc1");
  ok(c.status === "not_completed" && c.refunded === true && sentTo("pi_cs_rc1").length === 1 && !(await cr.refusalsToRefund()).includes("cs_rc1"), `control: a refused card purchase is refunded at once (${c.status})`);
  ok((await cr.approveRefusalRefund("cs_rc1")).status === "not_listed", "control: it is not on the list an approval reads");
  // A refused USDC purchase: nothing is sent; it is owed, awaiting approval.
  session("cs_ru1", { charge: usdc(wallet(31)) });
  const u = await refuse("cs_ru1");
  ok(u.status === "not_completed" && u.refunded === false && sentTo("pi_cs_ru1").length === 0, `a refused USDC purchase is not refunded by the server (${u.status}, refunded ${u.refunded})`);
  ok((await cr.refusalsToRefund()).includes("cs_ru1") && (await cr.refusalsAwaitingApproval()).includes("cs_ru1") && (await cr.refundsOwedWord(0)) === "owed", "it is owed at once and listed as awaiting approval");
  ok(/:approval$/.test(readFileSync(join(TMP, "credits", "_sessions.json"), "utf8").match(/"cs_ru1":"([^"]*)"/)?.[1] || ""), "its session is recorded with the outcome approval");
  ok(logs.some((l) => /refund OWED for session cs_ru1: the payment was made in stablecoins/.test(l) && /refusal-refund/.test(l)), "the log says it waits for the operator's approval and names the route");
  const again = await cr.claim("cs_ru1");
  ok(again.status === "not_completed" && again.refunded === false && sentTo("pi_cs_ru1").length === 0, "a second claim of the session answers the same and sends nothing");
  const ap = await cr.approveRefusalRefund("cs_ru1");
  ok(ap.status === "refunded" && ap.refundedUsd === CENTS / 100 && sentTo("pi_cs_ru1").length === 1 && sentTo("pi_cs_ru1")[0].metadata.credits_refused === "approved", `approved by the operator, it is refunded in full (${JSON.stringify(ap)})`);
  ok(!(await cr.refusalsToRefund()).includes("cs_ru1") && !(await cr.refusalsAwaitingApproval()).includes("cs_ru1") && (await cr.approveRefusalRefund("cs_ru1")).status === "not_listed" && sentTo("pi_cs_ru1").length === 1 && (await cr.claim("cs_ru1")).refunded === true, "it leaves both lists, a second approval sends nothing, and the buyer's answer now says refunded");
}
{
  // The approval screens again: a wallet listed since the refusal is held.
  session("cs_ru2", { charge: usdc(wallet(32)) });
  await refuse("cs_ru2");
  charges.pi_cs_ru2.payment_method_details = usdc(LISTED);
  const e0 = sanctionsEvents.length;
  const ap = await cr.approveRefusalRefund("cs_ru2");
  ok(ap.status === "blocked" && sentTo("pi_cs_ru2").length === 0 && sanctionsEvents.length === e0 + 1 && sanctionsEvents.at(-1).kind === "blocked-payment" && sanctionsEvents.at(-1).paymentRef === "cs_ru2" && sanctionsEvents.at(-1).address === LISTED.toLowerCase(), `approved for a wallet listed since: nothing sent, held as blocked property, one sanctions event (${ap.status})`);
  ok(!(await cr.refusalsToRefund()).includes("cs_ru2"), "a held refusal is not owed");
  // Unscreenable (no list held): nothing sent, it stays owed and awaiting approval.
  session("cs_ru3", { charge: usdc(wallet(33)) });
  await refuse("cs_ru3");
  dropSdnList();
  const un = await cr.approveRefusalRefund("cs_ru3");
  ok(un.status === "unscreened" && sentTo("pi_cs_ru3").length === 0 && (await cr.refusalsAwaitingApproval()).includes("cs_ru3"), `approved while the list is not loaded: nothing sent, it stays owed (${un.status})`);
  ok(await loadSdnList(), "the sanctions list fixture loads once more");
  // Stripe refuses the send: owed as failed, and an approval can be made again.
  refundFails = true;
  const f = await cr.approveRefusalRefund("cs_ru3");
  refundFails = false;
  ok(f.status === "failed" && sentTo("pi_cs_ru3").length === 0 && (await cr.refusalsToRefund()).includes("cs_ru3") && !(await cr.refusalsAwaitingApproval()).includes("cs_ru3"), `a send Stripe refuses is owed as failed (${f.status})`);
  const g = await cr.approveRefusalRefund("cs_ru3");
  ok(g.status === "refunded" && sentTo("pi_cs_ru3").length === 1, `approved again, it is sent (${g.status})`);
  // Already refunded in full by hand in Stripe: marked, never sent again.
  session("cs_ru4", { charge: usdc(wallet(34)) });
  await refuse("cs_ru4");
  charges.pi_cs_ru4.amount_refunded = CENTS;
  const h = await cr.approveRefusalRefund("cs_ru4");
  ok(h.status === "refunded" && h.alreadyRefunded === true && sentTo("pi_cs_ru4").length === 0 && !(await cr.refusalsToRefund()).includes("cs_ru4"), `a payment that already shows a full refund is marked and not sent again (${JSON.stringify(h)})`);
  // A card refusal whose refund failed stays a by-hand refund: the approval route does not send it.
  session("cs_rc2");
  refundFails = true;
  const cf = await refuse("cs_rc2");
  refundFails = false;
  const cfa = await cr.approveRefusalRefund("cs_rc2");
  ok(cf.refunded === false && (await cr.refusalsToRefund()).includes("cs_rc2") && !(await cr.refusalsAwaitingApproval()).includes("cs_rc2") && cfa.status === "not_stablecoin" && sentTo("pi_cs_rc2").length === 0, `control: a card refusal whose refund failed is owed by hand as before; the approval answers not_stablecoin and sends nothing (${cfa.status})`);
  await cr.markRefusalRefunded("cs_rc2");
  ok((await cr.approveRefusalRefund("not-a-session")).status === "invalid" && (await cr.approveRefusalRefund("cs_never")).status === "not_listed", "a malformed id answers invalid, an unknown session not_listed");
  // Two approvals of one session at once: one sends, the other is refused.
  session("cs_ru5", { charge: usdc(wallet(35)) });
  await refuse("cs_ru5");
  const both = await Promise.all([cr.approveRefusalRefund("cs_ru5"), cr.approveRefusalRefund("cs_ru5")]);
  ok(both.map((x) => x.status).sort().join() === "in_progress,refunded" && sentTo("pi_cs_ru5").length === 1, `two approvals at once send one refund (${both.map((x) => x.status).join()})`);
}
ok((await cr.refundsOwedWord(0)) === "ok", "with every approval made, nothing is owed");

// ---- (1d) the operator routes ----------------------------------------------------------
{
  const express = (await import("express")).default;
  const { registerOperatorCredits } = await import("../src/server/operator-credits.js");
  const app = express();
  let authed = true;
  registerOperatorCredits(app, { _credits: cr, operatorAuthed: (req) => authed && req.headers["x-operator-token"] === "t", operatorNotFound: (_req, res) => res.status(404).send("Not found") });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, { token = "t", method = "POST" } = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { "x-operator-token": token } : {}) }, ...(method === "POST" ? { body: JSON.stringify(body || {}) } : {}) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, cache: r.headers.get("cache-control") };
  };
  const k = await buy("cs_op1", { charge: usdc(wallet(41)) });
  await cr.requestRefund(k.key);
  session("cs_op2", { charge: usdc(wallet(42)) });
  await refuse("cs_op2");
  // Without the operator credential both routes are not found, and nothing moves.
  for (const [path, body] of [["/__operator/credits/refund-approve", { keyId: k.keyId, live: true }], ["/__operator/credits/refusal-refund", { session: "cs_op2", live: true }]]) {
    const anon = await call(path, body, { token: null }), wrong = await call(path, body, { token: "nope" });
    ok(anon.status === 404 && wrong.status === 404 && anon.json === null, `${path}: without the operator credential it answers 404, like a route that is absent`);
  }
  ok(sentTo("pi_cs_op1").length === 0 && sentTo("pi_cs_op2").length === 0, "the unauthenticated calls sent nothing");
  const view = await call("/__operator/credits.json", null, { method: "GET" });
  ok(view.status === 200 && view.json.refundApprovalsOwed.some((x) => x.keyId === k.keyId && x.usd === CENTS / 100) && view.json.refusalsAwaitingApproval.includes("cs_op2") && view.json.refundRequestsOwed.includes(k.keyId) && view.json.refusalsToRefund.includes("cs_op2"), "the operator's credits view lists the requested refund and the refused purchase that await approval");
  ok(!JSON.stringify(view.json).toLowerCase().includes(wallet(41).slice(2)) && !JSON.stringify(view.json).toLowerCase().includes(wallet(42).slice(2)), "the view names no paying address");
  // A dry call says what waits and sends nothing.
  const dry = await call("/__operator/credits/refund-approve", { keyId: k.keyId });
  ok(dry.status === 200 && dry.json.live === false && dry.json.awaitingApproval === true && dry.json.awaitingUsd === CENTS / 100 && sentTo("pi_cs_op1").length === 0 && /no-store/.test(dry.cache), `refund-approve without live answers what waits and sends nothing (${dry.text.slice(0, 120)})`);
  const dry2 = await call("/__operator/credits/refusal-refund", { session: "cs_op2" });
  ok(dry2.status === 200 && dry2.json.live === false && dry2.json.awaitingApproval === true && sentTo("pi_cs_op2").length === 0 && /no-store/.test(dry2.cache), `refusal-refund without live answers what waits and sends nothing (${dry2.text.slice(0, 120)})`);
  for (const live of ["true", 1, "yes", null]) {
    await call("/__operator/credits/refund-approve", { keyId: k.keyId, live });
    await call("/__operator/credits/refusal-refund", { session: "cs_op2", live });
  }
  ok(sentTo("pi_cs_op1").length === 0 && sentTo("pi_cs_op2").length === 0, "only live: true (the boolean) sends");
  ok((await call("/__operator/credits/refund-approve", { keyId: "nope", live: true })).status === 400 && (await call("/__operator/credits/refund-approve", { keyId: "0123456789ab", live: true })).status === 404 && (await call("/__operator/credits/refund-approve", { keyId: "0123456789ab" })).status === 404, "refund-approve: a malformed key id is 400, a key with nothing waiting 404");
  ok((await call("/__operator/credits/refusal-refund", { session: "nope", live: true })).status === 400 && (await call("/__operator/credits/refusal-refund", { session: "cs_absent", live: true })).status === 404, "refusal-refund: a malformed session id is 400, a session not awaiting a refund 404");
  const live = await call("/__operator/credits/refund-approve", { keyId: k.keyId, live: true });
  ok(live.status === 200 && live.json.ok === true && live.json.live === true && live.json.status === "refunded" && sentTo("pi_cs_op1").length === 1, `refund-approve with live: true sends the refund (${live.text.slice(0, 120)})`);
  const live2 = await call("/__operator/credits/refusal-refund", { session: "cs_op2", live: true });
  ok(live2.status === 200 && live2.json.ok === true && live2.json.status === "refunded" && sentTo("pi_cs_op2").length === 1, `refusal-refund with live: true sends the refund (${live2.text.slice(0, 120)})`);
  ok((await call("/__operator/credits/refund-approve", { keyId: k.keyId, live: true })).status === 404 && (await call("/__operator/credits/refusal-refund", { session: "cs_op2", live: true })).status === 404 && sentTo("pi_cs_op1").length === 1 && sentTo("pi_cs_op2").length === 1, "repeating either approval finds nothing waiting and sends nothing more");
  // A card refusal on the owed list: the route says to refund it in Stripe and mark it.
  session("cs_op3");
  refundFails = true; await refuse("cs_op3"); refundFails = false;
  const cardOwed = await call("/__operator/credits/refusal-refund", { session: "cs_op3", live: true });
  ok(cardOwed.status === 409 && cardOwed.json.ok === false && cardOwed.json.status === "not_stablecoin" && /refusal-refunded/.test(cardOwed.json.note) && sentTo("pi_cs_op3").length === 0, `refusal-refund answers 409 for a card payment and sends nothing (${cardOwed.text.slice(0, 140)})`);
  await cr.markRefusalRefunded("cs_op3");
  // A listed wallet at the approval: 200, held, nothing sent.
  session("cs_op4", { charge: usdc(wallet(43)) });
  await refuse("cs_op4");
  charges.pi_cs_op4.payment_method_details = usdc(LISTED);
  const heldR = await call("/__operator/credits/refusal-refund", { session: "cs_op4", live: true });
  ok(heldR.status === 200 && heldR.json.ok === false && heldR.json.status === "blocked" && /blocked property/.test(heldR.json.note) && sentTo("pi_cs_op4").length === 0, `refusal-refund for a listed wallet holds it and sends nothing (${heldR.text.slice(0, 140)})`);
  authed = false;
  ok((await call("/__operator/credits/refund-approve", { keyId: k.keyId, live: true })).status === 404, "control: the routes read the operator check on every call");
  await new Promise((r) => server.close(r));
  // The routes are registered on the app itself, inside the module the server inlines.
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  for (const path of ["/__operator/credits/refund-approve", "/__operator/credits/refusal-refund"]) {
    const at = src.indexOf(`app.post("${path}"`);
    ok(at > 0 && src.slice(at, at + 260).includes("if (!operatorAuthed(req)) return operatorNotFound(req, res);") && src.indexOf("if (!operatorAuthed(req)) return operatorNotFound(req, res);", at) < src.indexOf("req.body", at), `${path} is registered on the app and checks the operator credential before it reads the body`);
  }
}

// The alert the owner reads when the status word is owed names the approval
// lists and both routes.
{
  const probe = readFileSync(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
  const body = probe.slice(probe.indexOf('title: "Scheduled check needs review: credits-refund"'));
  const text = body.slice(0, body.indexOf("Auto-closes when nothing is owed."));
  ok(text.length > 0 && ["refundApprovalsOwed", "refusalsAwaitingApproval", 'POST /__operator/credits/refund-approve {"keyId":"...","live":true}', 'POST /__operator/credits/refusal-refund {"session":"cs_...","live":true}'].every((w) => text.includes(w)), "the owed-refund alert names the two approval lists and the two routes");
}

// ---- (1e) no other code path sends a credits refund --------------------------------------
{
  const src = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  const sends = [...src.matchAll(/stripe\.refunds\.create\(/g)].map((m) => m.index);
  ok(sends.length === 3, `src/credits.js sends a Stripe refund at three places: the refused purchase, the holder's request, and the approved refusal (${sends.length})`);
  const fnAt = (name) => src.indexOf(`async function ${name}(`);
  const inFn = (i) => ["refuseAndRefund", "approveRefusalRefund", "requestRefundOf"].filter((n) => fnAt(n) >= 0 && fnAt(n) < i).sort((a, b) => fnAt(b) - fnAt(a))[0];
  same(sends.map(inFn).sort(), ["approveRefusalRefund", "refuseAndRefund", "requestRefundOf"], "one send in each of those three functions");
  const claimSend = src.slice(src.lastIndexOf("\n", sends.find((i) => inFn(i) === "refuseAndRefund")), sends.find((i) => inFn(i) === "refuseAndRefund"));
  ok(/const awaitsApproval = !screen\?\.unread && verdict === "clear" && screen\?\.stablecoin === true;\n    if \(awaitsApproval\) log\(/.test(src) && /^\s*else try \{ if \(paymentIntent\) \{ await $/.test(claimSend), "the refused purchase's send is the last branch, after the stablecoin hold");
  const reqSend = sends.find((i) => inFn(i) === "requestRefundOf");
  const hold = src.lastIndexOf("if (charge.stablecoin && !approved) {", reqSend);
  ok(hold > fnAt("requestRefundOf") && /\n        continue;\n      \}/.test(src.slice(hold, reqSend)), "the holder's request reaches its send only past the stablecoin hold, which continues without sending");
  same([...src.matchAll(/requestRefundOf\(([^)]*)\)/g)].map((m) => m[1]).filter((a) => /approved: true/.test(a)).sort(), ["hit.hash, { approved: true }", "hit.hash, { approved: true }", "hits[0].hash, { cause: \"winddown\", approved: true }"], "an approved send is made only by the approval, the approved fraud review and the wind-down pass");
}

// ---- (2) where the method is not offered ---------------------------------------------------
{
  same([...CRYPTO_WITHHELD_REGIONS], ["US-NY"], "the method is withheld in one named region: New York");
  ok(cryptoWithheldRegion("US-NY") && cryptoWithheldRegion("us-ny") && !cryptoWithheldRegion("US-NC") && !cryptoWithheldRegion("US-NJ") && !cryptoWithheldRegion("CA-NY") && !cryptoWithheldRegion("NY") && !cryptoWithheldRegion("") && !cryptoWithheldRegion(null) && !cryptoWithheldRegion(undefined) && !cryptoWithheldRegion({}), "only the code US-NY matches: no other state, no other country's NY, no bare or missing value");
  ok(cryptoWithheldFor({ region: "US-NY" }) && cryptoWithheldFor({ billing: { country: "US", state: "NY" } }) && cryptoWithheldFor({ billing: { country: "US", state: "ny", postal: "10001" } }) && cryptoWithheldFor({ billing: { country: "US", postal: "10001" } }) && cryptoWithheldFor({ billing: { country: "US", postal: "14201-1234" } }) && cryptoWithheldFor({ billing: { country: "US", postal: "00501" } }) && cryptoWithheldFor({ region: "US-NC", billing: { country: "US", state: "NY" } }) && cryptoWithheldFor({ region: "US-NY", billing: { country: "US", state: "NC" } }), "withheld for a New York network location, a New York billing state, or a New York ZIP code alone; either one is enough");
  ok(!cryptoWithheldFor() && !cryptoWithheldFor({}) && !cryptoWithheldFor({ region: null, billing: null }) && !cryptoWithheldFor({ billing: { country: "US" } }) && !cryptoWithheldFor({ billing: { country: null, state: null, postal: null } }) && !cryptoWithheldFor({ billing: { country: "US", postal: "27601" } }) && !cryptoWithheldFor({ billing: { country: "US", state: "NJ", postal: "07030" } }) && !cryptoWithheldFor({ billing: { country: "CA", state: "NY" } }) && !cryptoWithheldFor({ billing: { country: "GB", postal: "10001" } }) && !cryptoWithheldFor({ billing: { state: "NY" } }) && !cryptoWithheldFor({ region: "US-CA" }) && !cryptoWithheldFor({ billing: "US-NY" }), "controls: an unknown location, another state, another country and a state with no country withhold nothing");
  // The request's own read: only the CDN's header on a request the CDN carried.
  const reqOf = (headers, viaCdn = true) => ({ viaCdn, headers });
  ok(cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NY" })) && cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "us", "cf-region-code": "ny" })) && cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "US-NY" })), "a request the CDN carried from New York withholds the method");
  ok(!cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NY" }, false)) && !cryptoWithheldForRequest({ headers: { "cf-ipcountry": "US", "cf-region-code": "NY" } }) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NY" }, "true")), "the same headers on a request the CDN did not carry are a client's own words: nothing is withheld");
  ok(!cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US" })) && !cryptoWithheldForRequest(reqOf({ "cf-region-code": "NY" })) && !cryptoWithheldForRequest(reqOf({})) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "XX", "cf-region-code": "NY" })) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": ["NY", "NC"] })) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NY, NC" })) && !cryptoWithheldForRequest({}) && !cryptoWithheldForRequest(null), "an unknown location (no region header, no country, a repeated or joined header, no request) withholds nothing");
  ok(!cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NC" })) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "US", "cf-region-code": "NJ" })) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "CA", "cf-region-code": "NY" })) && !cryptoWithheldForRequest(reqOf({ "cf-ipcountry": "DE", "cf-region-code": "NY" })), "controls: another state, and another country's region with the same letters, withhold nothing");
  // The three checkout starts hand the request's decision to the checkout.
  const acct = readFileSync(new URL("../src/credits-account.js", import.meta.url), "utf8");
  const oauth = readFileSync(new URL("../src/mcp-oauth.js", import.meta.url), "utf8");
  ok(/credits\.createTopupCheckout\(keyIdOf\(req\.body\?\.key\), email, req\.body\?\.pack, \{ ip: clientIp\(req\), country: saleLocationOf\(req\)\.buyerCountry, noCrypto: cryptoWithheldForRequest\(req\) \}\)/.test(acct), "the balance page's top-up passes the request's decision");
  ok(/credits\.createCheckout\(req\.body\?\.pack, \{[^\n]*door: "account", noCrypto: cryptoWithheldForRequest\(req\) \}\)/.test(acct), "the balance page's purchase passes the request's decision");
  ok(/noCrypto: resourceGroupOf\(r\.resource\) === "directory" \|\| cryptoWithheldForRequest\(req\) \}\)/.test(oauth), "the connector sign-in's purchase passes it too, beside the directory connector's own rule");
  const src = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  ok((src.match(/stripe\.checkout\.sessions\.create\(/g) || []).length === 2 && /\.\.\.creditsCheckoutMethodFields\(\{ noCrypto \}\),/.test(src) && /\.\.\.creditsCheckoutMethodFields\(\{ noCrypto: noCrypto === true \|\| cryptoWithheldFor\(\{ billing: rec\.billing \}\) \}\),/.test(src), "both credits checkouts read the decision, and the top-up also reads the balance's billing location on record");
  // The checkout itself: the pack and the top-up, switch on.
  process.env.CREDITS_CRYPTO = "on";
  const PAY_LATER = ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "scalapay", "sequra", "sunbit", "zip"];
  const nc = await buy("cs_loc_nc", { email: "nc@x.com" });
  const ny = await buy("cs_loc_ny", { email: "ny@x.com", billing: { state: "NY", postal_code: "10001" } });
  const topup = async (keyId, email, opts) => { await cr.createTopupCheckout(keyId, email, SMALL, { ip: "203.0.113.9", ...opts }); return creates.pop(); };
  const a = await topup(nc.keyId, "nc@x.com", {}), b = await topup(nc.keyId, "nc@x.com", { noCrypto: true }), c = await topup(ny.keyId, "ny@x.com", {}), d = await topup(ny.keyId, "ny@x.com", { noCrypto: false });
  same([a, b, c, d].map((x) => x.excluded_payment_method_types.includes("crypto")), [false, true, true, true], "top-up: offered for a balance billed elsewhere; withheld when the visitor is placed in New York, and for a balance billed in New York wherever the visitor is");
  same(a.excluded_payment_method_types, PAY_LATER, "control: the offered top-up excludes only the pay later methods, as before");
  ok([b, c, d].every((x) => JSON.stringify(x.excluded_payment_method_types) === JSON.stringify(["crypto", ...PAY_LATER]) && x.mode === "payment" && x.line_items[0].price_data.unit_amount === SMALL_CENTS && !("payment_method_types" in x)), "a withheld top-up is the same checkout with the stablecoin method excluded: the card and the other methods stay");
  await cr.createCheckout(PACK, { email: "n@x.com", ip: "203.0.113.9" }); const p = creates.pop();
  await cr.createCheckout(PACK, { email: "n@x.com", ip: "203.0.113.9", noCrypto: true }); const q = creates.pop();
  ok(!p.excluded_payment_method_types.includes("crypto") && q.excluded_payment_method_types.includes("crypto"), "pack checkout: offered by default, withheld when the visitor is placed in New York");
  delete process.env.CREDITS_CRYPTO;
  const off = await topup(nc.keyId, "nc@x.com", {});
  ok(off.excluded_payment_method_types.includes("crypto"), "control: with the switch off the method is excluded for everyone, as before");
  // Nothing is refused, capped or delayed for a New York buyer: the checkout is made.
  ok([b, c, d, q].every((x) => x && typeof x === "object") && creates.length === 0, "every New York checkout above was created; none was refused");
}

// ---- (3) the terms ------------------------------------------------------------------------
{
  const { termsPage } = await import("../src/terms.js");
  const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  ok(USDC_REFUND_SENTENCE === "A purchase or top-up paid in USDC is refunded in USDC to the wallet that paid, once we approve the refund.", "the terms sentence says a USDC purchase is refunded in USDC to the paying wallet, once we approve it");
  ok(!/\u2014/.test(USDC_REFUND_SENTENCE + refundAwaitingApprovalSentence({ refundUsd: 1, awaitingUsd: 1 })) && !/\b(always|never|guarantee|instantly|immediately)\b/i.test(USDC_REFUND_SENTENCE + refundAwaitingApprovalSentence({ refundUsd: 1, awaitingUsd: 1 })), "the two buyer sentences carry no em dash and no absolute");
  process.env.CREDITS_SALES = "on";
  const on = text(termsPage(B));
  ok(on.includes(USDC_REFUND_SENTENCE) && on.indexOf(USDC_REFUND_SENTENCE) > on.indexOf("the unspent balance on a key is refundable on request") && on.indexOf(USDC_REFUND_SENTENCE) < on.indexOf("If the service stops."), "with credits on sale /terms prints it inside the credits refund terms");
  process.env.CREDITS_CRYPTO = "on";
  ok(text(termsPage(B)).includes(USDC_REFUND_SENTENCE), "it is printed with the stablecoin method offered");
  delete process.env.CREDITS_CRYPTO;
  ok(text(termsPage(B)).includes(USDC_REFUND_SENTENCE), "and with it not offered: a balance bought in USDC keeps the rule");
  delete process.env.CREDITS_SALES;
  ok(!text(termsPage(B)).includes(USDC_REFUND_SENTENCE) && !/paid in USDC is refunded/.test(text(termsPage(B))), "control: with credits not sold the sentence is not printed");
  process.env.CREDITS_SALES = "on";
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
