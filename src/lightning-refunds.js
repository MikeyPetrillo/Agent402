// Lightning refunds: repaid in sats, on the buyer's claim, by a person.
//
// A Lightning payment names no payer, so an owed row on this rail (network
// "lightning", keyed on the payment hash) cannot be repaid until its buyer
// says where. The buyer proves the payment with its preimage (only its
// sha256 is matched; the preimage is never stored or echoed), proves the 402
// was its own with `offerProof`, and gives a BOLT11 invoice for the sats it paid:
//   POST /api/lightning/refund-claim { preimage, offerProof, invoice }
//   GET  /api/lightning/refund-claim?paymentHash=<hex>   (status, no secrets)
// Every node that forwards a payment learns its preimage, so the preimage alone
// claims nothing. `offerProof` is what the 402 gave its buyer over https, on
// whichever wire it paid (OFFER_PROOF): each is made with MPP_SECRET_KEY and is
// in neither the invoice nor the Lightning payment. No answer of ours repeats it.
// The refund run (scripts/refund-run.js, family "lightning", human-run) sends
// each claimed row through the operator route below, inside the run's caps:
//   POST /__operator/lightning/refund-send { id, dryRun, claimed }
// which claims the row (owed -> sending, one winner), pays the claimed invoice
// from the receive wallet under an idempotency key per row, and marks it paid
// with the send's own preimage as the outbound proof. With `claimed: true`
// the caller (the refund run) has already moved the row to sending and marks
// it paid itself: the route only sends, and answers the proof. A send that fails puts
// the row back to owed; one whose outcome is not known stays `sending` for a
// person to check (the same rule as every other rail).
//
// The claim window (src/lightning-claim-window.js, stated on /terms): an owed
// row records when the wait for its buyer's claim ends (claimBy). An hourly
// sweep moves an owed row past it that nobody claimed (refundAwaitsBuyerClaim)
// to `unclaimed`: held on our books as unclaimed property (src/refund-dormancy.js
// reports it), never kept, never sent by a run, and read by no refund alarm
// word. The window ends the wait, never the right: a valid claim after it is
// accepted as before and moves the row back to owed (reopenUnclaimed), until
// the row is remitted to the state; only a remitted row refuses a claim, and
// its answer says where to claim it. A row with a live claimed invoice is ours
// to send and stays owed.
//
// A HELD payment (its proof was refused by the region block,
// src/lightning-hold.js) is never claimed, planned or sent: the claim answers
// 409 `refund: "held"`, the status read says held (the refund run reads it and
// leaves the row out), and the send route refuses it. The operator lists them:
//   GET /__operator/lightning/held.json?limit=<n>
import { createHmac } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import express from "express";
import { decodeBolt11, paymentHashOfPreimage } from "./bolt11.js";
import { isHeldRow } from "./lightning-invoices.js";
import { signingHalted } from "./signing-halt.js";
import { l402RootKey, verifyL402Macaroon } from "./l402.js";
import { LIGHTNING_CLAIM_DAYS } from "./lightning-claim-window.js";

/** What a buyer sends as `offerProof`, by the wire it paid on. */
export const OFFER_PROOF = Object.freeze({
  mpp: "the id of the Payment challenge you paid",
  lnbtc: "extra.refundToken of the accepts entry you paid",
  l402: "the macaroon you paid with",
});
export const ANY_OFFER_PROOF = `${OFFER_PROOF.mpp} (MPP), ${OFFER_PROOF.lnbtc} (x402) or ${OFFER_PROOF.l402} (L402)`;

/** The refund token an lnbtc offer carries: keyed on the payment hash, never stored. */
export function lightningRefundToken(paymentHash, secret = process.env.MPP_SECRET_KEY || "") {
  return createHmac("sha256", l402RootKey(secret)).update(`lightning-refund:${paymentHash}`).digest("base64url");
}

/** True when `proof` is a value this server gave only the buyer of this invoice. */
export function offerProofMatches(proof, row, secret = process.env.MPP_SECRET_KEY || "") {
  if (!secret || typeof proof !== "string" || !proof || proof.length > 6000) return false;
  const digest = (v) => createHmac("sha256", secret).update(v).digest();
  const same = (want) => typeof want === "string" && want !== "" && secretEqual(digest(proof), digest(want));
  if (same(row.challengeId) || same(lightningRefundToken(row.paymentHash, secret))) return true;
  // The macaroon's own expiry ends its use as a payment, not the claim (now: 0).
  const m = verifyL402Macaroon(proof, { rootKey: l402RootKey(secret), now: 0 });
  return m.ok && m.paymentHash === row.paymentHash;
}

