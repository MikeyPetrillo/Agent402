// Operator routes for the marketplaces: marking our own AWS Marketplace buys
// (and our own credits and card sales) internal, the free routing counts, and the referral gate (status, split
// legs, reconciliation and the by-hand settlement writes).
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { reconcileDays, referralReconciliation } from "../referral-reconcile.js";
import { awsMarkRequestOf, markAwsSalesInternal, markOwnSalesInternal, ownMarkRequestOf, privateRailSlugWindow } from "../sales-ledger.js";
import { freeRoutingUsage, referralAnswersByDay } from "../stats.js";
import { redactSecrets } from "../tools/redact.js";
import express from "express";

export function registerOperatorMarketplace(app, ctx) {
const { REFERRAL_BOOK, REFERRAL_GATE, REFERRAL_LEGS, REFERRAL_ROUTES, dropSurface, operatorAuthed, operatorHeavyLimited, operatorNotFound } = ctx;
// @inline-begin
// Our own AWS Marketplace buys booked as outside sales before their buyer was
// listed in AWS_MARKETPLACE_OWN_BUYERS: marked internal by payment id, or by a
// window of at most a day ({"from","to"} ISO times or ms). A dry run unless
// "apply": true. Works whether or not the gate is built (the rows stay).
app.post("/__operator/aws/mark-own-sales", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const out = await markAwsSalesInternal(awsMarkRequestOf(req.body));
    if (out.changed > 0) dropSurface("revenue:");
    res.json({ ok: true, ...out });
  } catch (e) { res.status(e?.statusCode === 400 ? 400 : 500).json({ error: e?.statusCode === 400 ? redactSecrets(e.message) : "the sales could not be marked" }); }
});
// Our own credits and card sales booked as outside sales before their key or
// email was listed (src/own-sales.js): credits rows by OWN_CREDITS_KEY_IDS,
// card rows by the {"paymentIds": ["pi_...", "in_..."]} the body names (a card
// row keeps no email). A preview unless "confirm": true; a marked row leaves
// every public figure, so the cached revenue, sales and proof answers go too.
app.post("/__operator/sales/mark-own", express.json({ limit: "16kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const out = await markOwnSalesInternal(ownMarkRequestOf(req.body));
    if (out.changed > 0) for (const p of ["revenue:", "sales:", "proof:"]) dropSurface(p);
    res.json({ ok: true, ...out });
  } catch (e) { res.status(e?.statusCode === 400 ? 400 : 500).json({ error: e?.statusCode === 400 ? redactSecrets(e.message) : "the sales could not be marked" }); }
});
// The referral gate's counters and its open settlements (operator only).
// How often the free routing surfaces answer: per surface, today, the last 7
// and 30 UTC days and all time (src/stats.js freeRoutingUsage). Counts only;
// never a query, a caller or a match. Operator only.
app.get("/__operator/free-routing.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(freeRoutingUsage());
});
app.get("/__operator/referral.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(REFERRAL_GATE
    ? { enabled: true, status: REFERRAL_GATE.statusWord(), routes: REFERRAL_GATE.slugs(), notServed: REFERRAL_ROUTES.refused, sinceBoot: REFERRAL_GATE.stats(), openTotal: REFERRAL_BOOK.list().length, openByState: REFERRAL_BOOK.counts(), bookWrites: REFERRAL_BOOK.writeStats(), droppedRefused: (({ count, evictedEarly, unresolved }) => ({ count, evictedEarly, unresolved }))(REFERRAL_BOOK.droppedRefused()), open: REFERRAL_BOOK.list().slice(0, 500), resolvedByHand: REFERRAL_BOOK.resolvedByHand().slice(-50), retiredAtCapacity: REFERRAL_BOOK.retiredAtCapacity().slice(-50), closedUnrecognized: REFERRAL_BOOK.closedUnrecognized().slice(-50), shortNet: REFERRAL_GATE.shortSales(), splitLegs: REFERRAL_LEGS ? REFERRAL_LEGS.view() : null }
    : { enabled: false });
});
// Per recipient address, the transfers the split contract made for our /ref
// sales in one UTC year (?year=, default this year), from the split legs each
// proven sale recorded (src/referral-legs.js). Operator only.
app.get("/__operator/referral-legs.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  if (!REFERRAL_LEGS) return res.json({ enabled: false });
  const thisYear = new Date().getUTCFullYear();
  const y = /^\d{4}$/.test(String(req.query?.year || "")) ? Number(req.query.year) : thisYear;
  try { res.json({ enabled: true, ...(await REFERRAL_LEGS.totals(y)), recorded: REFERRAL_LEGS.view() }); } catch (e) { res.status(503).json({ error: "the split records could not be read", detail: redactSecrets(String(e?.message || e)).slice(0, 160) }); }
});
// Read every recorded split's recipients against the sanctions list as it is
// now (the same pass the server runs as the list refreshes). Counts only.
app.post("/__operator/referral-legs/rescreen", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  if (!REFERRAL_LEGS) return res.json({ enabled: false });
  res.json({ enabled: true, ...(await REFERRAL_LEGS.rescreen()) });
});
// Per tool over one window (?days=, default 30, at most 90): the answers the
// referral copy served, the sales booked for it in the sales ledger (gross and
// net) and the entries the referral book holds (src/referral-reconcile.js).
// Operator only: the net never leaves it.
app.get("/__operator/referral-reconciliation.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const days = reconcileDays(req.query?.days);
    const now = Date.now();
    const since = now - days * 86_400_000;
    res.json(referralReconciliation({
      days, now,
      enabled: !!REFERRAL_GATE,
      slugs: REFERRAL_GATE ? REFERRAL_GATE.slugs() : [],
      served: referralAnswersByDay(new Date(since).toISOString().slice(0, 10), new Date(now).toISOString().slice(0, 10)),
      sales: privateRailSlugWindow("referral", since, now),
      open: REFERRAL_BOOK ? REFERRAL_BOOK.list() : [],
      sold: REFERRAL_BOOK ? REFERRAL_BOOK.soldMarks() : {},
    }));
  } catch (err) {
    res.status(500).json({ error: redactSecrets(String(err?.message || err)).slice(0, 200) });
  }
});
// An operator closes one open referral settlement by hand (a contradicted or
// flagged one, one nothing on chain can settle, a charged one whose answer the
// buyer does or does not have), with a note saying what was checked and an
// outcome: `refund` writes the refund debt at the gross behind the receipt
// proof (the automatic path's own writer, once), `delivered` and `dismissed`
// write none. Each is recorded with the outcome and the note.
app.post("/__operator/referral.json", express.json({ limit: "8kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  if (!REFERRAL_GATE) return res.status(409).json({ error: "the referral gate is off" });
  const { action, key, note, outcome } = req.body || {};
  const usage = 'pass {"action":"resolve","key":"<entry key>","note":"what was checked","outcome":"refund"|"delivered"|"dismissed"}, or {"action":"reopen","key":"<key of a closedUnrecognized record>","note":"what was checked"}, or {"action":"clear-short","slug":"<slug>","note":"what was checked"}, or {"action":"clear-example","slug":"<slug>","note":"what was checked"}, or {"action":"acknowledge","what":"retired"|"closed"|"dropped","note":"what was checked"}, or {"action":"resolve-many","state":"<entry state>","reason":"<recorded reason, optional>","outcome":"dismissed"|"delivered","note":"what was checked"}';
  // A record closed as unrecognized goes back to the open entries, where resolve works on it.
  // A slug's short-net record (and the stop it may carry) is cleared by hand.
  if (action === "clear-short") {
    try {
      const r = await REFERRAL_GATE.clearShortByHand(typeof req.body?.slug === "string" ? req.body.slug : "", { note: typeof note === "string" ? note : "" });
      return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
    } catch { return res.status(503).json({ error: "the settlement book could not be written" }); }
  }
  // A slug's oversized-example mark (its published example ended 413) is cleared by hand.
  if (action === "clear-example") {
    const r = REFERRAL_GATE.clearExampleByHand(typeof req.body?.slug === "string" ? req.body.slug : "", { note: typeof note === "string" ? note : "" });
    return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
  }
  if (action === "reopen") {
    try {
      const r = await REFERRAL_GATE.reopenByHand(typeof key === "string" ? key : "", { note: typeof note === "string" ? note : "" });
      return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
    } catch { return res.status(503).json({ error: "the settlement book could not be written" }); }
  }
  // The retired or closed records were read: the word stops naming them.
  if (action === "acknowledge") {
    try {
      const r = await REFERRAL_GATE.acknowledge(typeof req.body?.what === "string" ? req.body.what : "", { note: typeof note === "string" ? note : "" });
      return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
    } catch { return res.status(503).json({ error: "the settlement book could not be written" }); }
  }
  // Every open entry of one state (and one recorded reason), each recorded with the note.
  if (action === "resolve-many") {
    try {
      const r = await REFERRAL_GATE.resolveManyByHand({ state: req.body?.state, reason: req.body?.reason ?? null, outcome, note: typeof note === "string" ? note : "", max: req.body?.max });
      return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
    } catch { return res.status(503).json({ error: "the settlement book could not be written" }); }
  }
  if (action !== "resolve") return res.status(400).json({ error: usage });
  // The gate reads the outcome: one of the three, or left out (dismissed,
  // except on a charged, undelivered entry, where it must be named).
  try {
    const r = await REFERRAL_GATE.resolveByHand(typeof key === "string" ? key : "", { note: typeof note === "string" ? note : "", outcome: outcome ?? null });
    return res.status(r.ok ? 200 : 400).json({ ...r, status: REFERRAL_GATE.statusWord() });
  } catch { return res.status(503).json({ error: "the settlement book could not be written" }); }
});
// @inline-end
}
