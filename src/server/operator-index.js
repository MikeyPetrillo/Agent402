// Operator index routes: seller removal, seeding and restore, seller
// evidence and registrations, sanctions events, payment refusals, ledger
// retention and refund updates.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every limiter and environment read happens, in the same order as before.
// The moved lines keep their indentation, so every handler keeps its source
// text; scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { REFUSALS_READ_MAX, paymentRefusalsStatus, paymentRefusalsView, refusalFiltersOf } from "../payment-refusals.js";
import { REMOVED_ORIGIN_ERROR, isRemovedOrigin, listRemovedOrigins, registerOrigin, removalPreview, removeOrigin, removeSellerRoute, restoreOrigin, unreadRegistrationRows, dropUnreadRegistrationRows, submissionSlotStatus, validateOriginInput } from "../x402-index.js";
import { clampFields, partialFields } from "../partial-answer.js";
import express from "express";
import { getSellerRegistrations } from "../stats.js";
import { ledgerRetentionStatus } from "../ledger-retention.js";
import { markSanctionsEventsFiled, recordSanctionsEvent, sanctionsEventsOperatorView, sanctionsReportStatus } from "../sanctions-events.js";
import { redactSecrets } from "../tools/redact.js";
import { signingHalted } from "../signing-halt.js";
import { refundTotals } from "../refund-ledger.js";
import { sanctionedRegionsView, sanctionsReportWord } from "../sanctioned-regions.js";

