// Operator routes for prepaid card credits: the status read and the
// dispute, refused-purchase, fraud-refund and disable writes. Registered
// inside the credits-on-sale branch of src/server.js, as before.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { redactSecrets } from "../tools/redact.js";
import express from "express";
import { creditsSalesByState } from "../sales-ledger.js";
import { creditsOpsSummary } from "../credits-ops-counts.js";
import { creditsKeyWatchStatus } from "../credits-key-watch.js";
import { flushSignInRecord, noteSignInEvent } from "../sign-in-record.js";

export function registerOperatorCredits(app, ctx) {
const { _credits, operatorAuthed, operatorNotFound, operatorActorOf = () => null, creditsAccountOf = () => null, mcpOAuthOf = () => null } = ctx;
// @inline-begin
  app.get("/__operator/credits.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store").json({ ...(await _credits.status()), keyAttempts: _credits.badKeyStats(), refusalsToRefund: await _credits.refusalsToRefund(), refusalsAwaitingApproval: await _credits.refusalsAwaitingApproval(), refundRequestsOwed: await _credits.refundRequestsOwed(), handRefundsOwed: await _credits.handRefundsOwed(), refundApprovalsOwed: await _credits.refundApprovalsOwed(), fraudReviews: await _credits.fraudReviews(), disputesToReview: await _credits.disputesToReview(), salesByState: creditsSalesByState(), counts: await creditsOpsSummary(), keyWatch: creditsKeyWatchStatus() });
  });
  // After reading a dispute's outcome in Stripe (one closed with a status
  // neither won nor lost, listed as disputesToReview): records it, lost takes
  // that payment off the balance, and clears it from creditsRefunds.
  // Body { keyId, paymentIntent, outcome: "won" | "lost" }.
  app.post("/__operator/credits/dispute-reviewed", express.json(), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const keyId = String(req.body?.keyId || ""), pi = String(req.body?.paymentIntent || ""), outcome = String(req.body?.outcome || "");
    if (!/^[0-9a-f]{12}$/.test(keyId) || !/^pi_[A-Za-z0-9_]+$/.test(pi) || (outcome !== "won" && outcome !== "lost")) return res.status(400).json({ error: "keyId (12-character key id), paymentIntent (pi_...) and outcome (won or lost) are required" });
    try {
      const done = await _credits.resolveDispute(keyId, pi, outcome);
      if (!done) return res.status(404).json({ error: "no dispute on that key and payment is waiting for review" });
      res.json({ ok: true, keyId, paymentIntent: pi, outcome });
    } catch (e) { res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
  });
  // After refunding a refused purchase by hand in Stripe: clears it from
  // creditsRefunds. Body { session: "cs_..." }.
  app.post("/__operator/credits/refusal-refunded", express.json(), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const s = String(req.body?.session || "");
    if (!/^cs_[A-Za-z0-9_]+$/.test(s)) return res.status(400).json({ error: "session must be a Checkout session id (cs_...)" });
    if (!(await _credits.refusalsToRefund()).includes(s)) return res.status(404).json({ error: "that session is not awaiting a refund" });
    await _credits.markRefusalRefunded(s);
    res.json({ ok: true, session: s });
  });
  // What an approved refund of a refused purchase answers when nothing was sent.
  const REFUSAL_REFUND_NOTES = Object.freeze({
    blocked: "the paying wallet is on a sanctions list: held as blocked property, nothing sent",
    unscreened: "the paying wallet could not be screened (the list is not loaded, or the address cannot be read): nothing sent, it stays owed",
    unread: "the payment could not be read at Stripe: nothing sent, it stays owed",
    no_payment: "the session names no payment: nothing to send",
    not_stablecoin: "that payment was not made in stablecoins: refund it in Stripe, then mark it on POST /__operator/credits/refusal-refunded",
    in_progress: "an approval of that session is already running",
    failed: "Stripe did not take the refund this request asked for, and this request sent nothing: the session stays owed unless another approval of it sent the refund (refusalsToRefund on GET /__operator/credits.json lists it while it is owed)",
  });
  // The HTTP status of an approval's answer, live or not.
  const refusalRefundCode = (status) => (status === "refunded" || status === "blocked" || status === "listed" ? 200 : status === "not_listed" ? 404 : status === "invalid" ? 400 : 409);
  // Approve the refund of a refused purchase that was paid in stablecoins
  // (listed as refusalsAwaitingApproval, or owed after a send that could not
  // be made): the server never sends one by itself. The paying wallet is
  // screened again, then Stripe returns the payment to it. Body
  // { session: "cs_...", live: true }; without live it answers what waits
  // and sends nothing, from the lookup the live call makes
  // (refusalRefundPreview): a session the live call would refuse (a card
  // payment, one that cannot be read or screened) is refused the same way,
  // with the same status and note. A card payment's owed refund is still made
  // in Stripe and marked above. A refund Stripe took and has not finished
  // answers `refundStatus` (pending or requires_action) beside refunded.
  app.post("/__operator/credits/refusal-refund", express.json({ limit: "4kb" }), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    const s = String(req.body?.session || "");
    if (!/^cs_[A-Za-z0-9_]+$/.test(s)) return res.status(400).json({ error: "session must be a Checkout session id (cs_...)" });
    try {
      if (!(await _credits.refusalsToRefund()).includes(s)) return res.status(404).json({ error: "that session is not awaiting a refund" });
      if (req.body?.live !== true) {
        const p = await _credits.refusalRefundPreview(s);
        if (p.status === "not_listed") return res.status(404).json({ error: "that session is not awaiting a refund" });
        if (p.status !== "listed") return res.status(refusalRefundCode(p.status)).json({ ok: false, live: false, ...p, ...(REFUSAL_REFUND_NOTES[p.status] ? { note: REFUSAL_REFUND_NOTES[p.status] } : {}) });
        return res.json({ ok: true, live: false, session: s, awaitingApproval: p.awaitingApproval, note: p.screen === "listed" ? 'nothing was sent: the paying wallet is on a sanctions list, so {"live": true} holds this payment as blocked property and sends nothing' : 'nothing was sent: pass {"live": true} to approve and send this refund' });
      }
      const r = await _credits.approveRefusalRefund(s);
      res.status(refusalRefundCode(r.status)).json({ ok: r.status === "refunded", live: true, ...r, ...(REFUSAL_REFUND_NOTES[r.status] ? { note: REFUSAL_REFUND_NOTES[r.status] } : r.refundStatus ? { note: `Stripe took the refund and reads it ${r.refundStatus}, not succeeded: the session is recorded refunded and nothing here follows it, so read the refund in Stripe until it has succeeded` } : {}) });
    } catch (e) { res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
  });
  // Approve a requested refund that waits for approval because a payment it
  // draws on was made in stablecoins (listed as refundApprovalsOwed): the
  // request is sent again under this approval, each part read and its wallet
  // screened as on every send. Body { keyId, live: true }; without live it
  // answers what waits and sends nothing, from the same lookup the live call
  // makes (refundApprovalPreview): a key with no unfinished refund request is
  // a 404 either way, and one a fraud warning froze before any request is
  // approved on POST /__operator/credits/fraud-refund.
  app.post("/__operator/credits/refund-approve", express.json({ limit: "4kb" }), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    const keyId = String(req.body?.keyId || "");
    if (!/^[0-9a-f]{12}$/.test(keyId)) return res.status(400).json({ error: "keyId must be a 12-character key id" });
    try {
      const NOT_LISTED = "no refund request on that key is unfinished; a key a fraud warning froze before any request is approved on POST /__operator/credits/fraud-refund";
      if (req.body?.live !== true) {
        const p = await _credits.refundApprovalPreview(keyId);
        if (p.status === "blocked") return res.json({ ok: false, live: false, keyId, status: "blocked", note: "nothing is sent from this key: a wallet that paid into it is on a sanctions list" });
        if (p.status !== "listed") return res.status(404).json({ ok: false, live: false, status: "not_listed", error: NOT_LISTED });
        return res.json({ ok: true, live: false, keyId, awaitingApproval: p.awaitingApproval, ...(p.awaitingApproval ? { awaitingUsd: p.awaitingUsd, since: p.since } : {}), note: 'nothing was sent: pass {"live": true} to approve and send this refund' });
      }
      const r = await _credits.approveRefundRequest(keyId);
      const missing = r.status === "not_listed" || r.status === "unknown";
      res.status(r.status === "refunded" || r.status === "blocked" ? 200 : r.status === "pending" ? 202 : missing ? 404 : 409).json({ ok: r.status === "refunded" || r.status === "pending", live: true, ...r, ...(missing ? { error: NOT_LISTED } : {}) });
    } catch (e) { res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
  });
  // Approve the refund an early fraud warning left owed on a frozen key (one
  // the card refund made without review did not send: switched off, over its day total, or
  // spanning other payments). Body { keyId }. The card shares are sent as
  // before. A share paid in stablecoins is sent only with { live: true }, the
  // rule of the two approval routes above: without it that share is held as
  // waiting for approval, nothing of it is sent, and the answer says so.
  app.post("/__operator/credits/fraud-refund", express.json(), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const keyId = String(req.body?.keyId || "");
    if (!/^[0-9a-f]{12}$/.test(keyId)) return res.status(400).json({ error: "keyId must be a 12-character key id" });
    try {
      const r = await _credits.approveFraudRefund(keyId, { live: req.body?.live === true });
      res.json({ ...r, ...(r?.awaitingApproval === true ? { note: 'the share paid in USDC was not sent: send this request again with {"live": true} to approve and send it' } : {}) });
    }
    catch (e) { res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
  });
  app.post("/__operator/credits/disable", express.json(), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const { keyId, disabled = true } = req.body || {};
    res.json({ ok: await _credits.setDisabled(String(keyId || ""), !!disabled) });
  });
  // End one buyer's access: every connector grant of the account (on any of
  // its keys) and every balance page session, with the codes and links already
  // mailed to it. The keys keep working and the balance is untouched: the
  // buyer signs in again. To stop the keys too, disable each one above. Body
  // { keyId } (any key of the account) or { email }; the answer names neither.
  // Kept in the sign-in record (account-access-ended, under a digest of the
  // email, with the operator credential's name) beside each grant's own row.
  app.post("/__operator/credits/end-access", express.json({ limit: "4kb" }), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "private, no-store");
    const { keyId, email: named } = req.body || {};
    if ((keyId === undefined) === (named === undefined) || (keyId !== undefined && !/^[0-9a-f]{12}$/.test(String(keyId))) || (named !== undefined && (typeof named !== "string" || !named.includes("@") || named.length > 254))) return res.status(400).json({ error: "send one of keyId (12-character key id) or email" });
    const account = creditsAccountOf(), oauth = mcpOAuthOf();
    if (!account) return res.status(503).json({ error: "the balance page store is not loaded on this server; nothing was ended" });
    try {
      const email = named ?? await _credits.accountEmailOfKeyId(String(keyId));
      if (!email) return res.status(404).json({ error: "no account with that key id" });
      const grantsEnded = oauth ? await oauth.endAllForEmail(email) : 0;
      const sessionsEnded = await account.endSessionsFor(email);
      noteSignInEvent("account-access-ended", { subject: `email:${email}`, reason: operatorActorOf(req) });
      const recorded = (await flushSignInRecord()).ok === true;
      res.json({ ok: true, grantsEnded, sessionsEnded, recorded });
    } catch (e) { res.status(503).json({ error: `a store did not answer, so some access may still be open; send it again: ${redactSecrets(String(e?.message || e)).slice(0, 160)}` }); }
  });
// @inline-end
}