/** The answer for a held payment (a proof the region block refused): never repaid without a person's decision. */
const HELD_BODY = (hash) => ({ error: "this payment is held and is not repaid without a person's decision", paymentHash: hash, refund: "held" });

/** Where a remitted refund is claimed: the state program it was paid to
 *  (src/refund-dormancy.js: North Carolina, the holder's home state). */
export const UNCLAIMED_PROPERTY_PROGRAM = Object.freeze({ name: "North Carolina Unclaimed Property Program", url: "https://www.nccash.com" });
/** The answer for a claim on a refund already reported and paid to the state. */
const REMITTED_BODY = (hash) => ({ error: `this refund was reported and paid to the ${UNCLAIMED_PROPERTY_PROGRAM.name} as unclaimed property; claim it from that program at ${UNCLAIMED_PROPERTY_PROGRAM.url}`, paymentHash: hash, refund: "remitted", claimFrom: UNCLAIMED_PROPERTY_PROGRAM.url });
const claimByField = (debt) => (Number(debt?.claimBy) > 0 ? { claimBy: new Date(Number(debt.claimBy)).toISOString() } : {});

/** Move owed Lightning refunds whose claim window ended, and that wait on a
 *  claim nobody made (refundAwaitsBuyerClaim), to `unclaimed`. `pastClaim`
 *  lists the owed rows past their claimBy ([{ id, evidence }], src/refund-ledger.js
 *  lightningPastClaim); `markUnclaimed(id, now)` moves one. A row the claim
 *  store does not hold, or one with a live claimed invoice or held, is left
 *  owed. Never throws. */
export async function sweepUnclaimedLightningRefunds({ store, pastClaim, markUnclaimed, reopenUnclaimed = null, now = Date.now() }) {
  try {
    const rows = pastClaim({ now }) || [];
    if (!rows.length) return { checked: 0, moved: 0 };
    const claimRows = new Map((await store.getMany(rows.map((r) => String(r.evidence).toLowerCase()))).map((c) => [c.paymentHash, c]));
    let moved = 0;
    for (const r of rows) {
      const c = claimRows.get(String(r.evidence).toLowerCase());
      if (!c || !refundAwaitsBuyerClaim(c, now)) continue;
      // The claim store's row is closed first, in one conditional update that
      // holds only while the invoice on file is still the one judged above: a
      // claim that saved an invoice since wins and the refund stays owed; once
      // closed, only a judged claim saves one, reopening the window in the
      // same update (setRefundInvoice `reopen`).
      if ((await store.closeRefundClaim(c.paymentHash, c.refundInvoice ?? null, now)) !== true) continue;
      if ((await markUnclaimed(r.id, now)) !== true) continue;
      // A claim that reopened the window between the close and the move keeps
      // its refund owed: the move is undone (the claim also undoes it itself).
      const later = await store.get(c.paymentHash);
      if (!later || later.refundClosedAt == null || (later.refundInvoice ?? null) !== (c.refundInvoice ?? null)) {
        if (typeof reopenUnclaimed === "function") await reopenUnclaimed(r.id);
        continue;
      }
      moved++;
    }
    return { checked: rows.length, moved };
  } catch { return { checked: 0, moved: 0, failed: true }; }
}

/** True when an owed Lightning refund is waiting on its buyer: the payment's
 *  row is on file, not held, and carries no refund invoice the run could pay
 *  (none claimed, or the claimed one has expired and the buyer may claim
 *  again). A held row (a person's decision) and a row with a live claimed
 *  invoice (our send) are ours to act on. */
export function refundAwaitsBuyerClaim(row, now = Date.now()) {
  if (!row || isHeldRow(row)) return false;
  if (!row.refundInvoice) return true;
  const d = decodeBolt11(String(row.refundInvoice));
  return !!d && (d.timestamp + d.expirySeconds) * 1000 <= now;
}

/** The payment hashes, of those given, whose refund waits on the buyer's claim
 *  (refundAwaitsBuyerClaim), read from the claim store in one read. A hash the
 *  store does not hold is not in the set: an unknown row stays overdue. */