export function registerOperatorIndex(app, ctx) {
const { BASE_URL, operatorAuthed, operatorDossier, operatorHeavyLimited, operatorLedgerLimited, operatorNotFound, creditsStore, creditsJobs } = ctx;
// @inline-begin
// Remove ONE seller origin from the index and the router, permanently (until
// restored). Exact origin only - no name matching, no wildcards - so a typo
// cannot take out a neighbour. Restore only lifts the block; how the origin
// comes back depends on where the index knew it from (`returnsBy`): a seed or
// a registry listing returns by itself, an owner's submission when the owner
// registers again. `dryRun: true` answers the same reading and removes nothing.
app.post("/__operator/sellers/remove", express.json(), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  // A preview typed as "true" or 1 must not remove: only a JSON boolean is read.
  if (req.body && "dryRun" in req.body && typeof req.body.dryRun !== "boolean") return res.status(400).json({ error: "dryRun must be true or false (a JSON boolean); nothing was removed" });
  if (req.body?.dryRun === true) {
    const p = removalPreview(req.body?.origin);
    if (p.error) return res.status(400).json({ error: p.error });
    return res.set("Cache-Control", "no-store").json({ dryRun: true, ...p, removed: false, alreadyRemoved: p.removed });
  }
  const r = removeOrigin(req.body?.origin, { note: typeof req.body?.note === "string" ? req.body.note : "" });
  if (r.error) return res.status(400).json({ error: r.error });
  res.set("Cache-Control", "no-store").json({ removed: true, origin: r.origin, removedAt: r.removedAt, knownFrom: r.knownFrom, returnsBy: r.returnsBy, afterRestore: r.afterRestore });
});
// Remove ONE route of one seller (removeSellerRoute, src/x402-index.js): a
// "410" gone mark, as the seller's own 410 would set. Refused for a route the
// origin still declares, and for one whose live read, made now, answers a 402
// or shows nothing either way. `dryRun: true` makes the same checks and the
// same live read and removes nothing.
app.post("/__operator/sellers/remove-route", express.json({ limit: "8kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "no-store");
  if (req.body && "dryRun" in req.body && typeof req.body.dryRun !== "boolean") return res.status(400).json({ error: "dryRun must be true or false (a JSON boolean); nothing was removed" });
  try {
    const { status, ...r } = await removeSellerRoute(req.body?.origin, req.body?.method, req.body?.route, { dryRun: req.body?.dryRun === true, note: typeof req.body?.note === "string" ? req.body.note : "" });
    res.status(status).json(r);
  } catch (e) {
    res.status(500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 300), removed: false });
  }
});
// Operator bulk seed: origins read from another registry are
// submitted through the SAME registerOrigin path a seller's own /sell call
// takes - same probe, same submission caps, same provenance row - a few at a
// time, so a seed never bypasses the rules a seller faces. Dry by default:
// the rows say what would be submitted; `commit: true` registers them. The
// per-call bound keeps one request inside a proxy's patience (every commit
// is a live crawl of the origin). scripts/x402scan-seed.js is the caller.
const SEED_MAX_PER_CALL = 25;
app.post("/__operator/index/seed", express.json({ limit: "64kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const raw = req.body?.origins;
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: "origins must be a non-empty array of https origins" });
  if (raw.length > SEED_MAX_PER_CALL) return res.status(400).json({ error: `at most ${SEED_MAX_PER_CALL} origins per call` });
  const commit = req.body?.commit === true;
  const rows = [];
  const queue = [];
  for (const r of raw) {
    const v = validateOriginInput(r, { selfOrigin: BASE_URL });
    if (v.error) { rows.push({ origin: String(r).slice(0, 200), listed: false, error: v.error }); continue; }
    if (isRemovedOrigin(v.origin)) { rows.push({ origin: v.origin, listed: false, error: REMOVED_ORIGIN_ERROR }); continue; }
    queue.push(v.origin);
  }
  const unique = [...new Set(queue)];
  res.set("Cache-Control", "no-store");
  if (!commit) {
    for (const o of unique) rows.push({ origin: o, listed: null, dryRun: true });
    return res.json({ dryRun: true, total: raw.length, valid: unique.length, rows });
  }
  let i = 0;
  const worker = async () => {
    for (let o = unique[i++]; o; o = unique[i++]) {
      try {
        const r = await registerOrigin(o);
        rows.push({ origin: o, listed: !!r?.listed, ...(r?.pending ? { pending: true } : {}), ...(r?.error ? { error: String(r.error).slice(0, 200) } : {}) });
      } catch (e) {
        rows.push({ origin: o, listed: false, error: redactSecrets(String(e?.message || e)).slice(0, 200) });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  res.json({ dryRun: false, total: raw.length, valid: unique.length, listed: rows.filter((r) => r.listed).length, rows });
});
app.get("/__operator/sellers/removed.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const rows = listRemovedOrigins();
  res.set("Cache-Control", "no-store").json({ total: rows.length, removed: rows });
});
// Rows a registration left behind when its read listed nothing (isUnreadRow,
// src/x402-index.js): an error and no route, vouched for by no registry, seed
// or earlier listing. No public surface serves them. The read counts them;
// the POST drops them (the entry and its crawl seed, no removal recorded, so
// the owner can register later) only with `confirm: true`, and otherwise
// answers what it would drop.
app.get("/__operator/sellers/unread.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(unreadRegistrationRows());
});
app.post("/__operator/sellers/unread/drop", express.json({ limit: "64kb" }), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  if (req.body && "confirm" in req.body && typeof req.body.confirm !== "boolean") return res.status(400).json({ error: "confirm must be true or false (a JSON boolean); nothing was dropped" });
  if (req.body?.origins !== undefined && !Array.isArray(req.body.origins)) return res.status(400).json({ error: "origins must be an array of exact origins; nothing was dropped" });
  res.set("Cache-Control", "no-store").json(dropUnreadRegistrationRows({ origins: req.body?.origins ?? null, confirm: req.body?.confirm === true }));
});
app.post("/__operator/sellers/restore", express.json(), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const r = restoreOrigin(req.body?.origin);
  // The removal list has not been read yet (the state database is down): a
  // retry is the remedy, so say 503 with when to try, not a bad request.
  if (r.notLoaded) return res.status(503).set("Retry-After", "30").set("Cache-Control", "no-store").json({ error: r.error, origin: r.origin, notLoaded: true });
  if (r.error) return res.status(400).json({ error: r.error });
  res.set("Cache-Control", "no-store").json({ ...r, ...(r.restored ? {} : { returnsBy: null }), note: r.restored ? r.afterRestore : "that origin was not removed" });
});
// What settlement evidence do we hold for ONE origin, per source, free.
// Runs the seller-dossier tool's own handler so the operator answer and the
// paid product read the same maps and can never disagree. Not on the CORS
// allow-list (it is under /__operator, which is denied by name) and never
// cached.
app.get("/__operator/seller-evidence.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const origin = String(req.query.origin || "").trim();
  if (!operatorDossier) return res.status(503).json({ error: "Dossier assembly is not mounted on this build" });
  // No `origin` check here on purpose: the tool validates it and its own 400
  // is the better message (it accepts a bare host, which a check written here
  // told the operator it did not). A redundant guard that states the contract
  // wrongly is worse than no guard.
  try {
    res.set("Cache-Control", "no-store").json(await operatorDossier(origin));
  } catch (e) {
    res.status(e?.statusCode || 500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 300) });
  }
});

