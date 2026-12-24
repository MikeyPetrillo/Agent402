// Operator routes for the recurring monitors: the status read, the
// rail-canary subscription sweep and the manual tick.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { redactSecrets } from "../tools/redact.js";
import { checkLateBindings } from "../bind-late.js";

export function registerOperatorMonitors(app, ctx) {
const { _monitors, _mppSubs, _subs, operatorAuthed, operatorNotFound } = ctx;
// Declared below the call in src/server.js; bound by bindLate() before the
// server listens, and read only by request handlers.
let operatorHeavyLimited;
// @inline-begin
app.get("/__operator/monitors.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // The wallet-billed subscribers carry billing state the scheduler never sees
  // (paid period, charge failures, next retry), so they get their own block.
  const mpp = _mppSubs ? await _mppSubs.status().catch((e) => ({ enabled: true, error: redactSecrets(String(e?.message || e)).slice(0, 200) })) : { enabled: false };
  // Card subscriptions a dispute holds out of fulfillment: Stripe may still
  // bill one whose dispute ended, so the operator sees each with its outcome.
  const disputed = _subs ? _subs.listDisputed() : [];
  // Refunds and disputes whose monitor could not be read from Stripe yet (null: the list itself could not be).
  const unread = _subs ? await _subs.listUnread().catch(() => null) : [];
  res.set("Cache-Control", "no-store").json({ ...(_monitors ? _monitors.status() : { enabled: false }), disputedSubscriptions: disputed, reversalsNotMatched: unread, mppSubscriptions: mpp });
});
// Close stale rail-canary subscriptions now (the boot sweep's lever). Canary
// product only; a real subscriber is never touched. Status writes only.
app.post("/__operator/mpp-subscriptions/sweep-canaries", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (!_mppSubs) return res.status(503).json({ error: "MPP subscriptions not enabled" });
  const olderThanMs = Number(req.query.olderThanMs) > 0 ? Number(req.query.olderThanMs) : undefined;
  try { res.set("Cache-Control", "no-store").json(await _mppSubs.sweepStaleCanaries(olderThanMs ? { olderThanMs } : {})); }
  catch (e) { res.status(500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
// Manual tick (all due subs, or ?sub=<id> with force): paid re-runs + email, so
// it takes the heavy-route limiter like the other upstream-reaching operator
// routes. Fire-and-report.
app.post("/__operator/monitors/run", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  if (!_monitors) return res.status(503).json({ error: "monitor scheduler not enabled" });
  const subId = req.query.sub ? String(req.query.sub) : null;
  _monitors.tick({ force: !!subId || req.query.force === "1", subId }).then(
    (r) => res.json(r),
    (e) => res.status(500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) })
  );
});
// @inline-end
return { bindLate(late) { ({ operatorHeavyLimited } = checkLateBindings("operatorMonitors", { operatorHeavyLimited: "function" }, late)); } };
}