export async function refundsAwaitingClaim({ store, hashes, now = Date.now() }) {
  const list = Array.isArray(hashes) ? hashes.map((h) => String(h).toLowerCase()) : [];
  if (!store || !list.length) return new Set();
  const rows = await store.getMany(list);
  return new Set(rows.filter((r) => refundAwaitsBuyerClaim(r, now)).map((r) => r.paymentHash));
}

/** Most a refund send may pay in routing fees, in sats (LIGHTNING_REFUND_MAX_FEE_SATS, default 30, 0..1000). */
export function refundMaxFeeSats(env = process.env) {
  const n = Number(env.LIGHTNING_REFUND_MAX_FEE_SATS);
  return Number.isFinite(n) && String(env.LIGHTNING_REFUND_MAX_FEE_SATS ?? "").trim() !== "" ? Math.min(1000, Math.max(0, Math.round(n))) : 30;
}

/** Judge a refund claim. Pure apart from the reads it is given. */
export async function judgeRefundClaim({ preimage, offerProof, invoice }, { store, refundByEvidence, network, reopenUnclaimed = null, now = Date.now(), secret = process.env.MPP_SECRET_KEY || "" }) {
  const hash = paymentHashOfPreimage(typeof preimage === "string" ? preimage : "");
  if (!hash) return { status: 400, body: { error: "preimage must be the 64 lowercase hexadecimal characters your wallet returned when it paid" } };
  const row = await store.get(hash);
  if (isHeldRow(row)) return { status: 409, body: HELD_BODY(hash) };
  const debt = refundByEvidence(hash);
  if (!row || !debt) return { status: 404, body: { error: "no refund is owed for this payment", paymentHash: hash } };
  if (!offerProofMatches(offerProof, row, secret)) return { status: 403, body: { error: `offerProof must be ${ANY_OFFER_PROOF}; the preimage alone does not claim a refund`, paymentHash: hash } };
  if (debt.status === "remitted") return { status: 409, body: REMITTED_BODY(hash) };
  // Past the claim window the claim is judged as before (the window ends only the wait).
  if (debt.status !== "owed" && debt.status !== "unclaimed") return { status: 409, body: { error: `this refund is ${debt.status}`, paymentHash: hash, refund: debt.status } };
  const d = decodeBolt11(typeof invoice === "string" ? invoice.trim() : "");
  if (!d) return { status: 400, body: { error: "invoice must be a signed BOLT11 Lightning invoice" } };
  if (d.network !== network) return { status: 400, body: { error: `the invoice is not for this server's Lightning network (${network})` } };
  if (d.amountMsat !== null && d.amountMsat !== BigInt(row.sats) * 1000n) return { status: 400, body: { error: `the invoice must be for exactly ${row.sats} sats (or carry no amount)`, sats: row.sats } };
  if ((d.timestamp + d.expirySeconds) * 1000 < now + 24 * 3600_000) return { status: 400, body: { error: "the invoice must stay payable for at least 24 hours (the refund is paid to it later)" } };
  if (d.paymentHash === hash) return { status: 400, body: { error: "that is the invoice you paid, not one to be paid" } };
  // An earlier claim whose invoice has since expired may be replaced.
  const prior = row.refundInvoice ? decodeBolt11(row.refundInvoice) : null;
  const priorLive = prior && (prior.timestamp + prior.expirySeconds) * 1000 > now;
  const reopen = async (id) => typeof reopenUnclaimed === "function" && (await reopenUnclaimed(id)) === true;
  const RETRY = { status: 503, body: { error: "the refund ledger did not answer; retry shortly", paymentHash: hash } };
  if (row.refundInvoice && priorLive) {
    // A claim whose invoice landed while its ledger row could not be reopened: the retry reopens it.
    if (debt.status === "unclaimed") await reopen(debt.id);
    return { status: 409, body: { error: "a refund invoice is already on file for this payment", paymentHash: hash } };
  }
  // An unclaimed row is owed again before the invoice is kept: a reopened row
  // whose invoice did not land waits on a claim and the sweep moves it back.
  if (debt.status === "unclaimed" && !(await reopen(debt.id))) return refundByEvidence(hash)?.status === "remitted" ? { status: 409, body: REMITTED_BODY(hash) } : RETRY;
  // The save reopens a claim window the sweep closed (atomically, in the claim
  // store's row), so a claim racing the sweep is never refused for it.
  const saved = await store.setRefundInvoice(hash, invoice.trim(), now, { replace: !!row.refundInvoice, reopen: true });
  if (!saved) return { status: 409, body: { error: "a refund invoice is already on file for this payment", paymentHash: hash } };
  // The sweep may have moved the ledger row to unclaimed between the reads
  // above and the save: the kept invoice makes it owed again, never both.
  if (refundByEvidence(hash)?.status === "unclaimed" && !(await reopen(debt.id))) return RETRY;
  return { status: 200, body: { claimed: true, paymentHash: hash, sats: row.sats, refund: "owed", ...claimByField(debt), note: "Refunds are paid in sats to this invoice." } };
}