app.get("/__operator/seller-registrations.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const now = Date.now();
  const rows = getSellerRegistrations().map((r) => ({
    ...r,
    everSettled: r.last_settled_seen != null,
    daysSinceLastSeen: r.last_routable_seen != null ? Math.floor((now - r.last_routable_seen) / 86400000) : null,
  }));
  res.set("Cache-Control", "no-store").json({
    total: rows.length,
    everSettledCount: rows.filter((r) => r.everSettled).length,
    // How full self-serve registration is, and what the last crawl cycle's
    // slot-release pass did (or why it did not).
    slots: submissionSlotStatus(),
    registrations: rows,
  });
});
// The sanctions events store (src/sanctions-events.js): every screen hit,
// compliance refusal, blocked refund and geo-refused payment in full, for the
// records rule and the ten-business-day reports. Private: operator token only.
app.get("/__operator/sanctions-events.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  try { res.json({ ...(await sanctionsEventsOperatorView()), geo: sanctionedRegionsView() }); }
  catch (e) { res.status(503).json({ error: `the sanctions events store could not be read (${redactSecrets(String(e?.message || e)).slice(0, 120)})` }); }
});
// The payment refusal record (src/payment-refusals.js): refused paid attempts
// by day, filtered by payer, slug, reason and since, with a per-day count by
// reason. Private: operator token only.
app.get("/__operator/refusals.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  const f = refusalFiltersOf(req.query || {});
  if (f.error) return res.status(400).json({ error: f.error });
  try {
    const want = req.query?.limit;
    const v = await paymentRefusalsView(f, { limit: want });
    res.json({ filters: { payer: f.payer, slug: f.slug, reason: f.reason, sinceDay: f.sinceDay, sinceAt: f.sinceAt }, ...partialFields(v.matched, v.returned), ...clampFields(want, REFUSALS_READ_MAX), rows: v.rows, summary: { byDay: v.summary }, status: paymentRefusalsStatus() });
  } catch (e) { res.status(503).json({ error: `the refusal record could not be read (${redactSecrets(String(e?.message || e)).slice(0, 120)})` }); }
});
// The money records' retention pass (src/ledger-retention.js): its last run.
app.get("/__operator/ledger-retention.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(ledgerRetentionStatus());
});
// Mark reportable events filed: { ids: [...] } or { all: true }, with the
// filing's confirmation as `reference`. The status word clears when none is left.
app.post("/__operator/sanctions-events/filed", express.json({ limit: "16kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  const { ids, all, reference } = req.body || {};
  try { res.json({ ok: true, ...(await markSanctionsEventsFiled({ ids, all: all === true, reference })), status: sanctionsReportWord(sanctionsReportStatus()) }); }
  catch (e) { res.status(e?.statusCode === 400 ? 400 : 503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
// Record an event the refund runner found (a refund owed to a listed wallet,
// held as blocked property). The runner holds no database credential.
app.post("/__operator/sanctions-events", express.json({ limit: "16kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  const b = req.body || {};
  if (!["blocked-refund", "payout-refused"].includes(b.kind)) return res.status(400).json({ error: 'kind must be "blocked-refund" or "payout-refused"' });
  const row = await recordSanctionsEvent({ kind: b.kind, address: b.address, network: b.network, amountUsd: b.amountUsd, refundId: b.refundId, route: b.route, rail: b.rail, detail: b.detail, via: "refund-run" });
  if (!row) return res.status(503).json({ error: "the sanctions events store did not take the event" });
  res.json({ ok: true, id: row.id, dueBy: row.dueBy });
});
app.post("/__operator/refunds/update", express.json({ limit: "16kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;   // see refunds.json above
  const { id, action, tx, note, reference } = req.body || {};
  const rowId = Number(id);
  if (!Number.isInteger(rowId) || rowId <= 0) return res.status(400).json({ error: "id required" });
  // `claim` moves owed -> sending before any broadcast, so a crash between
  // sending and marking paid cannot be re-sent by the next run. Only one
  // caller can win a given row. `release` puts a row stuck in `sending` back
  // to owed, after a human has checked the chain and found nothing was sent.
  // `paid` needs the outbound tx; `void` and `release` need a note.
  // `block` holds a row whose payee is on a sanctions list as blocked
  // property (never sent, never written off; requires a note). `remit`
  // records an owed row past the dormancy period as reported and paid to the
  // state as unclaimed property (requires the report reference and a note;
  // src/refund-dormancy.js); nothing else ever sets it.
  if (!["paid", "void", "claim", "release", "block", "remit"].includes(action)) return res.status(400).json({ error: 'action must be "claim", "release" (requires note), "paid" (requires tx), "void" (requires note), "block" (requires note) or "remit" (requires reference and note)' });
  // 409 is a state conflict and nothing else (the runner reads it as "another
  // run has this row"); a store that did not confirm the write is a 503.
  const { refundRowUpdate } = await import("../refund-ledger.js");
  // Every repayment is claimed here before it is signed, so the emergency stop
  // (src/signing-halt.js) holds the refund run too, wherever it runs.
  if (action === "claim" && signingHalted()) return res.status(503).set("Cache-Control", "private, no-store").json({ error: "outbound signing is halted on this server; the row stays owed and nothing was sent" });
  const verdict = await refundRowUpdate({ id: rowId, action, tx, note, reference });
  res.set("Cache-Control", "private, no-store");
  if (verdict === "invalid") return res.status(400).json({ error: "evidence missing: paid needs the outbound tx, void, release and block need a note, remit needs a report reference and a note" });
  if (verdict === "store_failed") return res.status(503).json({ error: "the refund ledger did not confirm this write; read the row (refunds.json) before retrying, a write that timed out may have landed" });
  if (verdict !== "updated") return res.status(409).json({ error: "not updated - row missing, already resolved, claimed by another run, not sending (release), or not owed past the dormancy period (remit)" });
  res.json({ ok: true, id: rowId, action, totals: refundTotals() });
});
// The unclaimed-property report for the cutoff being prepared or filed
// (src/refund-dormancy.js reportCutoff: from July 1 to October 31 the June 30
// just passed, else the next): owed rows presumed abandoned by then, the
// aggregate and detailed counts and totals for the November 1 report, and
// each row's id for the "remit" action above; and, while prepaid credits are
// built, `credits`: unspent balances with no activity for three years by the
// cutoff, as counts and totals, and each listed key's id and balance for the
// credits remit below (never the key itself or an email). A sanctions-blocked
// row is listed labeled as blocked property (hold "sanctions-blocked",
// remitToState false: OFAC rules govern it), counted in `sanctionsBlocked`
// and left out of the state report's counts and totals. A route rather than
// a refund-run flag: it reads the whole ledger in this process (refunds.json
// pages at 500), and its answer reaches only an operator terminal, never a
// workflow log. No payer address in it; owners are counted, never named.
app.get("/__operator/refunds/dormant.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorLedgerLimited(req, res)) return;
  const { dormancyReport, reportCutoff, dormancyStart } = await import("../refund-dormancy.js");
  const { owedRowsCreatedBy } = await import("../refund-ledger.js");
  const now = Date.now();
  const store = typeof creditsStore === "function" ? creditsStore() : null;
  let credits = null;
  if (store?.balanceRecords) {
    try { credits = await store.balanceRecords(); } catch { return res.status(503).set("Cache-Control", "private, no-store").json({ error: "the credits store could not be read; the report needs both ledgers, retry shortly" }); }
  }
  const rows = owedRowsCreatedBy(dormancyStart(reportCutoff(now).cutoffMs));
  if (!rows) return res.status(503).set("Cache-Control", "private, no-store").json({ error: "the refund ledger could not be read; retry shortly" });
  const report = dormancyReport(rows, now, { credits });
  res.set("Cache-Control", "private, no-store").json(report);
});
// Record a credits key's unspent balance as reported and paid to the state as
// unclaimed property (src/credits.js remitDormant): the balance the report
// for the last June 30 cutoff lists goes to zero with the report reference
// and a note, so the key can never spend it. Body { keyId, reference, note }.
// Never automatic; 404 while prepaid credits are not built.
app.post("/__operator/credits/remit", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const store = typeof creditsStore === "function" ? creditsStore() : null;
  if (!store?.remitDormant) return res.status(404).json({ error: "prepaid credits are not built on this server" });
  const keyId = String(req.body?.keyId || "");
  if (!/^[0-9a-f]{12}$/.test(keyId)) return res.status(400).json({ error: "keyId must be a 12-character key id" });
  let out;
  try { out = await store.remitDormant(keyId, { reference: req.body?.reference, note: req.body?.note }); }
  catch { return res.status(503).json({ error: "the credits store did not confirm this write; read the key (credits.json) before retrying" }); }
  if (out?.status === "invalid") return res.status(400).json({ error: "remit needs a report reference (printable, up to 120 characters) and a note" });
  if (out?.status === "not_found") return res.status(404).json({ error: "no key with that id" });
  if (out?.status !== "remitted") return res.status(409).json({ error: "not remitted - that key's balance is not listed by the last June 30 cutoff's report (activity within three years, a call in flight, no balance, or a payment returned to the buyer)" });
  res.json({ ok: true, ...out });
});
// Repay one owed credits debt to its key's balance (src/credits-repay.js).
// Body { id, live }: the refund row's id; without live: true nothing changes.
app.post("/__operator/credits/repay", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  const store = typeof creditsStore === "function" ? creditsStore() : null;
  if (!store?.repayDebt) return res.status(404).json({ error: "prepaid credits are not built on this server" });
  const id = req.body?.id;
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "id must be the refund row's id (a number)" });
  try {
    const { repayCreditsDebt } = await import("../credits-repay.js");
    const { code, body } = await repayCreditsDebt({ id, live: req.body.live === true, credits: store });
    res.status(code).json(body);
  } catch { res.status(503).json({ error: "a store did not answer; send the same request again, the balance is never credited twice" }); }
});
// Take down the result of one long credits call before its link expires
// (src/credits-jobs.js). Body { id }: the 48 characters that end its link.
app.post("/__operator/credits/remove-result", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  const id = String(req.body?.id || "");
  if (!/^[0-9a-f]{48}$/.test(id)) return res.status(400).json({ error: "id must be the 48 characters that end the result's link" });
  let out;
  try { out = await creditsJobs()?.remove(id); } catch { return res.status(503).json({ error: "the result store did not confirm the removal; send it again" }); }
  if (out === "working") return res.status(409).json({ error: "that run has not finished, so it has no result yet" });
  if (out !== "removed") return res.status(404).json({ error: "no result with that id" });
  res.json({ ok: true, removed: true });
});
// @inline-end
}
