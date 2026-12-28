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
//   4. What a second read of the change found, each with its control: the
//      balance page's words for a top-up that added nothing, a top-up's
//      billing location, a state spelled out, a signed-in account's other
//      balances, two servers approving one refused purchase, the approval
//      route's answer without `live`, a balance with a card share that
//      failed, and the fraud review's approval of a USDC share.
//   5. What a third read found, each with its control: the top-up mark with
//      the switch off, a refund Stripe answers without making it, the refusal
//      route's answer without `live` for a session the live call refuses, the
//      pages' words for a payment that is held, a refused top-up billed in
//      New York, a ZIP code and a state typed with periods, and the switch's
//      line in the configuration reference.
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

const { createCredits, CREDIT_PACKS, hashKey, chargeIsStablecoin, partAwaitsApproval, reducedCreditRecord } = await import("../src/credits.js");
const { keyRefundAnswer, refundAwaitingApprovalSentence, USDC_REFUND_SENTENCE, REFUSED_USDC_REFUND_PHRASE, refusedPaymentSentence } = await import("../src/credits-sales.js");
const { CRYPTO_WITHHELD_REGIONS, cryptoWithheldRegion, cryptoWithheldFor, cryptoWithheldForRequest, cryptoWithheldRegionOfBilling, cryptoWithheldForBalance } = await import("../src/credits-crypto-region.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b, m) => { let e = null; try { assert.deepEqual(a, b); } catch { e = JSON.stringify(a); } ok(e === null, e === null ? m : `${m} (got ${String(e).slice(0, 300)})`); };
const B = "https://agent402.tools", PACK = "credits-20", CENTS = CREDIT_PACKS[PACK].cents, SMALL = "credits-5", SMALL_CENTS = CREDIT_PACKS[SMALL].cents;

// ---- Stripe, stubbed -------------------------------------------------------------
const creates = [], refunds = [], sessions = {}, charges = {};
let refundFails = false;
// `failPi`: refunds of that one payment fail. `hang`: the next refund of
// { pi } never reaches Stripe: it waits for `until`, then throws.
// `piReadFailsFor`: reads of that payment fail.
let failPi = null, hang = null, piReadFailsFor = null;
// `answerStatus`: the status Stripe answers the next refunds with (succeeded
// when null). A refund answered failed or canceled moved nothing: it is kept
// in `unmade`, never in `refunds`, and the charge is unchanged.
let answerStatus = null;
const unmade = [];
const refundsInFlight = new Set(), refundsByKey = new Map();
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
  paymentIntents: { retrieve: async (pi) => { if (piReadFailsFor === pi) throw new Error("the payment could not be read"); return { id: pi, latest_charge: charges[pi] ? { ...charges[pi] } : null }; } },
  refunds: {
    // One idempotency key is one refund, as at Stripe: a request under a key
    // still in flight is refused, and one made after it answers the first's
    // result. A full refund of a charge with nothing left is refused.
    create: async (a, o) => {
      if (hang && hang.pi === a.payment_intent && !hang.used) { hang.used = true; await hang.until; throw new Error("socket hang up"); }
      if (refundFails || a.payment_intent === failPi) throw Object.assign(new Error("this payment cannot be refunded right now"), { statusCode: 400 });
      const key = o?.idempotencyKey || null;
      if (key && refundsInFlight.has(key)) throw new Error("idempotency_key_in_use");
      if (key && refundsByKey.has(key)) return refundsByKey.get(key);
      if (key) refundsInFlight.add(key);
      try {
        await new Promise((r) => setImmediate(r));
        const c = charges[a.payment_intent];
        if (a.amount == null && c.amount - c.amount_refunded <= 0) throw new Error("charge_already_refunded");
        const amount = a.amount ?? (c.amount - c.amount_refunded);
        const status = answerStatus || "succeeded";
        const moved = status !== "failed" && status !== "canceled";
        if (moved) { refunds.push({ ...a, amount, idempotencyKey: key }); c.amount_refunded += amount; } else unmade.push({ ...a, amount, idempotencyKey: key, status });
        const r = { id: moved ? `re_${refunds.length}` : `re_x${unmade.length}`, status, amount };
        if (key) refundsByKey.set(key, r);
        return r;
      } finally { if (key) refundsInFlight.delete(key); }
    },
    list: async () => ({ data: [] }),
    retrieve: async (id) => ({ id, status: "succeeded" }),
  },
};
const sanctionsEvents = [], logs = [];
const mk = () => createCredits({ stripe, baseUrl: B, storeDir: join(TMP, "credits"), log: (l) => logs.push(String(l)), onLoad: () => {}, onDebit: () => {}, recordSanctions: async (ev) => { sanctionsEvents.push(ev); return { id: sanctionsEvents.length, ...ev }; } });
const cr = mk();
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
  // A fraud warning on a USDC payment with automatic refunds on, for a case the
  // card network stopped itself (the one kind sent without review, src/card-case.js): nothing is
  // sent without review, the day total is given back, and the review stays owed.
  const BLOCK = { caseType: "block" };
  const c = await buy("cs_fw1", { pack: SMALL, charge: usdc(wallet(23)) });
  const fw = await cr.fraudWarning("pi_cs_fw1", BLOCK);
  ok(fw.owed === true && fw.auto !== true && sentTo("pi_cs_fw1").length === 0, `a fraud warning on a USDC payment sends nothing automatically; the refund is owed for approval (${JSON.stringify(fw)})`);
  ok((await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "owed" && (await cr.refundRequestsOwed()).includes(c.keyId), "the fraud review stays owed and the key is on the owed list");
  // The fraud review's approval sends a USDC share only with `live`.
  const dry = await cr.approveFraudRefund(c.keyId);
  ok(dry.status === "pending" && dry.awaitingApproval === true && sentTo("pi_cs_fw1").length === 0 && (await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "owed" && (await cr.refundApprovalsOwed()).some((x) => x.keyId === c.keyId), `the fraud-refund approval without live sends no USDC: it waits for approval and the review stays owed (${JSON.stringify(dry)})`);
  const ap = await cr.approveFraudRefund(c.keyId, { live: true });
  ok(ap.status === "refunded" && sentTo("pi_cs_fw1").length === 1 && (await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state === "approved", `the operator's fraud-refund approval with live sends it and closes the review (${ap.status})`);
  // Control: the same warning on a card payment is refunded automatically, as before.
  // A warning that names no such case sends nothing on a card either: it is owed for approval.
  const n = await buy("cs_fw0", { pack: SMALL });
  const fwn = await cr.fraudWarning("pi_cs_fw0");
  ok(fwn.owed === true && fwn.auto !== true && sentTo("pi_cs_fw0").length === 0 && (await cr.fraudReviews()).find((x) => x.keyId === n.keyId)?.state === "owed", `control: a fraud warning that names no blocked case sends nothing on a card payment (${JSON.stringify(fwn)})`);
  ok((await cr.approveFraudRefund(n.keyId)).status === "refunded" && sentTo("pi_cs_fw0").length === 1, "...and a person's approval sends it");
  const k = await buy("cs_fw2", { pack: SMALL });
  const fwc = await cr.fraudWarning("pi_cs_fw2", BLOCK);
  ok(fwc.auto === true && fwc.status === "refunded" && sentTo("pi_cs_fw2").length === 1 && (await cr.fraudReviews()).find((x) => x.keyId === k.keyId)?.state === "sent-on-warning", `control: a fraud warning on a card payment is still refunded automatically (${JSON.stringify(fwc)})`);
  // The general approval route's function closes a fraud review too.
  const m = await buy("cs_fw3", { pack: SMALL, charge: usdc(wallet(24)) });
  await cr.fraudWarning("pi_cs_fw3", BLOCK);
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
  same([...src.matchAll(/requestRefundOf\(([^)]*)\)/g)].map((m) => m[1]).filter((a) => /approved/.test(a)).sort(), ["hash, { cause = null, approved = false, mail = false } = {}", "hit.hash, { approved: live === true }", "hit.hash, { approved: true }", "hits[0].hash, { cause: \"winddown\", approved: true }"], "an approved send is made only by the approval, the wind-down pass, and the fraud review when its route is given live: true");
  ok(/async function approveFraudRefund\(keyId, \{ live = false \} = \{\}\)/.test(src) && /return approveFraudRefund\(keyId, \{ live: true \}\);/.test(src) && /_credits\.approveFraudRefund\(keyId, \{ live: req\.body\?\.live === true \}\)/.test(readFileSync(new URL("../src/server/operator-credits.js", import.meta.url), "utf8")), "the fraud review's approval is not live unless its caller says so: the route reads the boolean, and the approval route (itself live) passes it");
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
  ok(/credits\.createTopupCheckout\(keyIdOf\(req\.body\?\.key\), email, req\.body\?\.pack, \{ ip: clientIp\(req\), country: saleLocationOf\(req\)\.buyerCountry, noCrypto: cryptoWithheldForRequest\(req\)(?: \}|, \.\.\.\(tool )/.test(acct), "the balance page's top-up passes the request's decision");
  ok(/credits\.createCheckout\(req\.body\?\.pack, \{[^\n]*door: "account",[^\n]* noCrypto: cryptoWithheldForRequest\(req\)[ ,]/.test(acct), "the balance page's purchase passes the request's decision");
  ok(/noCrypto: resourceGroupOf\(r\.resource\) === "directory" \|\| cryptoWithheldForRequest\(req\) \}\)/.test(oauth), "the connector sign-in's purchase passes it too, beside the directory connector's own rule");
  const src = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  ok((src.match(/stripe\.checkout\.sessions\.create\(/g) || []).length === 2 && /const withheld = noCrypto === true \|\| await accountCryptoWithheld\(email\);/.test(src) && /\.\.\.creditsCheckoutMethodFields\(\{ noCrypto: withheld \}\),/.test(src) && /\.\.\.creditsCheckoutMethodFields\(\{ noCrypto: noCrypto === true \|\| cryptoWithheldForBalance\(rec\) \|\| await accountCryptoWithheld\(account\) \}\),/.test(src), "both credits checkouts read the decision and the account's billing locations on record, and the top-up its own balance's first");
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

// ---- (4) what a second read of the change found ---------------------------------------------
const rowOf = (id) => JSON.parse(readFileSync(join(TMP, "credits", "_sessions.json"), "utf8"))[id];
const topUpOf = (id, keyId, email, opts = {}) => cr.claim(session(id, { pack: SMALL, email, meta: { credits_topup: keyId, credits_account: email }, ...opts }));
const operatorApp = async () => {
  const express = (await import("express")).default;
  const { registerOperatorCredits } = await import("../src/server/operator-credits.js");
  const app = express();
  registerOperatorCredits(app, { _credits: cr, operatorAuthed: () => true, operatorNotFound: (_req, res) => res.status(404).send("Not found") });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const call = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text };
  };
  return { call, close: () => new Promise((r) => server.close(r)) };
};

// (4a) The balance page never says a top-up "was refunded" before the refund was sent.
{
  const acctJs = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  const fn = /\n  function topupNotAdded\(c\) \{[\s\S]*?\n  \}\n/.exec(acctJs);
  const said = fn ? Function(`${fn[0]}\nreturn topupNotAdded;`)() : () => "(the page has no such function)";
  ok(Boolean(fn) && acctJs.includes("note.textContent = topupNotAdded(c);") && !/note\.textContent = c\.status ===/.test(acctJs), "the balance page words a top-up that added nothing in one function, and no status carries a fixed 'was refunded' sentence");
  // A real one: a USDC top-up of a balance already closed is refused, and its refund waits for approval.
  const k = await buy("cs_pg1", { email: "pg1@x.com" });
  ok((await cr.requestRefund(k.key)).status === "refunded", "a card balance is refunded and closed (the setup)");
  const t = await topUpOf("cs_pg1t", k.keyId, "pg1@x.com", { charge: usdc(wallet(51)) });
  ok(t.status === "topup_refused" && t.refunded === false && sentTo("pi_cs_pg1t").length === 0 && (await cr.refusalsAwaitingApproval()).includes("cs_pg1t"), `a refused USDC top-up answers refunded: false, with nothing sent (${JSON.stringify(t)})`);
  const line = said(t);
  ok(t.awaitingApproval === true && /^This balance could not take the top-up\. The top-up was not added and will be refunded in full in USDC to the wallet that paid, once we approve the refund\.$/.test(line) && !/was refunded/.test(line), `the page says of it that the refund is still to come, in USDC once we approve it (${line})`);
  const STATUSES = ["over_balance_cap", "topup_refused", "over_limit", "not_completed"];
  ok(STATUSES.every((status) => [false, null, undefined].every((refunded) => { const s = said({ status, refunded, error: "This purchase can't be completed right now. Try again later." }); return /will be refunded in full to the payment method that paid\.$/.test(s) && !/was refunded/.test(s) && !/\.\./.test(s); })), "every refused status whose refund has not been sent (false, or still in progress) says it will be refunded, never that it was");
  ok(STATUSES.every((status) => { const s = said({ status, refunded: true }); return /The top-up was not added and was refunded in full\.$/.test(s) && !/will be/.test(s); }), "control: once the refund was sent, every status says it was refunded in full");
  ok(said({ status: "processing" }) === "The top-up has not been confirmed yet. Reload in a moment." && said({ status: "unpaid", refunded: true }) === "The top-up has not been confirmed yet. Reload in a moment.", "control: a top-up not decided yet keeps its own words");
  ok((await cr.approveRefusalRefund("cs_pg1t")).status === "refunded" && /was refunded in full\.$/.test(said(await cr.claim("cs_pg1t"))), "after the approval sends it, the same claim reads refunded and the page says so");
}

// (4b) A top-up's billing location is read too: the key keeps only its first purchase's.
process.env.CREDITS_CRYPTO = "on";
const topupOffered = async (keyId, email, opts = {}) => { await cr.createTopupCheckout(keyId, email, SMALL, { ip: "203.0.113.9", ...opts }); return !creates.pop().excluded_payment_method_types.includes("crypto"); };
const packOffered = async (email, opts = {}) => { await cr.createCheckout(PACK, { email, ip: "203.0.113.9", ...opts }); return !creates.pop().excluded_payment_method_types.includes("crypto"); };
{
  const k = await buy("cs_tb1", { email: "tb1@x.com" });
  ok(await topupOffered(k.keyId, "tb1@x.com"), "control: a balance billed in North Carolina is offered the method on a top-up");
  const t0 = await topUpOf("cs_tb1a", k.keyId, "tb1@x.com");
  ok(t0.status === "topped_up" && !("cryptoWithheld" in (await recOf(k.keyId))) && await topupOffered(k.keyId, "tb1@x.com"), "control: a top-up billed in North Carolina leaves no mark, and the next top-up is offered it");
  const t1 = await topUpOf("cs_tb1b", k.keyId, "tb1@x.com", { billing: { state: "NY", postal_code: "10001" } });
  const rec = await recOf(k.keyId);
  ok(t1.status === "topped_up" && rec.cryptoWithheld === "US-NY", `a top-up billed in New York lands and leaves the region's code on the balance (${t1.status}, ${rec.cryptoWithheld})`);
  same(rec.billing, { country: "US", state: "NC", postal: "27601" }, "the balance's own billing location is still its first purchase's");
  ok(rec.payments.every((p) => !("billing" in p) && !("postal" in p) && !("state" in p)), "no payment entry keeps a billing location: the mark is a region code and nothing else");
  ok(!(await topupOffered(k.keyId, "tb1@x.com")), "the next top-up of that balance withholds the method");
  ok(cryptoWithheldForBalance(rec) && !cryptoWithheldForBalance({ ...rec, cryptoWithheld: undefined }) && !cryptoWithheldForBalance({ ...rec, cryptoWithheld: "US-NC" }) && !cryptoWithheldForBalance(null) && cryptoWithheldFor({ mark: "US-NY" }) && !cryptoWithheldFor({ mark: "NY" }), "the mark is read against the same named list: another region's code, or none, withholds nothing");
  const t2 = await topUpOf("cs_tb1c", k.keyId, "tb1@x.com");
  ok(t2.status === "topped_up" && (await recOf(k.keyId)).cryptoWithheld === "US-NY" && !(await topupOffered(k.keyId, "tb1@x.com")), "a later top-up billed elsewhere does not lift it");
  // The ZIP alone names the state (the checkout often collects no state).
  const z = await buy("cs_tb2", { email: "tb2@x.com" });
  await topUpOf("cs_tb2a", z.keyId, "tb2@x.com", { billing: { state: null, postal_code: "11201" } });
  ok((await recOf(z.keyId)).cryptoWithheld === "US-NY" && !(await topupOffered(z.keyId, "tb2@x.com")), "a top-up whose ZIP code is in New York, with no state given, does the same");
}

// (4c) A state spelled out, and a ZIP code that names the state whatever the state field says.
{
  const NY_BILLINGS = [{ country: "US", state: "New York", postal: "10001" }, { country: "US", state: "new york" }, { country: "US", state: " NEW  YORK ", postal: null }, { country: "us", state: "New York State" }, { country: "US", state: "N.Y.", postal: "10001" }, { country: "US", state: "NC", postal: "10001" }, { country: "US", state: "New York", postal_code: "10001" }, { country: "US", state: "Somewhere", postal: "14201-1234" }];
  ok(NY_BILLINGS.every((billing) => cryptoWithheldFor({ billing }) && cryptoWithheldRegionOfBilling(billing) === "US-NY"), "a billing location reads as New York from the state spelled out, or from a New York ZIP code whatever the state field holds");
  const ELSEWHERE = [{ country: "US", state: "New Jersey", postal: "07030" }, { country: "US", state: "North Carolina", postal: "27601" }, { country: "US", state: "York" }, { country: "US", state: "New Yorkshire" }, { country: "CA", state: "New York" }, { country: "GB", state: "New York", postal: "10001" }, { country: "MX", postal: "10001" }, { state: "New York", postal: "10001" }, { country: "US", state: "" }, { country: "US", postal: "1000" }];
  ok(ELSEWHERE.every((billing) => !cryptoWithheldFor({ billing }) && cryptoWithheldRegionOfBilling(billing) === null) && cryptoWithheldRegionOfBilling(null) === null && cryptoWithheldRegionOfBilling("US-NY") === null, "controls: another state by name, a name that only starts the same, another country with the same name or ZIP digits, and no country withhold nothing");
  // Through a purchase: the address Stripe hands over with the state spelled out.
  const k = await buy("cs_sp1", { email: "sp1@x.com", billing: { state: "New York", postal_code: "10001" } });
  ok((await recOf(k.keyId)).billing.state === "NEW YORK" && !(await topupOffered(k.keyId, "sp1@x.com")), "a balance bought with the state spelled out keeps its billing record as before, and its top-up withholds the method");
}

// (4d) A signed-in account with a balance billed in New York: a new balance, and its other balances.
{
  const ny = await buy("cs_ac1", { email: "ac1@x.com", billing: { state: "NY", postal_code: "10001" } });
  ok(!(await packOffered("ac1@x.com")) && !(await packOffered("AC1@x.com")), "a new balance for an account that holds a New York balance withholds the method, wherever the visitor is");
  ok(await packOffered("ac-other@x.com") && await packOffered(null), "controls: another account, and a checkout with no account, are offered it");
  ok(!(await packOffered("tb1@x.com")), "an account whose balance carries a top-up's mark is read the same way");
  const second = await buy("cs_ac2", { email: "ac1@x.com" });
  ok((await recOf(second.keyId)).billing.state === "NC" && !(await topupOffered(second.keyId, "ac1@x.com")), "a top-up of that account's other balance, itself billed elsewhere, withholds it too");
  ok(!(await topupOffered(ny.keyId, "ac1@x.com")), "control: the New York balance's own top-up withholds it, as before");
  const lone = await buy("cs_ac3", { email: "ac3@x.com" });
  ok(await topupOffered(lone.keyId, "ac3@x.com") && await packOffered("ac3@x.com"), "control: an account with no New York balance is offered it on both");
  delete process.env.CREDITS_CRYPTO;
  ok(!(await packOffered("ac3@x.com")) && !(await packOffered("ac1@x.com")), "control: with the switch off the method is excluded for every account, as before");
  process.env.CREDITS_CRYPTO = "on";
  ok(creates.length === 0, "every checkout above was created; none was refused");
}
delete process.env.CREDITS_CRYPTO;

// (4e) Two servers approving one refused purchase: one refund, and the row stays refunded.
{
  const cr2 = mk(); // a second server on the same store
  session("cs_tw1", { charge: usdc(wallet(61)) });
  await refuse("cs_tw1");
  const pair = await Promise.all([cr.approveRefusalRefund("cs_tw1"), cr2.approveRefusalRefund("cs_tw1")]);
  ok(sentTo("pi_cs_tw1").length === 1 && charges.pi_cs_tw1.amount_refunded === CENTS && pair.some((x) => x.status === "refunded"), `two servers approving at once send one refund (${pair.map((x) => x.status).join()})`);
  ok(/:refunded$/.test(rowOf("cs_tw1")) && !(await cr.refusalsToRefund()).includes("cs_tw1") && (await cr2.claim("cs_tw1")).refunded === true, `the session reads refunded on both servers (${rowOf("cs_tw1")})`);
  const sent = sentTo("pi_cs_tw1")[0];
  ok(sent.idempotencyKey === "credits-refusal-refund-cs_tw1-0" && sent.metadata.credits_refused === "approved" && sent.metadata.credits_refusal === "refused-review", `the send carries an idempotency key made from the session, and the kind the refusal was recorded under (${sent.idempotencyKey}, ${JSON.stringify(sent.metadata)})`);
  // The order that wrote a refunded row back to owed: one server's send never
  // reaches Stripe, the other's lands and is recorded, then the first fails
  // and cannot read the charge.
  session("cs_tw2", { charge: usdc(wallet(62)) });
  await refuse("cs_tw2");
  let release;
  hang = { pi: "pi_cs_tw2", used: false, until: new Promise((r) => { release = r; }) };
  const late = cr2.approveRefusalRefund("cs_tw2");
  ok(await waitUntil(() => hang.used), "the second server's send is in flight (the setup)");
  const first = await cr.approveRefusalRefund("cs_tw2");
  piReadFailsFor = "pi_cs_tw2";
  release();
  const lost = await late;
  piReadFailsFor = null; hang = null;
  ok(first.status === "refunded" && lost.status === "refunded" && lost.alreadyRefunded === true && sentTo("pi_cs_tw2").length === 1, `one send landed; the other failed, could not read the charge, and answers from the row the first recorded: refunded, not "nothing sent" (${first.status}, ${JSON.stringify(lost)})`);
  ok(/:refunded$/.test(rowOf("cs_tw2")) && !(await cr.refusalsToRefund()).includes("cs_tw2") && !(await cr2.refusalsToRefund()).includes("cs_tw2") && (await cr.claim("cs_tw2")).refunded === true, `the failed send did not write the refunded session back to owed (${rowOf("cs_tw2")})`);
  // The same order with the charge readable: the late server sees the refund and says so.
  session("cs_tw3", { charge: usdc(wallet(63)) });
  await refuse("cs_tw3");
  hang = { pi: "pi_cs_tw3", used: false, until: new Promise((r) => { release = r; }) };
  const late3 = cr2.approveRefusalRefund("cs_tw3");
  await waitUntil(() => hang.used);
  await cr.approveRefusalRefund("cs_tw3");
  release();
  const seen = await late3;
  hang = null;
  ok(seen.status === "refunded" && seen.alreadyRefunded === true && sentTo("pi_cs_tw3").length === 1 && /:refunded$/.test(rowOf("cs_tw3")), `a send that fails after the payment was refunded answers refunded, sent by the other request (${JSON.stringify(seen)})`);
  // A send Stripe refuses is still owed, and the next approval is a new send, not a replay of the failure.
  session("cs_tw4", { charge: usdc(wallet(64)) });
  await refuse("cs_tw4");
  failPi = "pi_cs_tw4";
  const f = await cr.approveRefusalRefund("cs_tw4");
  failPi = null;
  ok(f.status === "failed" && /^refused-review:failed@\d{13}$/.test(rowOf("cs_tw4")) && (await cr.refusalsToRefund()).includes("cs_tw4") && !(await cr.refusalsAwaitingApproval()).includes("cs_tw4") && (await cr.claim("cs_tw4")).refunded === false, `control: a send Stripe refuses is recorded failed, with when, and stays owed (${rowOf("cs_tw4")})`);
  const stamp = rowOf("cs_tw4").split("@")[1];
  const g = await cr.approveRefusalRefund("cs_tw4");
  ok(g.status === "refunded" && sentTo("pi_cs_tw4").length === 1 && sentTo("pi_cs_tw4")[0].idempotencyKey === `credits-refusal-refund-cs_tw4-${stamp}` && rowOf("cs_tw4") === "refused-review:refunded", `approved again, it is sent under a new idempotency key (${sentTo("pi_cs_tw4")[0]?.idempotencyKey})`);
  await cr.markRefusalRefunded("cs_tw4");
  ok(rowOf("cs_tw4") === "refused-review:refunded", "control: marking a refunded session leaves it refunded");
}

// (4f) refund-approve without live answers from the lookup the live call makes.
{
  process.env.CREDITS_EFW_AUTO_REFUND = "off";
  const op = await operatorApp();
  const e = await buy("cs_pv1", { email: "pv1@x.com" });
  const fw = await cr.fraudWarning("pi_cs_pv1");
  ok(fw.owed === true && (await cr.refundRequestsOwed()).includes(e.keyId) && !(await recOf(e.keyId)).refundRequest, "a card key a fraud warning froze is on the owed list with no refund request (the setup)");
  const dry = await op.call("/__operator/credits/refund-approve", { keyId: e.keyId });
  const live = await op.call("/__operator/credits/refund-approve", { keyId: e.keyId, live: true });
  ok(dry.status === 404 && live.status === 404 && dry.json.status === "not_listed" && live.json.status === "not_listed" && dry.json.ok === false && sentTo("pi_cs_pv1").length === 0, `without live and with it the route answers the same 404 for a key with no unfinished request (${dry.status}, ${live.status})`);
  ok(/fraud-refund/.test(dry.json.error) && dry.json.error === live.json.error && !/pass \{"live": true\}/.test(dry.text), "both name the route that approves a fraud review, and neither offers an approval that cannot be made");
  same(await cr.refundApprovalPreview(e.keyId), { status: "not_listed" }, "the preview reads no unfinished request there");
  ok((await cr.refundApprovalPreview("0123456789ab")).status === "not_listed" && (await cr.refundApprovalPreview("")).status === "not_listed", "nor for an unknown key id");
  const viaFraud = await op.call("/__operator/credits/fraud-refund", { keyId: e.keyId });
  ok(viaFraud.status === 200 && viaFraud.json.status === "refunded" && !("note" in viaFraud.json) && sentTo("pi_cs_pv1").length === 1, `control: that key's card refund is approved on fraud-refund, with no live flag, as before (${viaFraud.text.slice(0, 100)})`);
  // A waiting USDC request: the preview and the route agree with the live call.
  const u = await buy("cs_pv2", { charge: usdc(wallet(65)) });
  await cr.requestRefund(u.key);
  const pv = await cr.refundApprovalPreview(u.keyId);
  ok(pv.status === "listed" && pv.awaitingApproval === true && pv.awaitingUsd === CENTS / 100 && /^\d{4}-\d{2}-\d{2}T/.test(pv.since) && sentTo("pi_cs_pv2").length === 0, `control: a waiting USDC request is previewed with its amount, and nothing is sent (${JSON.stringify(pv)})`);
  const dry2 = await op.call("/__operator/credits/refund-approve", { keyId: u.keyId });
  const live2 = await op.call("/__operator/credits/refund-approve", { keyId: u.keyId, live: true });
  ok(dry2.status === 200 && dry2.json.awaitingApproval === true && dry2.json.awaitingUsd === CENTS / 100 && live2.status === 200 && live2.json.status === "refunded" && sentTo("pi_cs_pv2").length === 1, "control: the route previews it, then the live call sends it");
  await op.close();
  delete process.env.CREDITS_EFW_AUTO_REFUND;
}

// (4g) A balance loaded by a card and by USDC, whose card share fails: asking again is what retries it.
{
  const c = await buy("cs_mx1", { email: "mx1@x.com" });
  ok((await topUpOf("cs_mx1t", c.keyId, "mx1@x.com", { charge: usdc(wallet(71)) })).status === "topped_up", "a card balance is topped up in USDC (the setup)");
  failPi = "pi_cs_mx1";
  const r = await cr.requestRefund(c.key);
  ok(r.status === "pending" && r.awaitingApproval === true && r.refundUsd === (CENTS + SMALL_CENTS) / 100 && r.awaitingUsd === SMALL_CENTS / 100 && r.retryUsd === CENTS / 100 && sentTo("pi_cs_mx1").length === 0 && sentTo("pi_cs_mx1t").length === 0, `the request names the share that waits for approval and the share that is not done for another reason (${JSON.stringify(r)})`);
  const msg = keyRefundAnswer(r).body.message;
  ok(!/do not need to ask again/.test(msg) && msg.endsWith("$5.00 is waiting for that approval. The other $20.00 has not gone through yet: ask again to retry it; if it still cannot be sent, we refund it by hand.") && !/\u2014/.test(msg), `the holder is told to ask again for the card share (${msg})`);
  failPi = null;
  const again = await cr.requestRefund(c.key);
  ok(again.status === "pending" && again.awaitingApproval === true && again.awaitingUsd === SMALL_CENTS / 100 && !("retryUsd" in again) && sentTo("pi_cs_mx1").length === 1 && sentTo("pi_cs_mx1t").length === 0, `asked again, the card share is sent and the USDC share still waits (${JSON.stringify(again)})`);
  ok(/is waiting for that approval, and you do not need to ask again\.$/.test(keyRefundAnswer(again).body.message), "with only the approval left, the holder has nothing more to send, and is told so");
  const ap = await cr.approveRefundRequest(c.keyId);
  ok(ap.status === "refunded" && sentTo("pi_cs_mx1t").length === 1, `the approval then sends the USDC share (${ap.status})`);
  const only = await buy("cs_mx2", { charge: usdc(wallet(73)) });
  const alone = await cr.requestRefund(only.key);
  ok(alone.awaitingApproval === true && !("retryUsd" in alone) && (await cr.approveRefundRequest(only.keyId)).status === "refunded", "control: a balance paid in USDC alone names no other share");
}

// (4h) The fraud review's approval: the card share as before, the USDC share only with live: true.
{
  process.env.CREDITS_EFW_AUTO_REFUND = "off";
  const op = await operatorApp();
  const c = await buy("cs_fx1", { email: "fx1@x.com" });
  await topUpOf("cs_fx1t", c.keyId, "fx1@x.com", { charge: usdc(wallet(72)) });
  ok((await cr.fraudWarning("pi_cs_fx1")).owed === true, "a fraud warning on the card payment of a mixed balance leaves its refund owed (the setup)");
  const stateOf = async () => (await cr.fraudReviews()).find((x) => x.keyId === c.keyId)?.state;
  const r1 = await op.call("/__operator/credits/fraud-refund", { keyId: c.keyId });
  ok(r1.status === 200 && r1.json.status === "pending" && r1.json.awaitingApproval === true && r1.json.awaitingUsd === SMALL_CENTS / 100 && /"live": true/.test(r1.json.note) && sentTo("pi_cs_fx1").length === 1 && sentTo("pi_cs_fx1t").length === 0 && (await stateOf()) === "owed", `fraud-refund without live sends the card share and holds the USDC share; the review stays owed (${r1.text.slice(0, 160)})`);
  ok((await cr.refundApprovalsOwed()).some((x) => x.keyId === c.keyId && x.usd === SMALL_CENTS / 100), "the held share is on the approvals list");
  for (const live of ["true", 1, "yes", null]) await op.call("/__operator/credits/fraud-refund", { keyId: c.keyId, live });
  ok(sentTo("pi_cs_fx1t").length === 0 && sentTo("pi_cs_fx1").length === 1 && (await stateOf()) === "owed", "only live: true (the boolean) sends it, and the card share is not sent twice");
  const r2 = await op.call("/__operator/credits/fraud-refund", { keyId: c.keyId, live: true });
  ok(r2.status === 200 && r2.json.status === "refunded" && !("note" in r2.json) && sentTo("pi_cs_fx1t").length === 1 && (await stateOf()) === "approved", `with live: true the USDC share is sent and the review closes (${r2.text.slice(0, 120)})`);
  await op.close();
  delete process.env.CREDITS_EFW_AUTO_REFUND;
}
ok((await cr.refundsOwedWord(0)) === "ok", "with every approval above made, nothing is owed");

// The refusal email's words for a refund that waits for approval (sent by src/credits.js refusalRefundWords;
// the mail itself is read in scripts/test-credits-personal.js).
ok(REFUSED_USDC_REFUND_PHRASE === "will be refunded in full in USDC to the wallet that paid, once we approve the refund" && !/\u2014/.test(REFUSED_USDC_REFUND_PHRASE) && USDC_REFUND_SENTENCE.includes("in USDC to the wallet that paid, once we approve the refund"), "a refused USDC purchase's email says the refund is made in USDC to the paying wallet once approved, in the terms' own words");

// ---- (5) what a third read of the change found ----------------------------------------------
const NY = { state: "NY", postal_code: "10001" };
const REFUSAL_ROUTE = "/__operator/credits/refusal-refund";

// (5a) The top-up mark is written whatever CREDITS_CRYPTO reads. No answer
// carries it, and the record a key is reduced to drops it.
{
  delete process.env.CREDITS_CRYPTO;
  const k = await buy("cs_sw1", { email: "sw1@x.com" });
  const t = await topUpOf("cs_sw1t", k.keyId, "sw1@x.com", { billing: NY });
  const rec = await recOf(k.keyId);
  ok(t.status === "topped_up" && rec.cryptoWithheld === "US-NY", `with CREDITS_CRYPTO unset, a top-up billed in New York still leaves the region's code on the balance (${t.status}, ${rec.cryptoWithheld})`);
  await cr.createTopupCheckout(k.keyId, "sw1@x.com", SMALL, { ip: "203.0.113.9" });
  ok(creates.pop().excluded_payment_method_types.includes("crypto"), "control: with the switch unset no checkout offers the method at all");
  const list = await cr.balancesForEmail("sw1@x.com");
  const answers = [list, await cr.balance(k.key), await cr.balanceById(k.keyId), await cr.historyFor(k.keyId, "sw1@x.com"), [...(await cr.billingByKeyId([k.keyId])).entries()], await cr.claim("cs_sw1t"), t, await cr.status()];
  ok(Array.isArray(list) && list.length === 1 && list[0].keyId === k.keyId && answers.every((v) => !/cryptoWithheld|US-NY/.test(JSON.stringify(v ?? null))), "no answer about the balance carries the mark: the balance list, the balance, its history, its billing read, the claim or the status");
  const reduced = reducedCreditRecord(rec, Date.now(), Date.now());
  ok(reduced.keyId === k.keyId && !("cryptoWithheld" in reduced) && !/US-NY/.test(JSON.stringify(reduced)), "the record a key is reduced to at the end of its retention drops the mark");
  process.env.CREDITS_CRYPTO = "on";
  ok(!(await topupOffered(k.keyId, "sw1@x.com")) && !(await packOffered("sw1@x.com")) && await packOffered("sw1-other@x.com"), "once the switch is on, the mark left while it was off withholds the method for that account, and for no other");
}

// (5b) What Stripe answers of an approved refund. Failed or canceled: nothing
// moved, so the session is not recorded refunded. Pending or requires_action:
// recorded refunded, and the answer carries the status.
{
  const op = await operatorApp();
  for (const [n, st] of [[81, "failed"], [82, "canceled"]]) {
    const id = `cs_st_${st}`, pi = `pi_${id}`;
    session(id, { charge: usdc(wallet(n)) });
    await refuse(id);
    answerStatus = st;
    const r = await op.call(REFUSAL_ROUTE, { session: id, live: true });
    answerStatus = null;
    ok(r.status === 409 && r.json.ok === false && r.json.status === "failed" && /^refused-review:failed@\d{13}$/.test(rowOf(id)) && (await cr.refusalsToRefund()).includes(id) && charges[pi].amount_refunded === 0 && sentTo(pi).length === 0 && (await cr.claim(id)).refunded === false, `a refund Stripe answers ${st} moved nothing: the session is not recorded refunded and stays owed (${r.text.slice(0, 90)}, ${rowOf(id)})`);
    ok(/this request sent nothing/.test(r.json.note) && /unless another approval of it sent the refund/.test(r.json.note) && !/nothing sent, it stays owed/.test(r.json.note), "the note says what this request did, and that another approval may have sent it");
    const stamp = rowOf(id).split("@")[1];
    const again = await op.call(REFUSAL_ROUTE, { session: id, live: true });
    ok(again.status === 200 && again.json.status === "refunded" && !("refundStatus" in again.json) && !("note" in again.json) && sentTo(pi).length === 1 && sentTo(pi)[0].idempotencyKey === `credits-refusal-refund-${id}-${stamp}` && unmade.filter((x) => x.payment_intent === pi).length === 1 && rowOf(id) === "refused-review:refunded", `approved again, it is a new send under a new idempotency key, once (${sentTo(pi)[0]?.idempotencyKey})`);
  }
  for (const [n, st] of [[83, "pending"], [84, "requires_action"]]) {
    const id = `cs_st_${st}`, pi = `pi_${id}`;
    session(id, { charge: usdc(wallet(n)) });
    await refuse(id);
    answerStatus = st;
    const r = await op.call(REFUSAL_ROUTE, { session: id, live: true });
    answerStatus = null;
    ok(r.status === 200 && r.json.status === "refunded" && r.json.refundStatus === st && new RegExp(`reads it ${st}, not succeeded`).test(r.json.note) && /read the refund in Stripe/.test(r.json.note) && rowOf(id) === "refused-review:refunded" && sentTo(pi).length === 1, `a refund Stripe took and reads ${st} is recorded refunded, and the answer says Stripe has not finished it (${r.text.slice(0, 110)})`);
    ok((await op.call(REFUSAL_ROUTE, { session: id, live: true })).status === 404 && sentTo(pi).length === 1, "it is not sent a second time");
  }
  ok(logs.some((l) => /cs_st_pending: the operator approved the refund .*Stripe reads it pending/.test(l)) && logs.some((l) => /cs_st_failed: the approved refund FAILED \(Stripe answered the refund with the status failed\)/.test(l)), "the log names the status Stripe answered");
  await op.close();
}

// (5c) refusal-refund without live answers from the lookup the live call
// makes: a session the live call refuses is refused the same way.
{
  const op = await operatorApp();
  const both = async (id) => [await op.call(REFUSAL_ROUTE, { session: id }), await op.call(REFUSAL_ROUTE, { session: id, live: true })];
  // A card payment whose refund failed: owed, and not one this route sends.
  session("cs_dr1");
  refundFails = true; await refuse("cs_dr1"); refundFails = false;
  const [dryCard, liveCard] = await both("cs_dr1");
  ok(rowOf("cs_dr1") === "refused-review:failed" && dryCard.status === 409 && liveCard.status === 409 && dryCard.json.status === "not_stablecoin" && liveCard.json.status === "not_stablecoin" && dryCard.json.ok === false && dryCard.json.live === false && dryCard.json.note === liveCard.json.note && !/pass \{"live": true\}/.test(dryCard.text) && sentTo("pi_cs_dr1").length === 0, `for a card payment the call without live answers 409 not_stablecoin, as the live call does, and offers no approval (${dryCard.status} ${dryCard.text.slice(0, 80)})`);
  await cr.markRefusalRefunded("cs_dr1");
  // A payment that cannot be read, then one whose wallet cannot be screened.
  session("cs_dr2", { charge: usdc(wallet(85)) });
  await refuse("cs_dr2");
  piReadFailsFor = "pi_cs_dr2";
  const [dryUnread, liveUnread] = await both("cs_dr2");
  piReadFailsFor = null;
  ok(dryUnread.status === 409 && liveUnread.status === 409 && dryUnread.json.status === "unread" && liveUnread.json.status === "unread" && dryUnread.json.note === liveUnread.json.note, `a payment that cannot be read answers 409 unread either way (${dryUnread.status}, ${liveUnread.status})`);
  dropSdnList();
  const [dryNoList, liveNoList] = await both("cs_dr2");
  ok(await loadSdnList(), "the sanctions list loads again (the setup)");
  ok(dryNoList.status === 409 && liveNoList.status === 409 && dryNoList.json.status === "unscreened" && liveNoList.json.status === "unscreened" && dryNoList.json.note === liveNoList.json.note, `a wallet that cannot be screened answers 409 unscreened either way (${dryNoList.status}, ${liveNoList.status})`);
  // A wallet on the list: the call without live says an approval would hold it, and writes nothing.
  const events = sanctionsEvents.length;
  charges.pi_cs_dr2.payment_method_details = usdc(LISTED);
  const dryListed = await op.call(REFUSAL_ROUTE, { session: "cs_dr2" });
  charges.pi_cs_dr2.payment_method_details = usdc(wallet(85));
  ok(dryListed.status === 200 && dryListed.json.live === false && /blocked property/.test(dryListed.json.note) && !/to approve and send/.test(dryListed.json.note) && rowOf("cs_dr2") === "refused-review:approval" && sanctionsEvents.length === events, `for a listed wallet the call without live says the approval would hold it, and records nothing (${dryListed.text.slice(0, 120)})`);
  // Control: a clear stablecoin payment is offered the approval, and nothing moved in any call above.
  const dry = await op.call(REFUSAL_ROUTE, { session: "cs_dr2" });
  ok(dry.status === 200 && dry.json.ok === true && dry.json.live === false && dry.json.awaitingApproval === true && /pass \{"live": true\} to approve and send this refund/.test(dry.json.note) && sentTo("pi_cs_dr2").length === 0 && rowOf("cs_dr2") === "refused-review:approval", `control: a clear USDC payment is still offered the approval, with nothing sent or written (${dry.text.slice(0, 100)})`);
  const live = await op.call(REFUSAL_ROUTE, { session: "cs_dr2", live: true });
  ok(live.status === 200 && live.json.status === "refunded" && sentTo("pi_cs_dr2").length === 1 && (await op.call(REFUSAL_ROUTE, { session: "cs_dr2" })).status === 404, "and the live call then sends it, once");
  same(await cr.refusalRefundPreview("nope"), { status: "invalid" }, "control: the lookup answers invalid for a malformed id");
  same(await cr.refusalRefundPreview("cs_absent"), { status: "not_listed" }, "control: and not_listed for a session that is not owed");
  await op.close();
}

// (5d) A payment held as blocked property is never promised a refund; a USDC
// refund still to come says "in USDC, once we approve".
{
  const acctJs = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  const said = Function(`${/\n  function topupNotAdded\(c\) \{[\s\S]*?\n  \}\n/.exec(acctJs)[0]}\nreturn topupNotAdded;`)();
  const thanksJs = readFileSync(new URL("../assets/js/credits-thanks.js", import.meta.url), "utf8");
  const from = thanksJs.indexOf("    var back = "), to = thanksJs.indexOf('    if (s.status === "unpaid")');
  const thanks = (s) => { const app = {}; Function("s", "esc", "app", thanksJs.slice(from, to))(s, (x) => String(x), app); return String(app.innerHTML || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); };
  ok(from > 0 && to > from && /Purchase not completed/.test(thanks({ status: "not_completed", refunded: true })), "the thanks page's refusal sentences are read from the page's own script (the setup)");
  // A top-up paid from a wallet on the sanctions list: held, never owed.
  const k = await buy("cs_bp1", { email: "bp1@x.com" });
  const t = await topUpOf("cs_bp1t", k.keyId, "bp1@x.com", { charge: usdc(LISTED) });
  ok(t.status === "not_completed" && t.refunded === false && t.held === true && !("awaitingApproval" in t) && !(await cr.refusalsToRefund()).includes("cs_bp1t") && sentTo("pi_cs_bp1t").length === 0, `a top-up from a listed wallet is held, and its claim says so (${JSON.stringify(t).slice(0, 160)})`);
  const line = said(t);
  ok(line === "This purchase can't be completed right now. Try again later or contact help@agent402.tools. The top-up was not added." && !/refund/i.test(line), `the balance page promises no refund for it (${line})`);
  same(await cr.claim("cs_bp1t"), t, "a second read of the claim answers the same, held");
  const STATUSES = ["over_balance_cap", "topup_refused", "over_limit", "not_completed"];
  ok(STATUSES.every((status) => { const s = said({ status, refunded: false, held: true, error: "E." }); return !/refund/i.test(s) && /\. The top-up was not added\.$/.test(s); }), "whatever the status, a held payment's line names no refund");
  const heldThanks = thanks({ ...t });
  ok(/No key was issued\.$/.test(heldThanks.replace(/ Back to credits$/, "")) && !/refund/i.test(heldThanks), `the thanks page promises no refund for a held payment (${heldThanks.slice(0, 160)})`);
  // The same under the other refusals: a purchase refused over the limit, the
  // cap or the retired VAT rule waits for approval, and its wallet is listed
  // by the time it is approved, so the row is held and the page promises nothing.
  ok(["over_balance_cap", "over_limit", "tax_id_required"].every((status) => { const s = thanks({ status, refunded: false, held: true, capUsd: 100, limitUsd: 100 }); return !/refund/i.test(s) && /(No key was issued|This purchase was not issued a key)\. /.test(s); }), "the thanks page promises no refund for a held payment under the limit, cap and VAT statuses either");
  for (const [id, prefix, why, status] of [["cs_bp4", "refused", "over_limit", "over_limit"], ["cs_bp5", "refused-cap", "balance_cap", "over_balance_cap"], ["cs_bp6", "refused-taxid", "tax_id_required", "tax_id_required"]]) {
    session(id, { charge: usdc(wallet(87)) });
    const first = await cr._internals.refuseAndRefund(id, `pi_${id}`, prefix, why);
    const before = thanks({ ...first, capUsd: first.capUsd ?? 100, limitUsd: first.limitUsd ?? 100 });
    charges[`pi_${id}`].payment_method_details = usdc(LISTED);
    const ap = await cr.approveRefusalRefund(id);
    const c = await cr.claim(id);
    const page = thanks({ ...c, capUsd: c.capUsd ?? 100, limitUsd: c.limitUsd ?? 100 });
    ok(first.status === status && first.awaitingApproval === true && /refunded in USDC to the wallet that paid, once we approve the refund\./.test(before) && ap.status === "blocked" && c.status === status && c.refunded === false && c.held === true && sentTo(`pi_${id}`).length === 0 && !/refund/i.test(page), `${status}: refused, then its wallet is listed before the approval: the claim reads held and the thanks page promises no refund (${page.slice(0, 150)})`);
  }
  ok(refusedPaymentSentence(t) === "" && refusedPaymentSentence({ refunded: true }) === " Your payment was refunded in full." && refusedPaymentSentence({ refunded: false }) === " Your payment will be refunded in full." && refusedPaymentSentence({ refunded: false, awaitingApproval: true }) === ` Your payment ${REFUSED_USDC_REFUND_PHRASE}.`, "the connector's sign-in page says nothing of a refund for a held payment, and words the others as before");
  // A refused USDC purchase whose refund waits for approval.
  session("cs_bp2", { charge: usdc(wallet(86)) });
  const w = await refuse("cs_bp2");
  ok(w.refunded === false && w.awaitingApproval === true && !("held" in w), `a refused USDC purchase's claim says its refund waits for approval (${JSON.stringify(w).slice(0, 140)})`);
  const waitThanks = thanks(w);
  ok(/No key was issued and your payment will be refunded in full in USDC to the wallet that paid, once we approve the refund\./.test(waitThanks) && STATUSES.every((status) => /will be refunded in full in USDC to the wallet that paid, once we approve the refund\.$/.test(said({ status, refunded: false, awaitingApproval: true, error: "E." }))) && ["over_balance_cap", "over_limit", "tax_id_required"].every((status) => /will be refunded in USDC to the wallet that paid, once we approve the refund\./.test(thanks({ status, refunded: false, awaitingApproval: true, capUsd: 100, limitUsd: 100 }))), `both pages say it goes back in USDC once we approve it (${waitThanks.slice(0, 170)})`);
  ok((await cr.approveRefusalRefund("cs_bp2")).status === "refunded" && (await cr.claim("cs_bp2")).refunded === true && !("awaitingApproval" in (await cr.claim("cs_bp2"))) && /Your payment was refunded in full and no key was issued\./.test(thanks(await cr.claim("cs_bp2"))), "once approved and sent, the claim and the page read refunded");
  // Control: a card refusal whose refund failed carries neither word, and the pages read as before.
  session("cs_bp3");
  refundFails = true; const c3 = await refuse("cs_bp3"); refundFails = false;
  ok(c3.refunded === false && !("held" in c3) && !("awaitingApproval" in c3) && /No key was issued and your payment will be refunded in full\.$/.test(thanks(c3).replace(/ Back to credits$/, "")) && /will be refunded in full to the payment method that paid\.$/.test(said(c3)) && ["over_balance_cap", "over_limit", "tax_id_required"].every((status) => /will be refunded to the payment method that paid\./.test(thanks({ status, refunded: false, capUsd: 100, limitUsd: 100 }))), "control: a card refund still to come is worded as before on both pages");
  await cr.markRefusalRefunded("cs_bp3");
}

// (5e) A top-up billed in New York that is refused and refunded leaves the mark too.
{
  const big = Object.keys(CREDIT_PACKS).sort((x, y) => CREDIT_PACKS[y].cents - CREDIT_PACKS[x].cents)[0];
  const k = await buy("cs_nr1", { pack: big, email: "nr1@x.com" });
  ok(await packOffered("nr1@x.com"), "control: an account billed in North Carolina is offered the method on a new balance");
  const t = await topUpOf("cs_nr1t", k.keyId, "nr1@x.com", { billing: NY });
  ok(t.status === "over_balance_cap" && t.refunded === true && sentTo("pi_cs_nr1t").length === 1 && (await recOf(k.keyId)).cryptoWithheld === "US-NY", `a top-up billed in New York that is refused (no room under the cap) is refunded as before and leaves the region's code on the balance (${t.status}, ${(await recOf(k.keyId)).cryptoWithheld})`);
  ok(!(await packOffered("nr1@x.com")), "a new balance for that account then withholds the method");
  const k2 = await buy("cs_nr2", { pack: big, email: "nr2@x.com" });
  const t2 = await topUpOf("cs_nr2t", k2.keyId, "nr2@x.com");
  ok(t2.status === "over_balance_cap" && !("cryptoWithheld" in (await recOf(k2.keyId))) && await packOffered("nr2@x.com"), "control: a refused top-up billed in North Carolina leaves no mark");
  // Only on a balance the signed-in buyer holds: another account's session never marks it.
  const k3 = await buy("cs_nr3", { email: "nr3@x.com" });
  const t3 = await cr.claim(session("cs_nr3t", { pack: SMALL, email: "stranger@x.com", meta: { credits_topup: k3.keyId, credits_account: "stranger@x.com" }, billing: NY }));
  ok(t3.status === "topup_refused" && !("cryptoWithheld" in (await recOf(k3.keyId))) && await packOffered("nr3@x.com"), `a top-up session of another account is refused and leaves no mark on the balance (${t3.status})`);
  // A refused USDC top-up billed there: the mark, and its refund still waits for approval.
  const k4 = await buy("cs_nr4", { pack: big, email: "nr4@x.com" });
  const t4 = await topUpOf("cs_nr4t", k4.keyId, "nr4@x.com", { billing: NY, charge: usdc(wallet(87)) });
  ok(t4.status === "over_balance_cap" && t4.refunded === false && t4.awaitingApproval === true && sentTo("pi_cs_nr4t").length === 0 && (await recOf(k4.keyId)).cryptoWithheld === "US-NY" && (await cr.refusalsAwaitingApproval()).includes("cs_nr4t"), "a refused USDC top-up billed there leaves the mark, and its refund still waits for approval");
  ok((await cr.approveRefusalRefund("cs_nr4t")).status === "refunded", "and is sent when approved");
}

// (5f) A ZIP code in New York inside another state's range, and a state code typed with periods.
{
  const at = (state, postal, country = "US") => cryptoWithheldRegionOfBilling({ country, state, postal });
  ok(at("US-NY", null) === "US-NY" && at("US-NY", "27601") === "US-NY", "a state written with its country is read as the state");
  ok(at(null, "06390") === "US-NY" && at(null, "06390-1234") === "US-NY" && at(null, " 06390 ") === "US-NY" && at("CT", "06390") === "US-NY" && cryptoWithheldRegionOfBilling({ country: "US", state: null, postal_code: "06390" }) === "US-NY", "ZIP code 06390 (Fishers Island, New York) reads as New York, with or without a state");
  ok(at(null, "06389") === null && at(null, "06391") === null && at("CT", "06101") === null && at(null, "06390", "CA") === null && at(null, "0639") === null, "control: the ZIP codes beside it, and the same digits in another country, read as before");
  ok(["N.Y.", "n.y.", "N. Y.", "N Y", "NY."].every((st) => at(st, null) === "US-NY"), "a state code typed with periods or a space reads as New York");
  ok(["N.J.", "NYC", "N.Y.C.", "New York City", "NYS", "Y.N."].every((st) => at(st, null) === null) && at("N.Y.", null, "CA") === null, "control: another state's code, a city, and the same letters in another country withhold nothing");
}

// (5g) The switch's line in the configuration reference says which checkout
// is read (the one the CDN places there), and that the mark is kept either way.
{
  const line = (/"CREDITS_CRYPTO": "([^"]*)"/.exec(readFileSync(new URL("../docs/configuration.json", import.meta.url), "utf8")) || [])[1] || "";
  const md = readFileSync(new URL("../docs/configuration.md", import.meta.url), "utf8");
  ok(/withheld on a checkout the CDN places in New York/.test(line) && !/started from New York/.test(line) && !/started from New York/.test(md) && md.includes("withheld on a checkout the CDN places in New York"), "the configuration reference says the method is withheld on a checkout the CDN places in New York, not on every one started there");
  ok(/leaves that state's code on its balance's record either way/.test(line) && /whatever this switch reads/.test(line) && !/\u2014/.test(line), "and that the top-up mark and the approval rule do not follow the switch");
}
ok((await cr.refundsOwedWord(0)) === "ok", "with every approval above made or marked, nothing is owed");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