/**
 * Pay one claimed Lightning refund row. { status, body }. `dryRun` checks
 * everything and sends nothing.
 */
export async function sendLightningRefund({ id, dryRun = false, claimed: preClaimed = false }, { store, wallet, listRefunds, claimRefundForSend, markRefundPaid, releaseStuckSend, now = Date.now() }) {
  const row = (listRefunds({ status: preClaimed ? "sending" : "owed", limit: 5000 }) || []).find((r) => Number(r.id) === Number(id));
  if (!row) return { status: 404, body: { error: `no ${preClaimed ? "sending" : "owed"} row with that id` } };
  if (row.network !== "lightning") return { status: 400, body: { error: "not a Lightning row" } };
  const inv = await store.get(String(row.evidence || "").toLowerCase());
  if (isHeldRow(inv)) return { status: 409, body: { ...HELD_BODY(inv.paymentHash), id: row.id } };
  if (!inv?.refundInvoice) return { status: 409, body: { error: "the buyer has not claimed this refund yet (no refund invoice on file)" } };
  const d = decodeBolt11(inv.refundInvoice);
  if (!d || (d.timestamp + d.expirySeconds) * 1000 <= now) return { status: 409, body: { error: "the claimed refund invoice has expired; the buyer may claim again" } };
  if (d.amountMsat !== null && d.amountMsat !== BigInt(inv.sats) * 1000n) return { status: 409, body: { error: "the claimed invoice's amount does not match the sats paid" } };
  if (dryRun) return { status: 200, body: { dryRun: true, id: row.id, sats: inv.sats, maxFeeSats: refundMaxFeeSats() } };
  // The emergency stop (src/signing-halt.js), before the row is claimed. A row
  // the refund run claimed itself is handed back by its own release.
  if (signingHalted()) return { status: 503, body: { error: "outbound signing is halted on this server; nothing was sent", id: row.id, nothingSent: true } };
  if (!wallet) return { status: 503, body: { error: "the Lightning wallet is not loaded" } };
  const claimed = preClaimed || await claimRefundForSend(row.id, "lightning refund send");
  if (!claimed) return { status: 409, body: { error: "the row is no longer owed (another send claimed it)" } };
  let r;
  try { r = await wallet.payInvoice({ invoice: inv.refundInvoice, maxFeeSats: refundMaxFeeSats(), idempotencyKey: `refund:${row.id}:${inv.paymentHash}`, ...(d.amountMsat === null ? { amountSats: inv.sats } : {}) }); }
  catch { return { status: 502, body: { error: "the send's outcome is not known; the row stays sending for a person to check", id: row.id, refund: "sending" } }; }
  if (r?.status === "paid") {
    const proof = r.preimage || r.id || "lightning-paid";
    if (preClaimed) return { status: 200, body: { paid: true, id: row.id, sats: inv.sats, proof } };
    await markRefundPaid(row.id, proof, `paid ${inv.sats} sats over Lightning`);
    return { status: 200, body: { paid: true, id: row.id, sats: inv.sats } };
  }
  if (r?.status === "failed") {
    if (preClaimed) return { status: 502, body: { error: "the send failed; nothing was sent", id: row.id, nothingSent: true } };
    await releaseStuckSend(row.id, "lightning refund send failed; nothing sent");
    return { status: 502, body: { error: "the send failed; nothing was sent and the row is owed again", id: row.id, refund: "owed" } };
  }
  return { status: 202, body: { pending: true, id: row.id, refund: "sending", note: "the send is in flight; check it before releasing the row" } };
}

