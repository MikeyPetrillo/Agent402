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
import { flushSignInRecord, noteSignInEvent } from "../sign-in-record.js";

export function registerOperatorCredits(app, ctx) {
const { _credits, operatorAuthed, operatorNotFound, operatorActorOf = () => null, creditsAccountOf = () => null, mcpOAuthOf = () => null } = ctx;
// @inline-begin
  app.get("/__operator/credits.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store").json({ ...(await _credits.status()), keyAttempts: _credits.badKeyStats(), refusalsToRefund: await _credits.refusalsToRefund(), refundRequestsOwed: await _credits.refundRequestsOwed(), fraudReviews: await _credits.fraudReviews(), disputesToReview: await _credits.disputesToReview(), salesByState: creditsSalesByState(), counts: await creditsOpsSummary() });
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
  // Approve the refund an early fraud warning left owed on a frozen key (one
  // the card refund made without review did not send: switched off, over its day total, or
  // spanning other payments). Body { keyId }.
  app.post("/__operator/credits/fraud-refund", express.json(), async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const keyId = String(req.body?.keyId || "");
    if (!/^[0-9a-f]{12}$/.test(keyId)) return res.status(400).json({ error: "keyId must be a 12-character key id" });
    try { res.json(await _credits.approveFraudRefund(keyId)); }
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