/** Register the claim routes and the operator send route. */
export function mountLightningRefunds(app, { enabled = () => true, store: storeOf, walletOf, network: networkOf, refundByEvidence, listRefunds, claimRefundForSend, markRefundPaid, releaseStuckSend, operatorAuthed, operatorNotFound, limiter = null, pastClaim = null, markUnclaimed = null, reopenUnclaimed = null, sweepEveryMs = 3600_000 }) {
  const store = new Proxy({}, { get: (_t, k) => { const s = storeOf(); const v = s[k]; return typeof v === "function" ? v.bind(s) : v; } });
  // The claim window's sweep: hourly while Lightning is on (a minute after boot first).
  if (pastClaim && markUnclaimed && sweepEveryMs > 0) {
    const sweep = () => { if (enabled()) sweepUnclaimedLightningRefunds({ store, pastClaim, markUnclaimed, reopenUnclaimed }).then((r) => { if (r.moved) console.log(`[lightning] ${r.moved} owed refund(s) past the ${LIGHTNING_CLAIM_DAYS}-day claim window moved to unclaimed`); }); };
    setTimeout(sweep, 60_000).unref?.();
    setInterval(sweep, sweepEveryMs).unref?.();
  }
  app.post("/api/lightning/refund-claim", express.json({ limit: "8kb" }), async (req, res, next) => {
    if (!enabled()) return next();
    if (limiter && !limiter(req, res)) return;
    const network = networkOf();
    try {
      const r = await judgeRefundClaim(req.body || {}, { store, refundByEvidence, network, reopenUnclaimed });
      return res.status(r.status).set("Cache-Control", "no-store").json(r.body);
    } catch { return res.status(503).json({ error: "the refund store did not answer; retry shortly" }); }
  });
  app.get("/api/lightning/refund-claim", async (req, res, next) => {
    if (!enabled()) return next();
    const h = String(req.query.paymentHash || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) return res.status(400).json({ error: "paymentHash must be 64 hexadecimal characters" });
    let inv = null;
    try { inv = await store.get(h); } catch { /* status stays readable */ }
    if (isHeldRow(inv)) return res.set("Cache-Control", "no-store").json({ paymentHash: h, refund: "held", held: true, claimed: false });
    const debt = refundByEvidence(h);
    if (!debt) return res.status(404).set("Cache-Control", "no-store").json({ paymentHash: h, refund: "none" });
    return res.set("Cache-Control", "no-store").json({ paymentHash: h, refund: debt.status, claimed: !!inv?.refundInvoice, ...(debt.status === "owed" || debt.status === "unclaimed" ? claimByField(debt) : {}), ...(debt.status === "remitted" ? { claimFrom: UNCLAIMED_PROPERTY_PROGRAM.url } : {}) });
  });
  app.get("/__operator/lightning/held.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    if (!enabled()) return res.status(404).json({ error: "Lightning is not on for this server" });
    let rows;
    try { rows = await store.held(Number(req.query.limit) || 200); }
    catch { return res.status(503).set("Cache-Control", "private, no-store").json({ error: "the invoice store did not answer" }); }
    const held = rows.map((r) => ({ paymentHash: r.paymentHash, sats: r.sats, usdQuote: r.usdQuote, slug: r.slug, route: r.route, reason: String(r.outcome || "").replace(/^held:/, ""), country: r.country, heldAt: r.heldAt, createdAt: r.createdAt }));
    return res.set("Cache-Control", "private, no-store").set("Vary", "X-Operator-Token").json({ held, count: held.length, note: "Held payments are never repaid without a person's decision; a person decides each one." });
  });
  app.post("/__operator/lightning/refund-send", express.json({ limit: "4kb" }), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    if (!enabled()) return res.status(404).json({ error: "Lightning is not on for this server" });
    if (req.body && "dryRun" in req.body && typeof req.body.dryRun !== "boolean") return res.status(400).json({ error: "dryRun must be a JSON boolean" });
    const r = await sendLightningRefund({ id: req.body?.id, dryRun: req.body?.dryRun === true, claimed: req.body?.claimed === true }, { store, wallet: await walletOf(), listRefunds, claimRefundForSend, markRefundPaid, releaseStuckSend });
    return res.status(r.status).set("Cache-Control", "private, no-store").json(r.body);
  });
}
